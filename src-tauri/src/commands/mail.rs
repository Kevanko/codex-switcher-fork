//! Login codes from the account's own mailbox (IMAP), so signing back in to a
//! dropped account does not mean opening webmail by hand.
//!
//! The mailbox address and password live in the account's `extra` map under
//! `mail_login`, so older app versions keep them untouched.

use std::net::{TcpStream, ToSocketAddrs};
use std::time::Duration;

use serde::Serialize;

use crate::auth::{get_account, with_store};

const MAIL_KEY: &str = "mail_login";

#[derive(Debug, Clone, Serialize)]
pub struct MailCode {
    pub code: String,
    pub from: String,
    pub subject: String,
    /// Unix seconds the server received the message.
    pub received_at: Option<i64>,
}

pub(crate) fn stored_mail_pair(account_id: &str) -> Result<(String, String), String> {
    stored_mail(account_id)
}

fn stored_mail(account_id: &str) -> Result<(String, String), String> {
    let account = get_account(account_id)
        .map_err(|e| e.to_string())?
        .ok_or("Account not found")?;
    let m = account.extra.get(MAIL_KEY).ok_or("Почта для кодов не указана")?;
    let addr = m.get("address").and_then(|v| v.as_str()).unwrap_or_default();
    let pass = m.get("password").and_then(|v| v.as_str()).unwrap_or_default();
    if addr.is_empty() || pass.is_empty() {
        return Err("Почта для кодов не указана".into());
    }
    Ok((addr.to_string(), pass.to_string()))
}

/// Save (or, with an empty address, forget) the mailbox for an account.
/// An empty password keeps the one already saved.
#[tauri::command]
pub async fn set_account_mail(account_id: String, address: String, password: String) -> Result<(), String> {
    let address = address.trim().to_string();
    if !address.is_empty() {
        // Bind only a mailbox we could actually sign in to.
        let pass = if password.is_empty() { stored_mail(&account_id).map(|(_, p)| p).unwrap_or_default() } else { password.clone() };
        if pass.is_empty() {
            return Err("Введи пароль от почты".into());
        }
        check_mail_login(address.clone(), pass).await?;
    }
    with_store(|store| {
        let acc = store
            .accounts
            .iter_mut()
            .find(|a| a.id == account_id)
            .ok_or_else(|| anyhow::anyhow!("Account not found"))?;
        let address = address.trim().to_string();
        if address.is_empty() {
            acc.extra.remove(MAIL_KEY);
        } else {
            let keep = acc
                .extra
                .get(MAIL_KEY)
                .and_then(|m| m.get("password"))
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            let password = if password.is_empty() { keep } else { password };
            acc.extra.insert(
                MAIL_KEY.into(),
                serde_json::json!({ "address": address, "password": password }),
            );
        }
        Ok(((), true))
    })
    .map_err(|e| e.to_string())
}

/// Save independently edited fields in a single store transaction. Omitted fields are kept.
#[tauri::command]
pub(crate) async fn save_sign_in_details(
    account_id: String,
    account_password: Option<String>,
    mailbox_password: Option<String>,
    totp_key: Option<String>,
) -> Result<(), String> {
    let account = get_account(&account_id).map_err(|error| error.to_string())?.ok_or("Account not found")?;
    let address = stored_mail(&account_id).ok().map(|(address, _)| address).or(account.email);
    let totp = totp_key.as_deref().map(crate::totp::normalize_setup_key).transpose()?;
    let mailbox = match mailbox_password {
        Some(password) if !password.is_empty() => {
            let address = address.ok_or("В профиле отсутствует адрес почты")?;
            check_mail_login(address.clone(), password.clone()).await?;
            Some(serde_json::json!({ "address": address, "password": password }))
        }
        Some(_) => Some(serde_json::Value::Null),
        None => None,
    };
    let changes = [
        (super::autologin::LOGIN_PASSWORD_KEY, account_password.map(serde_json::Value::String)),
        (MAIL_KEY, mailbox),
        (crate::totp::KEY, totp.map(serde_json::Value::String)),
    ];
    with_store(|store| {
        let account = store.accounts.iter_mut().find(|account| account.id == account_id)
            .ok_or_else(|| anyhow::anyhow!("Account not found"))?;
        let mut changed = false;
        for (field, value) in changes {
            match value {
                Some(value) if value.is_null() || value.as_str() == Some("") => {
                    changed |= account.extra.remove(field).is_some();
                }
                Some(value) if account.extra.get(field) != Some(&value) => {
                    account.extra.insert(field.into(), value);
                    changed = true;
                }
                _ => {}
            }
        }
        Ok(((), changed))
    }).map_err(|error| error.to_string())
}

