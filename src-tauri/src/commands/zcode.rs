use anyhow::{Context, Result};
use chrono::{DateTime, Local, NaiveDateTime, TimeZone, Utc};
use std::{fs, path::PathBuf, process::Command};
use uuid::Uuid;

use crate::auth::{credential_storage, storage::replace_private_file, with_store};
use crate::types::{ZcodeAccount, ZcodeAccountInfo, ZcodeBalance, ZcodePlanEntry, ZcodePlanInfo};

fn zcode_dir() -> Result<PathBuf> { Ok(dirs::home_dir().context("Could not find home directory")?.join(".zcode").join("v2")) }
fn files() -> Result<(PathBuf, PathBuf)> { let dir = zcode_dir()?; Ok((dir.join("credentials.json"), dir.join("config.json"))) }
fn info(a: &ZcodeAccount, active: Option<&str>) -> ZcodeAccountInfo { ZcodeAccountInfo { id:a.id.clone(), name:a.name.clone(), is_active: active == Some(a.id.as_str()), created_at:a.created_at, plan:a.plan.clone(), entitlement: entitlement(&a.config_json).into() } }

/// Which Z.ai plan a snapshot holds, read from its own `config.json`.
///
/// ZCode writes the answer there when it signs in: the provider it may use is
/// left `enabled`, the others carry a `systemDisabledReason` such as
/// `coding_plan_not_entitled`. That makes this the one plan fact that is
/// per-account by construction — unlike ZCode's log, which pools every account
/// into one file and can only ever say what the live session holds.
///
/// ponytail: three states, not a tier. Lite/Pro/Max is shown only by a z.ai
/// webview, so nothing on disk distinguishes them; add that here if the desktop
/// app ever starts fetching it over an API it logs.
fn entitlement(config_json: &str) -> &'static str {
    let Ok(config) = serde_json::from_str::<serde_json::Value>(config_json) else { return "none" };
    let enabled = |id: &str| {
        config
            .pointer(&format!("/provider/builtin:{id}"))
            .is_some_and(|p| {
                p.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false)
                    && p.get("systemDisabledReason").is_none()
            })
    };
    if enabled("zai-coding-plan") { "coding" } else if enabled("zai-start-plan") { "start" } else { "none" }
}

#[tauri::command]
pub async fn list_zcode_accounts() -> Result<Vec<ZcodeAccountInfo>, String> {
    super::run_blocking(list_zcode_accounts_from_disk).await
}

fn list_zcode_accounts_from_disk() -> Result<Vec<ZcodeAccountInfo>, String> {
    with_store(|store| {
        recover_switch(store.active_zcode_account_id.as_deref())?;
        let mut changed = false;
        // Live credentials drift as ZCode rotates tokens. Only a positive match
        // can replace the current active badge.
        if let Ok((credentials, config)) = read_live_snapshot() {
            let detected = store
                .zcode_accounts
                .iter()
                .find(|a| a.credentials_json == credentials && a.config_json == config)
                .map(|a| a.id.clone());
            if detected.is_some() && store.active_zcode_account_id != detected {
                store.active_zcode_account_id = detected;
                changed = true;
            }
        }
        // A plan recorded before activation stamps cannot be attributed to the account.
        for account in &mut store.zcode_accounts {
            if account.activated_at.is_none() && account.plan.take().is_some() {
                changed = true;
            }
        }
        let active_id = store.active_zcode_account_id.as_deref();
        if let Some(active) = store
            .zcode_accounts
            .iter_mut()
            .find(|a| Some(a.id.as_str()) == active_id)
        {
            if active.activated_at.is_none() {
                active.activated_at = Some(Utc::now());
                changed = true;
            }
            if let Some(plan) = active.activated_at.and_then(read_live_plan) {
                if active.plan.as_ref() != Some(&plan) {
                    active.plan = Some(plan);
                    changed = true;
                }
            }
        }
        let accounts = store
            .zcode_accounts
            .iter()
            .map(|a| info(a, active_id))
            .collect();
        Ok((accounts, changed))
    })
    .map_err(|e| e.to_string())
}
#[tauri::command]
pub async fn capture_zcode_account(name: String) -> Result<ZcodeAccountInfo, String> {
    super::run_blocking(move || {
        let name = name.trim().to_string();
        if name.is_empty() {
            return Err("Account name is empty".into());
        }
        with_store(|store| {
            recover_switch(store.active_zcode_account_id.as_deref())?;
            if store
                .zcode_accounts
                .iter()
                .any(|a| a.name.eq_ignore_ascii_case(&name))
            {
                anyhow::bail!("An account with this name already exists");
            }
            let (credentials, config) = files()?;
            let credentials_json = fs::read_to_string(&credentials)
                .with_context(|| format!("ZCode credentials not found: {}", credentials.display()))?;
            let config_json = fs::read_to_string(&config)
                .with_context(|| format!("ZCode config not found: {}", config.display()))?;
            serde_json::from_str::<serde_json::Value>(&credentials_json)
                .context("ZCode credentials.json is invalid")?;
            serde_json::from_str::<serde_json::Value>(&config_json)
                .context("ZCode config.json is invalid")?;
            let now = Utc::now();
            let account = ZcodeAccount {
                id: Uuid::new_v4().to_string(),
                name,
                credentials_json,
                config_json,
                created_at: now,
                plan: None,
                activated_at: Some(now),
            };
            store.active_zcode_account_id = Some(account.id.clone());
            let out = info(&account, store.active_zcode_account_id.as_deref());
            store.zcode_accounts.push(account);
            Ok((out, true))
        })
        .map_err(|e| format!("{e:#}"))
    }).await
}
#[tauri::command]
pub async fn activate_zcode_account(id: String) -> Result<bool, String> {
    super::run_blocking(move || activate_zcode_account_on_disk(id)).await
}

