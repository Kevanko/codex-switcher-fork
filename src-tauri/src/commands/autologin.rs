//! Automatic re-login: when a ChatGPT account drops, sign in again by itself.
//!
//! A throw-away WebView (fresh profile, hidden) opens the normal OAuth page and
//! walks it exactly as a person would: e-mail → password (if saved) or
//! "one-time code" → the code that arrives in the linked mailbox → consent. The
//! existing local callback server then receives the result like any other login.
//! If the page asks for something we cannot do (phone number, captcha) the
//! window is shown so the person can finish that step; the login carries on.

use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

use super::mail::{fetch_login_code_with, stored_mail_pair};
use super::oauth::{complete_reauth_login, start_login};
use crate::auth::{get_account, with_store};
use crate::types::{AccountInfo, AuthData};

const WINDOW: &str = "autologin";
static RUNNING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

struct RunGuard;
impl Drop for RunGuard {
    fn drop(&mut self) {
        RUNNING.store(false, std::sync::atomic::Ordering::SeqCst);
    }
}

/// Step log (no secrets) so a failed automatic sign-in can be explained afterwards.
fn log(msg: &str) {
    crate::applog::log("INFO", &format!("[autologin] {msg}"));
}
pub(super) const LOGIN_PASSWORD_KEY: &str = "login_password";

/// Remember (or, when empty, forget) the account's own password.
#[tauri::command]
pub async fn set_account_login_password(account_id: String, password: String) -> Result<(), String> {
    super::run_blocking(move || {
        with_store(|store| {
            let acc = store
                .accounts
                .iter_mut()
                .find(|a| a.id == account_id)
                .ok_or_else(|| anyhow::anyhow!("Account not found"))?;
            if password.is_empty() {
                acc.extra.remove(LOGIN_PASSWORD_KEY);
            } else {
                acc.extra.insert(LOGIN_PASSWORD_KEY.into(), serde_json::Value::String(password));
            }
            Ok(((), true))
        })
        .map_err(|e| format!("{e:#}"))
    }).await
}

/// "The account works again" - forget the deactivated marker.
#[tauri::command]
pub async fn clear_account_deactivated(account_id: String) -> Result<(), String> {
    super::run_blocking(move || {
        with_store(|store| {
            let changed = store
                .accounts
                .iter_mut()
                .find(|a| a.id == account_id)
                .map(|a| a.extra.remove("deactivated_at").is_some())
                .unwrap_or(false);
            Ok(((), changed))
        })
        .map_err(|e| format!("{e:#}"))
    }).await
}

/// Page text that means the account is gone, reported through the URL fragment
/// (`eval` returns nothing, the address bar is the only channel back).
const DETECT_DEACTIVATED_JS: &str = r#"(function(){try{var t=(document.body&&document.body.innerText)||"";if(/deleted or deactivated|has been deactivated|account_deactivated|удалён или деактивирован|удален или деактивирован|был удалён или деактивирован/i.test(t)){location.hash="cs-deactivated";}}catch(e){}})();"#;

fn js_str(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_else(|_| "\"\"".into())
}

/// Fill `input_sel` with `value` (React-safe), then click `button_sel`.
/// Retries for ~10 s because the page renders its form a moment after load.
fn fill_and_click(input_sel: Option<&str>, value: &str, button_sel: &str) -> String {
    format!(
        r#"(function(){{
  var set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;
  var inSel={inp}, val={val}, btnSel={btn}, n=0;
  var t=setInterval(function(){{
    if(location.protocol!=='https:'||!/(^|\.)(openai|chatgpt)\.com$/.test(location.hostname)){{ clearInterval(t); return; }}
    var ok=true;
    if(inSel){{
      var i=document.querySelector(inSel);
      if(i){{ i.focus(); set.call(i,val); i.dispatchEvent(new Event('input',{{bubbles:true}})); i.dispatchEvent(new Event('change',{{bubbles:true}})); }} else ok=false;
    }}
    var b=document.querySelector(btnSel);
    if(ok&&b){{ clearInterval(t); setTimeout(function(){{ b.click(); }},200); }}
    else if(++n>40) clearInterval(t);
  }},250);
}})();"#,
        inp = input_sel.map(js_str).unwrap_or_else(|| "null".into()),
        val = js_str(value),
        btn = js_str(button_sel),
    )
}

fn can_start_relogin(has_password: bool, has_mailbox: bool, has_totp: bool) -> bool {
    has_password || has_mailbox || has_totp
}