/// Newest login code for a saved account. `since` (unix seconds) skips older mail.
#[tauri::command]
pub async fn fetch_login_code(account_id: String, since: Option<i64>) -> Result<Option<MailCode>, String> {
    let (addr, pass) = stored_mail(&account_id)?;
    fetch_code(addr, pass, since).await
}

/// Same, for a mailbox typed into the add-account form before the account exists.
#[tauri::command]
pub async fn fetch_login_code_with(address: String, password: String, since: Option<i64>) -> Result<Option<MailCode>, String> {
    fetch_code(address, password, since).await
}

/// OpenAI login codes stop working about 10 minutes after they are sent; an older
/// mail would only offer a code the sign-in page rejects.
const CODE_MAX_AGE_SECS: i64 = 10 * 60;

async fn fetch_code(addr: String, pass: String, since: Option<i64>) -> Result<Option<MailCode>, String> {
    let floor = chrono::Utc::now().timestamp() - CODE_MAX_AGE_SECS;
    let since = Some(since.map_or(floor, |s| s.max(floor)));
    tokio::task::spawn_blocking(move || imap_latest_code(&addr, &pass, since))
        .await
        .map_err(|e| e.to_string())?
}

// ── IMAP ──────────────────────────────────────────────────────────────────────
// ponytail: INBOX only, last 15 messages; add Junk/Spam if codes land there.

/// Select exactly one server. Authentication failures never redirect credentials.
fn imap_host(addr: &str) -> Result<String, String> {
    let domain = addr.rsplit_once('@').map(|(_, domain)| domain.trim().to_ascii_lowercase())
        .filter(|domain| {
            domain.contains('.') && domain.len() <= 248 && domain.split('.').all(|label| {
                !label.is_empty() && label.len() <= 63
                    && !label.starts_with('-') && !label.ends_with('-')
                    && label.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
            })
        })
        .ok_or("Неверный адрес почты")?;
    let host = match domain.as_str() {
        "gmail.com" | "googlemail.com" => "imap.gmail.com",
        "outlook.com" | "hotmail.com" | "live.com" => "outlook.office365.com",
        "yandex.ru" | "yandex.com" | "ya.ru" => "imap.yandex.ru",
        "firstmail.ltd" | "microversemail.com" | "durovmail.com"
        | "firstmailprime.com" | "firstmailmorty.com" | "otpzmail.com" => "imap.firstmail.ltd",
        "smakmail.com" | "dagonmail.com" => "imap.smakmail.com",
        "notletters.com" => "imap.notletters.com",
        _ => return Ok(format!("imap.{domain}")),
    };
    Ok(host.to_owned())
}

fn imap_latest_code(addr: &str, pass: &str, since: Option<i64>) -> Result<Option<MailCode>, String> {
    imap_latest_code_on(&imap_host(addr)?, addr, pass, since)
}

/// Proves the address and password work. Nothing is saved on failure.
fn imap_check(addr: &str, pass: &str) -> Result<(), String> {
    let mut session = imap_login_on(&imap_host(addr)?, addr, pass)?;
    let _ = session.logout();
    Ok(())
}

#[tauri::command]
pub async fn check_mail_login(address: String, password: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || imap_check(address.trim(), &password))
        .await
        .map_err(|e| e.to_string())?
}

type Session = imap::Session<native_tls::TlsStream<TcpStream>>;