// The store's active ID is the commit marker. The encrypted journal survives a
// crash between the two file replacements and the durable store commit.
#[derive(serde::Serialize, serde::Deserialize)]
struct PendingSwitch {
    target: String,
    old: [Option<String>; 2],
    new: [String; 2],
}

fn journal_path() -> Result<PathBuf> {
    Ok(crate::auth::get_config_dir()?.join("zcode-switch.pending"))
}

fn read_optional(path: &std::path::Path) -> Result<Option<String>> {
    match fs::read_to_string(path) {
        Ok(value) => Ok(Some(value)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

fn recover_pair(paths: &[PathBuf; 2], pending: &PendingSwitch, active: Option<&str>) -> Result<()> {
    if active == Some(pending.target.as_str()) { return Ok(()); }
    // Never overwrite credentials edited by ZCode after an interrupted switch.
    let current = [read_optional(&paths[0])?, read_optional(&paths[1])?];
    for i in 0..2 {
        anyhow::ensure!(current[i] == pending.old[i] || current[i].as_ref() == Some(&pending.new[i]),
            "Файлы ZCode изменились после прерывания. Автоматический откат остановлен");
    }
    for i in 0..2 {
        if current[i] == pending.old[i] { continue; }
        match &pending.old[i] {
            Some(data) => replace_private_file(&paths[i], data.as_bytes())?,
            None => fs::remove_file(&paths[i])?,
        }
    }
    Ok(())
}

fn recover_switch(active: Option<&str>) -> Result<()> {
    let path = journal_path()?;
    if !path.try_exists()? { return Ok(()); }
    let bytes = fs::read(&path)?;
    anyhow::ensure!(credential_storage::is_protected(&bytes), "Invalid ZCode journal");
    let mut envelope = credential_storage::decode(&bytes)?;
    let pending: PendingSwitch = serde_json::from_value(
        envelope.extra.remove("pending_zcode").context("Missing ZCode recovery data")?
    )?;
    let (a, b) = files()?;
    recover_pair(&[a, b], &pending, active)?;
    fs::remove_file(path)?;
    Ok(())
}

fn activate_zcode_account_on_disk(id: String) -> Result<bool, String> {
    static SWITCH: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = SWITCH.try_lock().map_err(|_| "ZCode уже переключается")?;
    let mut restart = None;
    let result = with_store(|store| {
        recover_switch(store.active_zcode_account_id.as_deref())?;
        anyhow::ensure!(store.active_zcode_account_id.as_ref() != Some(&id), "ZCode уже активен");
        let account = store.zcode_accounts.iter().find(|a| a.id == id).context("ZCode account not found")?;
        let new = [account.credentials_json.clone(), account.config_json.clone()];
        for data in &new {
            serde_json::from_str::<serde_json::Value>(data.trim_start_matches('\u{feff}'))
                .context("Invalid ZCode profile")?;
        }
        let (credentials, config) = files()?;
        fs::create_dir_all(credentials.parent().context("Invalid ZCode path")?)?;
        restart = close_zcode()?;
        let old = [read_optional(&credentials)?, read_optional(&config)?];
        if let Some(active) = store.zcode_accounts.iter_mut()
            .find(|a| Some(&a.id) == store.active_zcode_account_id.as_ref()) {
            let previous = old[0].as_ref().context("Нет текущих данных входа ZCode")?;
            let settings = old[1].as_ref().context("Нет текущих настроек ZCode")?;
            for data in [previous, settings] {
                serde_json::from_str::<serde_json::Value>(data.trim_start_matches('\u{feff}'))?;
            }
            active.credentials_json = previous.clone();
            active.config_json = settings.clone();
            if let Some(plan) = active.activated_at.and_then(read_live_plan) { active.plan = Some(plan); }
        }
        let pending = PendingSwitch { target: id.clone(), old, new };
        let mut envelope = crate::types::AccountsStore::default();
        envelope.extra.insert("pending_zcode".into(), serde_json::to_value(&pending)?);
        replace_private_file(&journal_path()?, &credential_storage::encode(&envelope)?)?;
        replace_private_file(&credentials, pending.new[0].as_bytes())?;
        replace_private_file(&config, pending.new[1].as_bytes())?;
        store.zcode_accounts.iter_mut().find(|a| a.id == id)
            .context("ZCode account not found")?.activated_at = Some(Utc::now());
        store.active_zcode_account_id = Some(id);
        Ok(((), true))
    });
    let cleanup = with_store(|store| {
        recover_switch(store.active_zcode_account_id.as_deref())?;
        Ok(((), false))
    });
    if let Err(e) = cleanup {
        return Err(format!("Не завершено восстановление ZCode. Закрой ZCode и обнови список. {e:#}"));
    }
    if let Err(error) = result {
        if let Some(path) = restart.as_deref() {
            start_zcode(Some(path)).map_err(|e| format!("{error:#}. Не удалось запустить прежний профиль: {e}"))?;
        }
        return Err(format!("{error:#}"));
    }
    start_zcode(restart.as_deref()).map_err(|e| format!("Профиль сохранён. Запусти ZCode вручную. {e}"))
}

fn read_live_snapshot() -> Result<(String,String)> { let (cred,config)=files()?; Ok((fs::read_to_string(cred)?,fs::read_to_string(config)?)) }
#[tauri::command]
pub async fn delete_zcode_account(id: String) -> Result<(), String> {
    super::run_blocking(move || {
        with_store(|store| {
            recover_switch(store.active_zcode_account_id.as_deref())?;
            crate::backups::before_delete(store)?;
            let before = store.zcode_accounts.len();
            store.zcode_accounts.retain(|a| a.id != id);
            if store.zcode_accounts.len() == before {
                anyhow::bail!("ZCode account not found");
            }
            if store.active_zcode_account_id.as_deref() == Some(id.as_str()) {
                store.active_zcode_account_id = None;
            }
            Ok(((), true))
        })
        .map_err(|e| format!("{e:#}"))
    }).await
}
#[tauri::command]
pub async fn rename_zcode_account(id: String, name: String) -> Result<(), String> {
    super::run_blocking(move || {
        let name = name.trim().to_string();
        if name.is_empty() {
            return Err("Account name is empty".into());
        }
        with_store(|store| {
            let account = store
                .zcode_accounts
                .iter_mut()
                .find(|a| a.id == id)
                .context("ZCode account not found")?;
            account.name = name;
            Ok(((), true))
        })
        .map_err(|e| format!("{e:#}"))
    }).await
}
#[cfg(windows)]
fn powershell(script: &str, path: Option<&str>) -> Result<String> {
    use std::os::windows::process::CommandExt;
    let mut command = Command::new("powershell.exe");
    command.creation_flags(0x08000000).args(["-NoProfile", "-NonInteractive", "-Command", script]);
    if let Some(path) = path { command.env("SWITCHER_ZCODE_PATH", path); }
    let out = command.output()?;
    anyhow::ensure!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr).trim());
    Ok(String::from_utf8(out.stdout)?.trim().to_owned())
}

#[cfg(windows)]
fn close_zcode() -> Result<Option<String>> {
    let path = powershell(r#"
[Console]::OutputEncoding = [Text.UTF8Encoding]::new()
$ErrorActionPreference = 'Stop'
$apps = @(Get-Process -Name ZCode -ErrorAction SilentlyContinue)
if (!$apps.Count) { exit 0 }
$paths = @($apps | Select-Object -ExpandProperty Path -Unique)
if ($paths.Count -ne 1 -or !$paths[0]) { throw 'Cannot identify one ZCode installation' }
$apps | Where-Object MainWindowHandle | ForEach-Object { [void]$_.CloseMainWindow() }
for ($i=0; $i -lt 40; $i++) {
    if (!(Get-Process -Name ZCode -ErrorAction SilentlyContinue)) { $paths[0]; exit 0 }
    Start-Sleep -Milliseconds 100
}
throw 'Close ZCode completely before switching profiles'
"#, None)?;
    Ok((!path.is_empty()).then_some(path))
}

#[cfg(not(windows))]
fn close_zcode() -> Result<Option<String>> {
    let out = Command::new("ps").args(["-A", "-o", "comm="]).output()?;
    anyhow::ensure!(out.status.success(), "Cannot check ZCode processes");
    anyhow::ensure!(!String::from_utf8_lossy(&out.stdout).lines().any(|line|
        line.trim().rsplit('/').next().is_some_and(|s| s.eq_ignore_ascii_case("zcode"))),
        "Close ZCode before switching profiles");
    Ok(None)
}

#[cfg(windows)]
fn start_zcode(path: Option<&str>) -> Result<bool> {
    powershell(r#"
[Console]::OutputEncoding = [Text.UTF8Encoding]::new()
$ErrorActionPreference = 'Stop'
$exe = if ($env:SWITCHER_ZCODE_PATH) { $env:SWITCHER_ZCODE_PATH } else { 'ZCode.exe' }
Start-Process -FilePath $exe
for ($i=0; $i -lt 80; $i++) {
    $app = Get-Process -Name ZCode -ErrorAction SilentlyContinue |
        Where-Object { $_.MainWindowHandle -ne 0 -and $_.Responding -and
          (!$env:SWITCHER_ZCODE_PATH -or $_.Path -eq $env:SWITCHER_ZCODE_PATH) }
    if ($app) { exit 0 }
    Start-Sleep -Milliseconds 125
}
throw 'ZCode window did not appear'
"#, Some(path.unwrap_or("")))?;
    Ok(true)
}
#[cfg(not(windows))]
fn start_zcode(_: Option<&str>) -> Result<bool> { Ok(false) }

// ── Z.ai plan + token balances ───────────────────────────────────────────────
//
// ZCode asks https://zcode.z.ai/api/v1/zcode-plan/billing/balance for this and
// writes the parsed answer into its own daily log. We read that back rather than
// calling the API ourselves: the OAuth token lives in credentials.json, which
// ZCode encrypts with a device-bound key we deliberately never decrypt.
//
// ponytail: log scraping, keyed on the first field of the object ZCode logs.
// Anchoring on the URL instead would match the `"url"` field near the object's
// end and parse whatever came after it. Swap this for a direct billing call if
// that endpoint's query parameters ever get documented.
const BALANCE_LOG_MARKER: &str = "{\"balanceCount\"";

fn zcode_log_dir() -> Result<PathBuf> { Ok(zcode_dir()?.join("logs")) }

/// Newest ZCode log files first, capped at a few days so a long-idle install
/// does not make us read a hundred megabytes.
fn recent_zcode_logs() -> Result<Vec<PathBuf>> {
    let mut files: Vec<PathBuf> = fs::read_dir(zcode_log_dir()?)?
        .filter_map(|entry| entry.ok().map(|entry| entry.path()))
        .filter(|path| path.extension().is_some_and(|ext| ext == "log"))
        .collect();
    // The names are ISO dates (2026-09-17.log), so lexical order is chronological.
    files.sort();
    files.reverse();
    files.truncate(3);
    Ok(files)
}

/// The JSON object that starts at `from`, respecting strings and escapes.
fn json_object_at(text: &str, from: usize) -> Option<&str> {
    let bytes = text.as_bytes();
    let start = from + text[from..].find('{')?;
    let (mut depth, mut in_string, mut escaped) = (0i32, false, false);
    for index in start..bytes.len() {
        let byte = bytes[index];
        if in_string {
            if escaped { escaped = false; }
            else if byte == b'\\' { escaped = true; }
            else if byte == b'"' { in_string = false; }
            continue;
        }
        match byte {
            b'"' => in_string = true,
            b'{' => depth += 1,
            b'}' => {
                depth -= 1;
                if depth == 0 { return text.get(start..=index); }
            }
            _ => {}
        }
    }
    None
}

/// The timestamp of the log line containing `idx`. ZCode prefixes every line
/// with `[YYYY-MM-DD HH:MM:SS.mmm]` in local time.
fn entry_time(text: &str, idx: usize) -> Option<DateTime<Local>> {
    let line_start = text[..idx].rfind('\n').map(|i| i + 1).unwrap_or(0);
    let stamp = text.get(line_start..)?.strip_prefix('[')?.get(..23)?;
    let naive = NaiveDateTime::parse_from_str(stamp, "%Y-%m-%d %H:%M:%S%.3f").ok()?;
    Local.from_local_datetime(&naive).single()
}

/// Newest non-empty balance response in one log, falling back to the newest
/// response of any kind so an account with genuinely no plan still reports that
/// rather than looking unread.
fn newest_balance_in(
    text: &str,
    since: DateTime<Local>,
) -> Option<(Vec<ZcodePlanEntry>, Vec<ZcodeBalance>)> {
    let mut search_end = text.len();
    let mut newest: Option<(Vec<ZcodePlanEntry>, Vec<ZcodeBalance>)> = None;

    for _ in 0..40 {
        let Some(start) = text[..search_end].rfind(BALANCE_LOG_MARKER) else { break };
        search_end = start;
        // Entries written before this snapshot went live belong to whoever was
        // signed in then. Reading past that point is how a parked account ended
        // up wearing another account's plan.
        match entry_time(text, start) {
            Some(at) if at >= since => {}
            Some(_) => break,
            None => continue,
        }
        let Some(raw) = json_object_at(text, start) else { continue };
        let Ok(value) = serde_json::from_str::<serde_json::Value>(raw) else { continue };

        let balances = value
            .get("balances")
            .or_else(|| value.pointer("/payload/data/balances"))
            .and_then(|v| serde_json::from_value::<Vec<ZcodeBalance>>(v.clone()).ok())
            .unwrap_or_default();
        let plans = value
            .pointer("/payload/data/plans")
            .and_then(|v| serde_json::from_value::<Vec<ZcodePlanEntry>>(v.clone()).ok())
            .unwrap_or_default();

        if !plans.is_empty() || !balances.is_empty() {
            return Some((plans, balances));
        }
        newest.get_or_insert((plans, balances));
    }

    newest
}

fn read_live_plan(since: DateTime<Utc>) -> Option<ZcodePlanInfo> {
    let since = since.with_timezone(&Local);
    for path in recent_zcode_logs().ok()? {
        let Ok(text) = fs::read_to_string(&path) else { continue };
        // Walk this log's balance responses newest-first and take the first that
        // actually carries plans. ZCode's most recent call is regularly empty
        // (a transient answer, or one made before the session settled), and
        // taking it at face value hid plans the account really holds.
        let Some((plans, balances)) = newest_balance_in(&text, since) else { continue };
        return Some(ZcodePlanInfo { plans, balances, captured_at: Some(Utc::now()) });
    }
    None
}

/// Import a snapshot from a `credentials.json` saved elsewhere (another
/// profile, a backup). `config.json` is taken from the same folder when it is
/// there; otherwise the live one is reused, which is enough because it holds
/// provider settings rather than the sign-in itself.
#[tauri::command]
pub async fn import_zcode_account_from_file(name: String, path: String) -> Result<ZcodeAccountInfo, String> {
    super::run_blocking(move || {
        let name = name.trim().to_string();
        if name.is_empty() { return Err("Account name is empty".into()) }

        let credentials_path = PathBuf::from(&path);
        let credentials_json = fs::read_to_string(&credentials_path)
            .map_err(|e| format!("Could not read {}: {e}", credentials_path.display()))?;
        serde_json::from_str::<serde_json::Value>(&credentials_json)
            .map_err(|_| "That file is not valid JSON — pick ~/.zcode/v2/credentials.json".to_string())?;

        let sibling = credentials_path.with_file_name("config.json");
        let config_json = match fs::read_to_string(&sibling) {
            Ok(text) => text,
            Err(_) => {
                let (_, live_config) = files().map_err(|e| format!("{e:#}"))?;
                fs::read_to_string(&live_config)
                    .map_err(|_| "No config.json next to that file and none in ~/.zcode/v2".to_string())?
            }
        };
        serde_json::from_str::<serde_json::Value>(&config_json)
            .map_err(|_| "config.json is not valid JSON".to_string())?;

        with_store(|store| {
            recover_switch(store.active_zcode_account_id.as_deref())?;
            if store
                .zcode_accounts
                .iter()
                .any(|a| a.name.eq_ignore_ascii_case(&name))
            {
                anyhow::bail!("An account with this name already exists");
            }
            let account = ZcodeAccount {
                id: Uuid::new_v4().to_string(),
                name,
                credentials_json,
                config_json,
                created_at: Utc::now(),
                // Imported snapshots have no local balance history to read.
                plan: None,
                activated_at: None,
            };
            let out = info(&account, store.active_zcode_account_id.as_deref());
            store.zcode_accounts.push(account);
            Ok((out, true))
        })
        .map_err(|e| format!("{e:#}"))
    }).await
}

#[cfg(test)]
mod tests {
    use super::{entitlement, recover_pair, PendingSwitch};
    use std::fs;

    // A failed second replacement or store commit must not mix two profiles.
    #[test]
    fn interrupted_switch_restores_only_uncommitted_files() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let paths = [dir.path().join("credentials.json"), dir.path().join("config.json")];
        let pending = PendingSwitch {
            target: "next".into(),
            old: [Some("old".into()), None],
            new: ["token".into(), "settings".into()],
        };
        for writes in 1..=2 {
            for (i, path) in paths.iter().enumerate().take(writes) {
                fs::write(path, &pending.new[i])?;
            }
            recover_pair(&paths, &pending, Some("previous"))?;
            assert_eq!(fs::read_to_string(&paths[0])?, "old");
            assert!(!paths[1].exists());
        }
        fs::write(&paths[0], "token")?;
        fs::write(&paths[1], "settings")?;
        recover_pair(&paths, &pending, Some("next"))?;
        assert_eq!(fs::read_to_string(&paths[0])?, "token");
        fs::write(&paths[1], "external change")?;
        assert!(recover_pair(&paths, &pending, None).is_err());
        assert_eq!(fs::read_to_string(&paths[0])?, "token");
        assert_eq!(fs::read_to_string(&paths[1])?, "external change");
        Ok(())
    }

    /// The three shapes ZCode writes, taken from real config.json snapshots.
    #[test]
    fn entitlement_reads_the_enabled_provider() {
        let coding = r#"{"provider":{"builtin:zai-coding-plan":{"enabled":true},
            "builtin:zai-start-plan":{"enabled":false,"systemDisabledReason":"coding_plan_not_entitled"}}}"#;
        let start = r#"{"provider":{"builtin:zai-coding-plan":{"enabled":false,"systemDisabledReason":"coding_plan_not_entitled"},
            "builtin:zai-start-plan":{"enabled":true}}}"#;
        let bare = r#"{"provider":{}}"#;

        assert_eq!(entitlement(coding), "coding");
        assert_eq!(entitlement(start), "start");
        assert_eq!(entitlement(bare), "none");
        assert_eq!(entitlement("not json"), "none");
    }
}