fn path_of(url: &tauri::Url) -> String {
    url.path().trim_end_matches('/').to_string()
}

#[tauri::command]
pub async fn auto_relogin(app: AppHandle, account_id: String) -> Result<AccountInfo, String> {
    if RUNNING.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return Err("BUSY: автовход уже идёт для другого аккаунта - подожди".into());
    }
    let _guard = RunGuard;
    let id = account_id.clone();
    let (account, mail) = super::run_blocking(move || {
        let account = get_account(&id).map_err(|e| e.to_string())?.ok_or("Account not found")?;
        if account.extra.contains_key("deactivated_at") {
            return Err("DEACTIVATED: аккаунт закрыт OpenAI - автовход невозможен".into());
        }
        Ok((account, stored_mail_pair(&id).ok()))
    }).await?;
    log(&format!("start {} ({})", account.name, account_id));
    if !matches!(account.auth_data, AuthData::ChatGPT { .. }) {
        return Err("Автовход работает только для аккаунтов ChatGPT".into());
    }
    let email = account.email.clone().ok_or("У аккаунта нет почты в профиле")?;
    // The profile email identifies the account; mailbox access only reads email challenges.
    let password = account
        .extra
        .get(LOGIN_PASSWORD_KEY)
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    // Setup key of the authenticator app, when the account has one: used on a two-step page.
    let totp_secret = account
        .extra
        .get(crate::totp::KEY)
        .and_then(|v| v.as_str())
        .filter(|secret| !secret.is_empty())
        .map(str::to_string);
    if !can_start_relogin(!password.is_empty(), mail.is_some(), totp_secret.is_some()) {
        return Err("Сохрани пароль аккаунта, подключи почту для кодов или добавь ключ 2FA".into());
    }
    let mut totp_tries = 0u32;

    let started_at = chrono::Utc::now().timestamp();
    let info = start_login(account.name.clone()).await?;
    // Our own flow: cleanup must not cancel a login somebody started after us.
    let flow = super::oauth::current_flow_flag();
    let cancel_ours = || {
        if let Some(f) = &flow {
            super::oauth::cancel_flow(f);
        }
    };
    if info.callback_port != 1455 {
        cancel_ours();
        log(&format!("abort: callback port {} instead of 1455", info.callback_port));
        return Err("Порт 1455 занят другой программой (например Codex CLI) - закрой её и повтори".into());
    }
    let id_for_task = account_id.clone();
    let done = tauri::async_runtime::spawn(async move { complete_reauth_login(id_for_task).await });

    // Fresh profile every time: no cookies from an earlier session to confuse the flow.
    if let Some(old) = app.get_webview_window(WINDOW) {
        let _ = old.destroy();
    }
    let profile = std::env::temp_dir().join(format!("cs-autologin-{}", uuid::Uuid::new_v4()));
    let url: tauri::Url = info.auth_url.parse().map_err(|e| { cancel_ours(); format!("{e}") })?;
    let win = WebviewWindowBuilder::new(&app, WINDOW, WebviewUrl::External(url))
        .title("Codex Switcher - вход")
        .inner_size(520.0, 720.0)
        .visible(false)
        .data_directory(profile.clone())
        .build()
        .map_err(|e| {
            cancel_ours();
            let _ = std::fs::remove_dir(&profile);
            format!("Не открылось окно входа: {e}")
        })?;

    let mut seen_path = String::new();
    let mut seen_since = Instant::now();
    let mut acted: std::collections::HashSet<String> = Default::default();
    let mut shown = false;
    let mut password_tried_at: Option<Instant> = None;
    let mut last_code = String::new();
    let mut code_filled_at: Option<Instant> = None;
    let mut last_code_poll = Instant::now() - Duration::from_secs(10);
    let deadline = Instant::now() + Duration::from_secs(240);
    let mut stuck_on = String::new();
    let mut fatal: Option<String> = None;
    let mut last_detect = Instant::now();
    let mut code_polls = 0u32;

    while Instant::now() < deadline && !done.inner().is_finished() {
        tokio::time::sleep(Duration::from_millis(700)).await;
        let Ok(u) = win.url() else { continue };
        if u.host_str() == Some("localhost") {
            // The callback server has the code; give the exchange time to store the tokens.
            let until = Instant::now() + Duration::from_secs(20);
            while !done.inner().is_finished() && Instant::now() < until {
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
            break;
        }
        // Fill nothing on a page that is not OpenAI's own (redirects, look-alike sites).
        let trusted = u.scheme() == "https"
            && u.host_str().is_some_and(|h| {
                h == "openai.com" || h.ends_with(".openai.com") || h == "chatgpt.com" || h.ends_with(".chatgpt.com")
            });
        if !trusted {
            stuck_on = u.host_str().unwrap_or_default().to_string();
            if !shown {
                shown = true;
                let _ = win.show();
                let _ = win.set_focus();
            }
            continue;
        }
        if u.fragment() == Some("cs-deactivated") {
            crate::api::usage::mark_deactivated(&account).await;
            log("account is deleted/deactivated according to OpenAI - stopping");
            fatal = Some("DEACTIVATED: OpenAI удалила или деактивировала этот аккаунт - войти нельзя".to_string());
            break;
        }
        let path = path_of(&u);
        if path != seen_path || (!stuck_on.is_empty() && !stuck_on.starts_with('/')) {
            stuck_on.clear();
            seen_path = path.clone();
            seen_since = Instant::now();
            log(&format!("page {path}"));
        }
        let on_page_for = seen_since.elapsed();
        if on_page_for > Duration::from_secs(2) && last_detect.elapsed() > Duration::from_secs(3) {
            last_detect = Instant::now();
            let _ = win.eval(DETECT_DEACTIVATED_JS);
        }
        // Each step fires once per visit to its page.
        match path.as_str() {
            "/log-in" => {
                if acted.insert(format!("email:{seen_path}")) {
                    let _ = win.eval(&fill_and_click(Some("input[type=email]"), &email, "button[name=intent][value=email]"));
                }
            }
            "/log-in/password" => {
                if !password.is_empty() && acted.insert("pwd".into()) {
                    password_tried_at = Some(Instant::now());
                    let _ = win.eval(&fill_and_click(Some("input[name=current-password]"), &password, "button[name=intent][value=validate]"));
                } else if password.is_empty() && acted.insert("otp".into()) {
                    let _ = win.eval(&fill_and_click(None, "", "button[name=intent][value=passwordless_login_send_otp]"));
                    if mail.is_none() && !shown {
                        shown = true;
                        stuck_on = seen_path.clone();
                        let _ = win.show();
                        let _ = win.set_focus();
                    }
                } else if let Some(t) = password_tried_at {
                    // Wrong/rejected password: fall back to the one-time code.
                    if t.elapsed() > Duration::from_secs(9) && acted.insert("otp".into()) {
                        let _ = win.eval(&fill_and_click(None, "", "button[name=intent][value=passwordless_login_send_otp]"));
                    }
                }
            }
            "/email-verification" => {
                if mail.is_none() {
                    // No mailbox linked: the person types the code.
                    if !shown {
                        shown = true;
                        stuck_on = seen_path.clone();
                        let _ = win.show();
                        let _ = win.set_focus();
                    }
                } else if last_code_poll.elapsed() >= Duration::from_secs(3) {
                    last_code_poll = Instant::now();
                    code_polls += 1;
                    let (addr, pass) = mail.clone().unwrap_or_default();
                    // Bounded, so a hanging IMAP server cannot stall the whole loop and its deadline.
                    let fetched = tokio::time::timeout(
                        Duration::from_secs(20),
                        fetch_login_code_with(addr, pass, Some(started_at - 30)),
                    )
                    .await;
                    // Say why no code arrived instead of waiting four minutes in silence.
                    match &fetched {
                        Err(_) if code_polls % 5 == 1 => log("mailbox: no answer within 20 s"),
                        Ok(Err(e)) if code_polls % 5 == 1 => log(&format!("mailbox error: {e}")),
                        Ok(Ok(None)) if code_polls % 10 == 1 => log("mailbox: no login code yet"),
                        _ => {}
                    }
                    if let Ok(Ok(Some(c))) = fetched {
                        let stale_retry = code_filled_at.map(|t| t.elapsed() > Duration::from_secs(12)).unwrap_or(true);
                        if c.code != last_code || (stale_retry && code_filled_at.is_some()) {
                            last_code = c.code.clone();
                            code_filled_at = Some(Instant::now());
                            let _ = win.eval(&fill_and_click(Some("input[name=code]"), &c.code, "button[name=intent][value=validate]"));
                        }
                    }
                }
            }
            p if p.contains("/consent") => {
                if acted.insert("consent".into()) {
                    let _ = win.eval(&fill_and_click(None, "", "form button[type=submit]"));
                }
            }
            "/oauth/authorize" | "" | "/api/accounts/authorize" => {
                // The authorize page never stays: it is a redirect or an error JSON.
                if on_page_for > Duration::from_secs(12) {
                    fatal = Some("OpenAI отклонил запрос входа (invalid_authorize_request) - повтори позже".to_string());
                    break;
                }
            }
            p if p.contains("mfa") && !p.contains("push") && totp_tries < 3 && totp_secret.is_some() => {
                // Two-step page with a saved setup key: send the current code, once per 30-second window.
                match crate::totp::current(totp_secret.as_deref().unwrap_or_default()) {
                    Ok((code, _)) if acted.insert(format!("totp:{code}")) => {
                        totp_tries += 1;
                        log(&format!("two-step code sent (try {totp_tries})"));
                        let _ = win.eval(&fill_and_click(
                            Some("input[name=code], input[autocomplete=one-time-code]"),
                            &code,
                            "button[type=submit], button[name=intent][value=validate]",
                        ));
                    }
                    Ok(_) => {}
                    Err(error) if acted.insert("totp:error".into()) => {
                        log(&format!("two-step key unusable: {error:#}"));
                    }
                    Err(_) => {}
                }
            }
            other => {
                // Something we do not know how to drive (phone number, captcha…): hand it to the person.
                let needs_human = other.contains("push-auth") || other.contains("mfa") || other.contains("passkey") || other.contains("webauthn") || other.contains("phone");
                if !shown && on_page_for > Duration::from_secs(if needs_human { 1 } else { 6 }) {
                    shown = true;
                    stuck_on = other.to_string();
                    let _ = win.show();
                    let _ = win.set_focus();
                }
            }
        }
        // Known pages that do not move for a long time need a person too (captcha, wrong code…).
        if !shown && on_page_for > Duration::from_secs(45) && !seen_path.contains("/consent") {
            shown = true;
            stuck_on = seen_path.clone();
            let _ = win.show();
            let _ = win.set_focus();
        }
    }

    let finished = done.inner().is_finished();
    let result = if finished {
        done.await.map_err(|e| e.to_string()).and_then(|r| r)
    } else {
        cancel_ours();
        log(&format!("fail on {seen_path} stuck_on={stuck_on} fatal={fatal:?}"));
        Err(if let Some(f) = fatal {
            f
        } else if seen_path.contains("mfa") && totp_tries >= 3 {
            "Ключ 2FA не подошёл - проверь сохранённый ключ приложения-аутентификатора".to_string()
        } else if stuck_on.contains("push-auth") || stuck_on.contains("mfa") || stuck_on.contains("passkey") || stuck_on.contains("webauthn") {
            "PHONE: на аккаунте включено подтверждение входа (push, ключ или приложение) - автовход его пройти не может. Подтверди вход в открывшемся окне или отключи это подтверждение в настройках безопасности аккаунта".to_string()
        } else if seen_path == "/email-verification" && mail.is_none() {
            "OpenAI запросила код из письма. Повтори вход и введи код из почты либо подключи ящик для чтения кодов".to_string()
        } else if stuck_on == "accounts.google.com" {
            "Подтверди вход в Google. Для этого аккаунта OpenAI запросила вход через Google".to_string()
        } else if seen_path == "/log-in/password" && password.is_empty() {
            "OpenAI ожидает пароль аккаунта или другой доступный способ входа. Сохрани пароль аккаунта в данных для входа или продолжи вручную".to_string()
        } else if stuck_on.contains("phone") {
            "PHONE: OpenAI просит подтвердить телефон - сделай это в открывшемся окне".to_string()
        } else if stuck_on.is_empty() {
            format!("Не дождались входа (страница {seen_path})")
        } else {
            format!("Вход остановился на {stuck_on} - нужно действие руками (телефон/капча)")
        })
    };
    let _ = win.destroy();
    log(&format!("end ok={}", result.is_ok()));
    // The profile folder is still locked for a moment after the window closes.
    std::thread::spawn(move || {
        for _ in 0..10 {
            std::thread::sleep(Duration::from_secs(2));
            if std::fs::remove_dir_all(&profile).is_ok() {
                break;
            }
        }
    });
    result
}

#[cfg(test)]
mod tests {
    use super::can_start_relogin;

    #[test]
    fn saved_totp_allows_starting_sign_in_without_password_or_mailbox() {
        assert!(can_start_relogin(false, false, true));
        assert!(can_start_relogin(true, false, false));
        assert!(can_start_relogin(false, true, false));
        assert!(!can_start_relogin(false, false, false));
    }
}