fn imap_login_on(host: &str, addr: &str, pass: &str) -> Result<Session, String> {
    let sock = (host, 993)
        .to_socket_addrs()
        .map_err(|e| format!("{host}: {e}"))?
        .next()
        .ok_or_else(|| format!("{host}: адрес не найден"))?;
    let tcp = TcpStream::connect_timeout(&sock, Duration::from_secs(10)).map_err(|e| format!("{host}: {e}"))?;
    tcp.set_read_timeout(Some(Duration::from_secs(20))).ok();
    tcp.set_write_timeout(Some(Duration::from_secs(20))).ok();
    let tls = native_tls::TlsConnector::new().map_err(|e| e.to_string())?;
    let stream = tls.connect(host, tcp).map_err(|e| format!("TLS {host}: {e}"))?;
    let mut client = imap::Client::new(stream);
    client.read_greeting().map_err(|e| e.to_string())?;
    client
        .login(addr, pass)
        .map_err(|(e, _)| format!("Почта не пустила ({host}): {e}"))
}

fn imap_latest_code_on(host: &str, addr: &str, pass: &str, since: Option<i64>) -> Result<Option<MailCode>, String> {
    let mut session = imap_login_on(host, addr, pass)?;
    let mailbox = session.select("INBOX").map_err(|e| e.to_string())?;
    let n = mailbox.exists;
    let mut found = None;
    if n > 0 {
        let start = n.saturating_sub(14).max(1);
        let fetches = session
            .fetch(format!("{start}:{n}"), "(INTERNALDATE BODY.PEEK[])")
            .map_err(|e| e.to_string())?;
        let mut list: Vec<_> = fetches.iter().collect();
        list.sort_by_key(|f| std::cmp::Reverse(f.message));
        for f in list {
            let at = f.internal_date().map(|d| d.timestamp());
            if let Some(s) = since {
                // Unknown age counts as too old: better no code than an expired one.
                if at.is_none_or(|a| a < s) {
                    continue;
                }
            }
            let Some(raw) = f.body() else { continue };
            if let Some(mut c) = code_from_message(raw) {
                c.received_at = at;
                found = Some(c);
                break;
            }
        }
    }
    let _ = session.logout();
    Ok(found)
}

fn code_from_message(raw: &[u8]) -> Option<MailCode> {
    let mail = mailparse::parse_mail(raw).ok()?;
    let header = |name: &str| {
        mail.headers
            .iter()
            .find(|h| h.get_key().eq_ignore_ascii_case(name))
            .map(|h| h.get_value())
            .unwrap_or_default()
    };
    let from = header("From");
    let subject = header("Subject");
    let who = format!("{from} {subject}").to_lowercase();
    if !["openai", "chatgpt", "anthropic", "claude"].iter().any(|k| who.contains(k)) {
        return None;
    }
    // "New sign-in to your account" and the like carry no code.
    let subj = subject.to_lowercase();
    if !subj.contains("code") && !subj.contains("verif") && !subj.contains("код") {
        return None;
    }
    let mut text = String::new();
    collect_text(&mail, &mut text);
    let code = find_code(&subject).or_else(|| find_code(&strip_html(&text)))?;
    Some(MailCode { code, from, subject, received_at: None })
}

fn collect_text(part: &mailparse::ParsedMail, out: &mut String) {
    if part.subparts.is_empty() {
        if part.ctype.mimetype.starts_with("text/") {
            if let Ok(b) = part.get_body() {
                out.push_str(&b);
                out.push('\n');
            }
        }
    } else {
        for p in &part.subparts {
            collect_text(p, out);
        }
    }
}

fn strip_html(s: &str) -> String {
    // ASCII-only lowering keeps byte offsets identical to `s` (to_lowercase can change lengths, e.g. 'İ').
    let lower = s.to_ascii_lowercase();
    let mut out = String::with_capacity(s.len());
    let mut i = 0;
    let bytes = s.as_bytes();
    while i < s.len() {
        if lower[i..].starts_with("<style") || lower[i..].starts_with("<script") {
            let close = if lower[i..].starts_with("<style") { "</style>" } else { "</script>" };
            i = lower[i..].find(close).map(|p| i + p + close.len()).unwrap_or(s.len());
            continue;
        }
        if bytes[i] == b'<' {
            i = s[i..].find('>').map(|p| i + p + 1).unwrap_or(s.len());
            out.push(' ');
            continue;
        }
        let ch = s[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// First standalone run of exactly six digits (not part of a colour like #202123).
fn find_code(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut i = 0;
    while i < b.len() {
        if b[i].is_ascii_digit() {
            let start = i;
            while i < b.len() && b[i].is_ascii_digit() {
                i += 1;
            }
            let before = if start > 0 { b[start - 1] } else { b' ' };
            let after = if i < b.len() { b[i] } else { b' ' };
            if i - start == 6 && !before.is_ascii_alphanumeric() && before != b'#' && !after.is_ascii_alphanumeric() {
                return Some(s[start..i].to_string());
            }
        } else {
            i += 1;
        }
    }
    None
}

#[cfg(test)]
mod tests {
    #[test]
    fn selects_only_the_mailbox_domain_or_an_explicit_provider() {
        for (address, host) in [
            ("user@company.example", "imap.company.example"),
            ("user@OUTLOOK.COM", "outlook.office365.com"),
            ("user@DUROVMAIL.COM", "imap.firstmail.ltd"),
            ("user@sub.durovmail.com", "imap.sub.durovmail.com"),
            ("user@microversemail.com", "imap.firstmail.ltd"),
        ] {
            assert_eq!(super::imap_host(address).unwrap(), host);
        }
        assert!(super::imap_host("user@example.com:993").is_err());
    }

    #[test]
    fn gmail_credentials_go_only_to_google_imap() {
        for address in ["example@GMAIL.com", "example@googlemail.com"] {
            assert_eq!(super::imap_host(address).unwrap(), "imap.gmail.com");
        }
    }

    use super::*;

    #[test]
    fn finds_codes_and_skips_colours() {
        assert_eq!(find_code("Your ChatGPT code is 482913"), Some("482913".into()));
        assert_eq!(find_code("color:#202123; code 1234567 then 004211."), Some("004211".into()));
        assert_eq!(find_code("no code here 12345"), None);
        assert_eq!(strip_html("<style>a{color:#111111}</style><p>Code: <b>918273</b></p>").contains("918273"), true);
    }

    #[test]
    fn parses_openai_mail_and_ignores_others() {
        let raw = b"From: OpenAI <noreply@tm.openai.com>\r\nSubject: Your ChatGPT code is 551177\r\nContent-Type: text/plain\r\n\r\nEnter this code: 551177\r\n";
        assert_eq!(code_from_message(raw).unwrap().code, "551177");
        let spam = b"From: shop@example.com\r\nSubject: Sale 123456\r\n\r\n123456\r\n";
        assert!(code_from_message(spam).is_none());
        let signin = b"From: OpenAI <noreply@tm.openai.com>
Subject: New sign-in to your OpenAI account

Time 20:15:44 ip 123456
";
        assert!(code_from_message(signin).is_none());
        let html = b"From: Anthropic <no-reply@mail.anthropic.com>\r\nSubject: Your login code\r\nContent-Type: text/html\r\n\r\n<div style=\"color:#334455\">Code <b>778899</b></div>\r\n";
        assert_eq!(code_from_message(html).unwrap().code, "778899");
    }

    /// Live check against a real mailbox: MAIL_TEST="user@host:password" cargo test live_mailbox -- --ignored --nocapture
    #[test]
    #[ignore]
    fn live_mailbox() {
        let v = std::env::var("MAIL_TEST").expect("MAIL_TEST");
        let (a, p) = v.split_once(':').unwrap();
        let c = imap_latest_code(a, p, None).expect("imap");
        println!("{c:?}");
        assert!(c.is_some());
    }
}
