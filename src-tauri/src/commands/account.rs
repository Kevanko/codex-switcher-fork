//! Account management Tauri commands

use crate::auth::{
    add_account, claude_token_expired, create_chatgpt_account_from_refresh_token,
    get_active_account, import_from_auth_json, import_from_auth_json_contents,
    import_from_claude_credentials, import_from_claude_credentials_contents, load_accounts,
    reconcile_active_account_with_current_auth, refresh_claude_tokens, remove_account,
    save_accounts, set_active_account, set_active_claude_account, switch_to_account,
    switch_to_claude_account, touch_account,
};
use crate::auth::desktop_state::{keep_local_preferences, owner_scope, LocalDesktopState};
use crate::commands::process::{
    restart_codex_process, snapshot_restart_target, terminate_codex_processes,
};
use crate::types::{
    AccountInfo, AccountProvider, AccountsStore, AuthData, ImportAccountsSummary, StoredAccount,
};

use anyhow::Context;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use chacha20poly1305::{
    aead::{Aead, KeyInit},
    XChaCha20Poly1305, XNonce,
};
use flate2::{read::ZlibDecoder, write::ZlibEncoder, Compression};
use futures::{stream, StreamExt};
use pbkdf2::pbkdf2_hmac;
use rand::RngCore;
use sha2::Sha256;
use std::collections::HashSet;
use std::fs;
use std::io::{Read, Write};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

const SLIM_EXPORT_PREFIX: &str = "css1.";
const SLIM_FORMAT_VERSION: u8 = 1;
const SLIM_AUTH_API_KEY: u8 = 0;
const SLIM_AUTH_CHATGPT: u8 = 1;

const FULL_FILE_MAGIC: &[u8; 4] = b"CSWF";
const FULL_FILE_VERSION: u8 = 1;
const FULL_SALT_LEN: usize = 16;
const FULL_NONCE_LEN: usize = 24;
const FULL_KDF_ITERATIONS: u32 = 210_000;
const FULL_PRESET_PASSPHRASE: &str = "gT7kQ9mV2xN4pL8sR1dH6zW3cB5yF0uJ_aE7nK2tP9vM4rX1";

const MAX_IMPORT_JSON_BYTES: u64 = 2 * 1024 * 1024;
const MAX_IMPORT_FILE_BYTES: u64 = 8 * 1024 * 1024;
const SLIM_IMPORT_CONCURRENCY: usize = 6;

#[derive(Debug, serde::Serialize, serde::Deserialize)]
struct SlimPayload {
    #[serde(rename = "v")]
    version: u8,
    #[serde(rename = "a", skip_serializing_if = "Option::is_none")]
    active_name: Option<String>,
    #[serde(rename = "c")]
    accounts: Vec<SlimAccountPayload>,
}

#[derive(Debug, serde::Serialize, serde::Deserialize)]
struct SlimAccountPayload {
    #[serde(rename = "n")]
    name: String,
    #[serde(rename = "t")]
    auth_type: u8,
    #[serde(rename = "k", skip_serializing_if = "Option::is_none")]
    api_key: Option<String>,
    #[serde(rename = "r", skip_serializing_if = "Option::is_none")]
    refresh_token: Option<String>,
}

/// List all accounts with their info
#[tauri::command]
pub async fn list_accounts() -> Result<Vec<AccountInfo>, String> {
    let _ = reconcile_active_account_with_current_auth();
    let _ = crate::auth::switcher::reconcile_active_claude_account();
    let store = load_accounts().map_err(|e| e.to_string())?;
    let active_id = store.active_account_id.as_deref();
    let active_claude_id = store.active_claude_account_id.as_deref();

    let accounts: Vec<AccountInfo> = store
        .accounts
        .iter()
        .map(|a| AccountInfo::from_stored(a, active_id, active_claude_id))
        .collect();

    Ok(accounts)
}

/// Check whether the current ~/.claude/.credentials.json matches a known account.
/// Returns "file_not_found" | "matched" | "unknown".
#[tauri::command]
pub async fn check_claude_file_status() -> Result<String, String> {
    use crate::auth::switcher::{reconcile_active_claude_account, ClaudeReconcileResult};
    match reconcile_active_claude_account().map_err(|e| e.to_string())? {
        ClaudeReconcileResult::FileNotFound => Ok("file_not_found".to_string()),
        ClaudeReconcileResult::MatchedAccount(_) => Ok("matched".to_string()),
        ClaudeReconcileResult::UnknownCredentials => Ok("unknown".to_string()),
    }
}

/// Is the Codex session in ~/.codex/auth.json one we already store?
///
/// The same three-way answer as check_claude_file_status, so a login done in
/// Codex itself can be offered for adding instead of quietly going unnoticed.
#[tauri::command]
pub async fn check_codex_file_status() -> Result<String, String> {
    use crate::auth::switcher::read_current_auth;

    let Some(_) = read_current_auth().map_err(|e| e.to_string())? else {
        return Ok("file_not_found".to_string());
    };
    match reconcile_active_account_with_current_auth().map_err(|e| e.to_string())? {
        Some(_) => Ok("matched".to_string()),
        None => Ok("unknown".to_string()),
    }
}

/// Add whatever Codex is signed into right now as a new account.
#[tauri::command]
pub async fn add_codex_account_from_active_session(name: String) -> Result<AccountInfo, String> {
    let path = crate::auth::switcher::get_codex_auth_file().map_err(|e| e.to_string())?;
    add_account_from_file(path.to_string_lossy().to_string(), name).await
}

/// Sign Claude Code out so the user can log in to a different account.
/// Only the Claude login is removed from ~/.claude/.credentials.json — MCP
/// connector logins stored in the same file stay. accounts.json is untouched.
#[tauri::command]
pub async fn clear_claude_active_session() -> Result<(), String> {

    // Capture any rotated tokens for the active account before deleting the
    // file — otherwise the stored copy keeps a stale (revoked) refresh_token.
    let store = load_accounts().map_err(|e| e.to_string())?;
    if let Some(active_id) = store.active_claude_account_id.as_deref() {
        let _ = crate::auth::storage::sync_claude_tokens_from_file(active_id);
    }

    crate::auth::switcher::write_claude_session(None).map_err(|e| e.to_string())?;
    // Clear the active pointer so the UI reflects the logged-out state.
    let mut store = load_accounts().map_err(|e| e.to_string())?;
    if store.active_claude_account_id.is_some() {
        store.active_claude_account_id = None;
        save_accounts(&store).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Add a Claude account by reading the currently active ~/.claude/.credentials.json.
/// Fails if that refresh_token is already stored under any account.
#[tauri::command]
pub async fn add_claude_account_from_active_session(
    name: String,
) -> Result<AccountInfo, String> {
    let session = crate::auth::switcher::read_claude_session()
        .map_err(|e| e.to_string())?
        .ok_or_else(|| {
            "Claude Code is not signed in. Run `claude`, log in, then try again.".to_string()
        })?;
    let content = serde_json::to_string(&session).map_err(|e| e.to_string())?;
    let account =
        import_from_claude_credentials_contents(&content, name).map_err(|e| e.to_string())?;
    let stored = add_new_claude_account(account)?;

    let store = load_accounts().map_err(|e| e.to_string())?;
    let active_id = store.active_account_id.as_deref();
    let active_claude_id = store.active_claude_account_id.as_deref();
    Ok(AccountInfo::from_stored(&stored, active_id, active_claude_id))
}

/// Replace the active Claude account's full credentials with whatever is in
/// ~/.claude/.credentials.json right now (new refresh_token included).
/// Used when the user re-authenticated outside the switcher.
#[tauri::command]
pub async fn update_active_claude_account_from_file() -> Result<(), String> {
    let file_creds = crate::auth::switcher::read_claude_session()
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Claude Code is not signed in".to_string())?;

    let mut store = load_accounts().map_err(|e| e.to_string())?;
    let active_id = store
        .active_claude_account_id
        .clone()
        .ok_or_else(|| "No active Claude account to update".to_string())?;

    let account = store
        .accounts
        .iter_mut()
        .find(|a| a.id == active_id)
        .ok_or_else(|| "Active Claude account not found in store".to_string())?;

    match &mut account.auth_data {
        AuthData::ClaudeOAuth {
            access_token,
            refresh_token,
            expires_at,
            scopes,
            subscription_type,
            rate_limit_tier,
            organization_uuid,
        } => {
            *access_token = file_creds.claude_ai_oauth.access_token;
            *refresh_token = file_creds.claude_ai_oauth.refresh_token;
            *expires_at = file_creds.claude_ai_oauth.expires_at;
            *scopes = file_creds.claude_ai_oauth.scopes;
            *subscription_type = file_creds.claude_ai_oauth.subscription_type;
            *rate_limit_tier = file_creds.claude_ai_oauth.rate_limit_tier;
            *organization_uuid = file_creds.organization_uuid;
        }
        _ => return Err("Active account is not a Claude OAuth account".to_string()),
    }

    save_accounts(&store).map_err(|e| e.to_string())?;
    Ok(())
}

/// Get the currently active account
#[tauri::command]
pub async fn get_active_account_info() -> Result<Option<AccountInfo>, String> {
    let _ = reconcile_active_account_with_current_auth();
    let store = load_accounts().map_err(|e| e.to_string())?;
    let active_id = store.active_account_id.as_deref();
    let active_claude_id = store.active_claude_account_id.as_deref();

    if let Some(active) = get_active_account().map_err(|e| e.to_string())? {
        Ok(Some(AccountInfo::from_stored(
            &active,
            active_id,
            active_claude_id,
        )))
    } else {
        Ok(None)
    }
}

/// Add an account from an auth.json file
#[tauri::command]
pub async fn add_account_from_file(path: String, name: String) -> Result<AccountInfo, String> {
    // Import from the file
    let account = import_from_auth_json(&path, name).map_err(|e| e.to_string())?;

    // Add to storage
    let stored = add_account(account).map_err(|e| e.to_string())?;
    finalize_added_account_state(&stored).map_err(|e| e.to_string())?;

    let store = load_accounts().map_err(|e| e.to_string())?;
    let active_id = store.active_account_id.as_deref();
    let active_claude_id = store.active_claude_account_id.as_deref();

    Ok(AccountInfo::from_stored(
        &stored,
        active_id,
        active_claude_id,
    ))
}

/// Add an account from uploaded auth.json contents.
pub async fn add_account_from_auth_json_text(
    name: String,
    contents: String,
) -> Result<AccountInfo, String> {
    let account = import_from_auth_json_contents(&contents, name).map_err(|e| e.to_string())?;
    let stored = add_account(account).map_err(|e| e.to_string())?;
    finalize_added_account_state(&stored).map_err(|e| e.to_string())?;

    let store = load_accounts().map_err(|e| e.to_string())?;
    let active_id = store.active_account_id.as_deref();
    let active_claude_id = store.active_claude_account_id.as_deref();

    Ok(AccountInfo::from_stored(
        &stored,
        active_id,
        active_claude_id,
    ))
}

/// Store a freshly imported Claude account, refusing a second copy of one that
/// is already stored: two entries sharing a refresh-token chain would rotate it
/// out from under each other and both end up signed out.
fn add_new_claude_account(account: StoredAccount) -> Result<StoredAccount, String> {
    if let AuthData::ClaudeOAuth { refresh_token, access_token, .. } = &account.auth_data {
        let store = load_accounts().map_err(|e| e.to_string())?;
        let existing = store.accounts.iter().find(|a| {
            matches!(&a.auth_data, AuthData::ClaudeOAuth { refresh_token: r, access_token: t, .. }
                if r == refresh_token || t == access_token)
        });
        if let Some(existing) = existing {
            return Err(format!(
                "This Claude account is already added as '{}'",
                existing.name
            ));
        }
    }
    add_account(account).map_err(|e| e.to_string())
}

/// Add a Claude account from a .credentials.json file
#[tauri::command]
pub async fn add_claude_account_from_file(
    path: String,
    name: String,
) -> Result<AccountInfo, String> {
    let account = import_from_claude_credentials(&path, name).map_err(|e| e.to_string())?;
    let stored = add_new_claude_account(account)?;

    let store = load_accounts().map_err(|e| e.to_string())?;
    let active_id = store.active_account_id.as_deref();
    let active_claude_id = store.active_claude_account_id.as_deref();

    Ok(AccountInfo::from_stored(
        &stored,
        active_id,
        active_claude_id,
    ))
}

/// Add a Claude account from uploaded .credentials.json contents.
pub async fn add_claude_account_from_credentials_text(
    name: String,
    contents: String,
) -> Result<AccountInfo, String> {
    let account =
        import_from_claude_credentials_contents(&contents, name).map_err(|e| e.to_string())?;
    let stored = add_new_claude_account(account)?;

    let store = load_accounts().map_err(|e| e.to_string())?;
    let active_id = store.active_account_id.as_deref();
    let active_claude_id = store.active_claude_account_id.as_deref();

    Ok(AccountInfo::from_stored(
        &stored,
        active_id,
        active_claude_id,
    ))
}

static SWITCH_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
static PENDING_CODEX_RESTART: std::sync::Mutex<Option<crate::commands::process::CodexRestartTarget>> =
    std::sync::Mutex::new(None);

/// Switch to a different account
#[tauri::command]
pub async fn switch_account(account_id: String) -> Result<(), String> {
    let store = load_accounts().map_err(|e| e.to_string())?;

    // Find the account
    let account = store
        .accounts
        .iter()
        .find(|a| a.id == account_id)
        .ok_or_else(|| format!("Account not found: {account_id}"))?;

    if account.provider == AccountProvider::Claude {
        // A gateway (GLM) key, a CLI token, or even a stray ANTHROPIC_API_KEY left
        // by some other tool would shadow this OAuth login ("connectors disabled …
        // takes precedence"). Wipe every override so Claude Code actually uses the
        // account we're switching to via ~/.claude/.credentials.json.
        let _ = crate::commands::gateway::clear_claude_auth_overrides();
        // Before switching, sync the currently active Claude account's tokens
        // from the live .credentials.json so our DB stays up-to-date.
        if let Some(active_claude_id) = store.active_claude_account_id.as_deref() {
            if active_claude_id != account_id {
                let _ = crate::auth::storage::sync_claude_tokens_from_file(active_claude_id);
            }
        }
        // Reload store after potential sync
        let store = load_accounts().map_err(|e| e.to_string())?;
        let account = store
            .accounts
            .iter()
            .find(|a| a.id == account_id)
            .ok_or_else(|| format!("Account not found: {account_id}"))?;

        // We're about to make this account active and nothing else on this
        // machine owns its credential yet (Claude Code only refreshes whichever
        // account is *currently* active) — the one safe window to refresh a
        // stale token ourselves, so /usage works immediately instead of needing
        // a manual `claude` session first. Best-effort: on failure we still
        // switch with the (possibly stale) stored token, same as before.
        let account = if let AuthData::ClaudeOAuth { expires_at, .. } = &account.auth_data {
            if claude_token_expired(*expires_at) {
                match refresh_claude_tokens(account).await {
                    Ok(refreshed) => refreshed,
                    Err(err) => {
                        println!("[Auth] Pre-switch Claude token refresh failed: {err}");
                        account.clone()
                    }
                }
            } else {
                account.clone()
            }
        } else {
            account.clone()
        };

        switch_to_claude_account(&account).map_err(|e| e.to_string())?;
        set_active_claude_account(&account_id).map_err(|e| e.to_string())?;
        touch_account(&account_id).map_err(|e| e.to_string())?;
        return Ok(());
    }

    // One switch at a time (window and tray), and no token rotation in between:
    // a refresh finishing mid-switch would write the old account back to auth.json.
    let _switch = SWITCH_LOCK.lock().await;
    let _refresh = crate::auth::token_refresh::REFRESH_LOCK.lock().await;
    let store = load_accounts().map_err(|e| e.to_string())?;
    let outgoing_scope = crate::auth::read_current_auth().ok().flatten()
        .and_then(|auth| auth.tokens)
        .and_then(|tokens| owner_scope(&tokens.id_token, tokens.account_id.as_deref()));
    let codex_home = crate::auth::get_codex_home().map_err(|e| e.to_string())?;
    let desktop_db = codex_home.join(".codex-global-state.sqlite");
    let capture_chat = || {
        let scope = outgoing_scope.as_deref()?;
        match LocalDesktopState::capture(&desktop_db, scope) {
            Ok(chat) => chat,
            Err(error) => {
                crate::applog::log("WARN", &format!("Could not read local Codex state: {error:#}"));
                None
            }
        }
    };

    let (running_pids, restart_target) = snapshot_restart_target().map_err(|e| e.to_string())?;
    let before_close = capture_chat();
    if let Some(chat) = &before_close {
        chat.save_draft_copies(&codex_home)
            .map_err(|error| format!("Не удалось сохранить копию черновика Codex: {error:#}"))?;
    }
    let restart_target = {
        let mut pending = PENDING_CODEX_RESTART.lock().map_err(|e| e.to_string())?;
        if restart_target.is_some() {
            *pending = restart_target;
        }
        pending.clone()
    };
    if !running_pids.is_empty() {
        tokio::task::spawn_blocking(move || {
            terminate_codex_processes(&running_pids)?;
            let (remaining, _) = snapshot_restart_target()?;
            if !remaining.is_empty() {
                anyhow::bail!("Codex started again before the account could be switched (PIDs: {remaining:?})");
            }
            Ok(())
        })
            .await.map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?;
    }

    let chat = match (before_close, capture_chat()) {
        (Some(before), Some(after)) => Some(before.with_after_close(after)),
        (before, after) => after.or(before),
    };
    let mut delayed_draft = None;
    let switched = (|| -> anyhow::Result<()> {
        if let Some(chat) = &chat {
            if chat.save_draft_copies(&codex_home)? > 0 {
                crate::applog::log("INFO", "Saved local Codex draft copies in notes/switcher-drafts");
            }
        }
        // Save tokens after Codex exits so its final writes are included.
        if let Some(active_codex_id) = store.active_account_id.as_deref() {
            if active_codex_id != account_id {
                crate::auth::storage::sync_codex_tokens_from_file(active_codex_id)?;
            }
        }
        let store = load_accounts()?;
        let account = store.accounts.iter().find(|a| a.id == account_id)
            .ok_or_else(|| anyhow::anyhow!("Account not found: {account_id}"))?;
        switch_to_account(account)?;
        if let AuthData::ChatGPT { id_token, account_id: workspace, .. } = &account.auth_data {
            if let Some(destination) = owner_scope(id_token, workspace.as_deref()) {
                if let Some(chat) = &chat {
                    let defer = cfg!(windows) && chat.has_draft()
                        && !LocalDesktopState::owner_confirmed(&desktop_db, &destination).unwrap_or(false);
                    match chat.restore(&desktop_db, &destination, !defer) {
                        Ok(()) if defer => delayed_draft = Some(destination.clone()),
                        Ok(()) => {}
                        Err(error) => crate::applog::log("WARN", &format!("Could not restore the last local Codex chat: {error:#}")),
                    }
                }
                if let Some(source) = outgoing_scope.as_deref() {
                    if let Err(error) = keep_local_preferences(&desktop_db, source, &destination) {
                        crate::applog::log("WARN", &format!("Could not preserve local Codex preferences: {error:#}"));
                    }
                }
            }
        }
        set_active_account(&account_id)?;
        touch_account(&account_id)?;
        Ok(())
    })();

    // Restart Antigravity background process if it is running
    // This allows it to pick up the new authorization file seamlessly
    if let Ok(pids) = find_antigravity_processes().map(|pids| if switched.is_ok() { pids } else { Vec::new() }) {
        for pid in pids {
            #[cfg(unix)]
            {
                let _ = std::process::Command::new("kill")
                    .arg("-9")
                    .arg(pid.to_string())
                    .output();
            }
            #[cfg(windows)]
            {
                let _ = std::process::Command::new("taskkill")
                    .args(["/F", "/PID", &pid.to_string()])
                    .output();
            }
        }
    }

    let _ = reconcile_active_account_with_current_auth();
    let restore_draft = switched.is_ok().then_some(delayed_draft).flatten().zip(chat);
    let restarted = tokio::task::spawn_blocking(move || -> anyhow::Result<bool> {
        // The Windows desktop can be discovered even if a previous attempt left it closed.
        if !cfg!(windows) && restart_target.is_none() {
            return Ok(false);
        }
        let started = restart_codex_process(restart_target.as_ref())?;
        #[cfg(windows)]
        if let (true, Some((destination, chat))) = (started, restore_draft) {
            crate::commands::process::restore_windows_codex_draft(
                &chat, &desktop_db, &destination, restart_target.as_ref(),
            )?;
        }
        #[cfg(not(windows))]
        let _ = restore_draft;
        Ok(started)
    }).await.map_err(|e| e.to_string())?;
    if matches!(restarted, Ok(true)) {
        *PENDING_CODEX_RESTART.lock().map_err(|e| e.to_string())? = None;
    }
    match (switched, restarted) {
        (Ok(()), Ok(_)) => Ok(()),
        (Ok(()), Err(error)) => Err(format!("Аккаунт переключён, но Codex не запустился: {error:#}")),
        (Err(error), Ok(_)) => Err(error.to_string()),
        (Err(error), Err(restart)) => Err(format!("{error:#}; Codex restart failed: {restart:#}")),
    }
}

/// Remove an account
#[tauri::command]
pub async fn delete_account(account_id: String) -> Result<(), String> {
    let _ = crate::backups::create("before-delete");
    remove_account(&account_id).map_err(|e| e.to_string())?;
    Ok(())
}

/// Rename an account
#[tauri::command]
pub async fn rename_account(account_id: String, new_name: String) -> Result<(), String> {
    crate::auth::storage::update_account_metadata(&account_id, Some(new_name), None, None, None)
        .map_err(|e| e.to_string())?;
    Ok(())
}

const SHARE_FORMAT_KEY: &str = "codex_switcher_account";

/// One account as pasteable JSON: `{codex_switcher_account, name, provider, auth}`,
/// where `auth` is exactly the auth.json / .credentials.json the CLI would read.
/// Tokens are copied as-is (no refresh), so the original login is not rotated away.
#[tauri::command]
pub async fn export_account_json(account_id: String, include_bindings: Option<bool>) -> Result<String, String> {
    let store = load_accounts().map_err(|e| e.to_string())?;
    // The CLI may have rotated the live tokens since we last stored them.
    if store.active_account_id.as_deref() == Some(account_id.as_str()) {
        let _ = crate::auth::storage::sync_codex_tokens_from_file(&account_id);
    }
    if store.active_claude_account_id.as_deref() == Some(account_id.as_str()) {
        let _ = crate::auth::storage::sync_claude_tokens_from_file(&account_id);
    }
    let store = load_accounts().map_err(|e| e.to_string())?;
    let account = store
        .accounts
        .iter()
        .find(|a| a.id == account_id)
        .ok_or_else(|| format!("Account not found: {account_id}"))?;

    let (provider, auth) = match account.provider {
        AccountProvider::Claude => (
            "claude",
            serde_json::to_value(
                crate::auth::switcher::create_claude_credentials(account)
                    .map_err(|e| e.to_string())?,
            ),
        ),
        AccountProvider::Codex => (
            "codex",
            serde_json::to_value(
                crate::auth::switcher::create_auth_json(account).map_err(|e| e.to_string())?,
            ),
        ),
    };
    let mut payload = serde_json::json!({
        SHARE_FORMAT_KEY: 1,
        "name": account.name,
        "provider": provider,
        "auth": auth.map_err(|e| e.to_string())?,
    });
    if include_bindings.unwrap_or(false) {
        let bindings = share_bindings(&account.extra);
        if !bindings.is_empty() {
            payload["bindings"] = serde_json::Value::Object(bindings);
        }
    }
    serde_json::to_string_pretty(&payload).map_err(|e| e.to_string())
}

fn share_bindings(
    fields: &serde_json::Map<String, serde_json::Value>,
) -> serde_json::Map<String, serde_json::Value> {
    crate::backups::SHARE_BINDINGS.iter().filter_map(|key| {
        let value = fields.get(*key)?;
        let value = if *key == "mail_login" {
            let address = value.get("address")?.as_str()?;
            let password = value.get("password")?.as_str()?;
            if address.trim().is_empty() || password.is_empty() {
                return None;
            }
            serde_json::json!({ "address": address, "password": password })
        } else {
            let secret = value.as_str().filter(|value| !value.is_empty())?;
            serde_json::Value::String(secret.to_owned())
        };
        Some((key.to_string(), value))
    }).collect()
}

/// Add an account from pasted JSON: the shape `export_account_json` produces, or a
/// raw Codex auth.json / Claude .credentials.json. Provider is detected from the content.
#[tauri::command]
pub async fn import_account_json(
    contents: String,
    name: Option<String>,
) -> Result<AccountInfo, String> {
    let value: serde_json::Value = serde_json::from_str(contents.trim())
        .map_err(|e| format!("Not valid JSON: {e}"))?;
    let (auth, shared_name) = match value.get("auth") {
        Some(auth) if value.get(SHARE_FORMAT_KEY).is_some() => {
            (auth.clone(), value.get("name").and_then(|n| n.as_str()).map(String::from))
        }
        _ => (value.clone(), None),
    };
    let is_claude = auth.get("claudeAiOauth").is_some();
    let provider = if is_claude { AccountProvider::Claude } else { AccountProvider::Codex };

    let base = name
        .map(|n| n.trim().to_string())
        .filter(|n| !n.is_empty())
        .or(shared_name.filter(|n| !n.trim().is_empty()))
        .unwrap_or_else(|| "Imported".to_string());
    let store = load_accounts().map_err(|e| e.to_string())?;
    let taken = |n: &str| store.accounts.iter().any(|a| a.provider == provider && a.name == n);
    let name = if taken(&base) {
        (2..).map(|i| format!("{base} ({i})")).find(|n| !taken(n)).unwrap()
    } else {
        base
    };

    let text = auth.to_string();
    let mut account = if is_claude {
        import_from_claude_credentials_contents(&text, name)
    } else {
        import_from_auth_json_contents(&text, name)
    }
    .map_err(|e| format!("{e:#}"))?;

    if value.get(SHARE_FORMAT_KEY).and_then(|version| version.as_u64()) == Some(1) {
        if let Some(bindings) = value.get("bindings").and_then(|fields| fields.as_object()) {
            account.extra.extend(share_bindings(bindings));
        }
    }
    let stored = add_account(account).map_err(|e| e.to_string())?;
    finalize_added_account_state(&stored).map_err(|e| e.to_string())?;
    let store = load_accounts().map_err(|e| e.to_string())?;
    Ok(AccountInfo::from_stored(
        &stored,
        store.active_account_id.as_deref(),
        store.active_claude_account_id.as_deref(),
    ))
}

/// After handing an account to someone else: drop it here *and* the CLI session
/// file holding the same tokens, so this machine never refreshes them (a refresh
/// would rotate the shared token and sign the other person out). Nothing is
/// revoked server-side — the shared copy keeps working; you sign in afresh.
#[tauri::command]
pub async fn remove_account_and_session(account_id: String) -> Result<(), String> {
    use crate::auth::switcher::{get_claude_credentials_file, get_codex_auth_file};

    let store = load_accounts().map_err(|e| e.to_string())?;
    let account = store
        .accounts
        .iter()
        .find(|a| a.id == account_id)
        .ok_or_else(|| format!("Account not found: {account_id}"))?;
    let provider = account.provider.clone();
    let was_active = match provider {
        AccountProvider::Codex => store.active_account_id.as_deref() == Some(account_id.as_str()),
        AccountProvider::Claude => {
            store.active_claude_account_id.as_deref() == Some(account_id.as_str())
        }
    };

    if was_active {
        let path = match provider {
            AccountProvider::Codex => {
                // A running Codex holds the tokens in memory and would refresh them.
                let (pids, _) = snapshot_restart_target().map_err(|e| e.to_string())?;
                if !pids.is_empty() {
                    terminate_codex_processes(&pids).map_err(|e| e.to_string())?;
                }
                get_codex_auth_file()
            }
            AccountProvider::Claude => get_claude_credentials_file(),
        }
        .map_err(|e| e.to_string())?;
        if path.exists() {
            fs::remove_file(&path).map_err(|e| e.to_string())?;
        }
    }

    let _ = crate::backups::create("before-delete");
    remove_account(&account_id).map_err(|e| e.to_string())?;

    if was_active {
        // remove_account points "active" at another stored account, but no file
        // was written for it — leave the slot empty until the fresh sign-in.
        crate::auth::with_store(|store| {
            match provider {
                AccountProvider::Codex => store.active_account_id = None,
                AccountProvider::Claude => store.active_claude_account_id = None,
            }
            Ok(((), true))
        })
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Export minimal account config as a compact text string.
/// For ChatGPT accounts, only refresh token is exported.
#[tauri::command]
pub async fn export_accounts_slim_text() -> Result<String, String> {
    let store = load_accounts().map_err(|e| e.to_string())?;
    encode_slim_payload_from_store(&store).map_err(|e| e.to_string())
}

/// Import minimal account config from a compact text string, skipping existing accounts.
#[tauri::command]
pub async fn import_accounts_slim_text(payload: String) -> Result<ImportAccountsSummary, String> {
    let slim_payload = decode_slim_payload(&payload).map_err(|e| format!("{e:#}"))?;
    let total_in_payload = slim_payload.accounts.len();

    let current = load_accounts().map_err(|e| e.to_string())?;
    let existing_names: HashSet<String> = current.accounts.iter().map(|a| a.name.clone()).collect();

    let imported = build_store_from_slim_payload(slim_payload, &existing_names)
        .await
        .map_err(|e| {
            format!(
                "{e:#}\nHint: Slim import needs network access to refresh ChatGPT tokens. You can use Full encrypted file import when offline."
            )
        })?;
    validate_imported_store(&imported).map_err(|e| format!("{e:#}"))?;

    drop(current);
    let summary = import_into_store(imported)?;
    Ok(ImportAccountsSummary {
        total_in_payload,
        imported_count: summary.imported_count,
        skipped_count: total_in_payload.saturating_sub(summary.imported_count),
    })
}

/// Export full account config as an encrypted file.
#[tauri::command]
pub async fn export_accounts_full_encrypted_file(path: String, passphrase: Option<String>) -> Result<(), String> {
    let store = load_accounts().map_err(|e| e.to_string())?;
    let pass = passphrase.filter(|p| p.trim().chars().count() >= 8)
        .ok_or_else(|| "Пароль файла — минимум 8 символов".to_string())?;
    let encrypted = encode_full_encrypted_store(&store, &pass)
        .map_err(|e| e.to_string())?;
    write_encrypted_file(&path, &encrypted).map_err(|e| e.to_string())?;
    Ok(())
}

/// Export full account config as encrypted bytes for browser clients.
pub async fn export_accounts_full_encrypted_bytes() -> Result<Vec<u8>, String> {
    let store = load_accounts().map_err(|e| e.to_string())?;
    let store = codex_only_store(&store);
    encode_full_encrypted_store(&store, FULL_PRESET_PASSPHRASE).map_err(|e| e.to_string())
}

/// Import full account config from an encrypted file, skipping existing accounts.
#[tauri::command]
pub async fn import_accounts_full_encrypted_file(
    path: String,
    passphrase: Option<String>,
) -> Result<ImportAccountsSummary, String> {
    let encrypted = read_encrypted_file(&path).map_err(|e| e.to_string())?;
    // A user password first, then the built-in phrase older files were written with.
    let imported = passphrase
        .filter(|p| !p.is_empty())
        .and_then(|p| decode_full_encrypted_store(&encrypted, &p).ok())
        .map(Ok)
        .unwrap_or_else(|| decode_full_encrypted_store(&encrypted, FULL_PRESET_PASSPHRASE))
        .map_err(|_| "Не удалось открыть файл: неверный пароль или файл повреждён".to_string())?;
    validate_imported_store(&imported).map_err(|e| e.to_string())?;

    restore_full_store(imported)
}

/// Merge an imported store into the CURRENT one under the store lock, so a token
/// rotation that landed while the import was being prepared is not overwritten.
fn import_into_store(imported: AccountsStore) -> Result<ImportAccountsSummary, String> {
    let _ = crate::backups::create("before-import");
    crate::auth::with_store(|store| {
        let (merged, summary) = merge_accounts_store(std::mem::take(store), imported);
        *store = merged;
        Ok((summary, true))
    })
    .map_err(|e| e.to_string())
}

fn restore_full_store(imported: AccountsStore) -> Result<ImportAccountsSummary, String> {
    crate::auth::with_store(|store| {
        crate::backups::snapshot(store, "before-import", None)?;
        let total_in_payload = imported.accounts.len();
        let previous_count = store.accounts.len();
        let changed = crate::backups::merge(store, imported);
        let imported_count = store.accounts.len() - previous_count;
        Ok((ImportAccountsSummary {
            total_in_payload,
            imported_count,
            skipped_count: total_in_payload - imported_count,
        }, changed))
    })
    .map_err(|e| format!("{e:#}"))
}

/// Import full account config from encrypted bytes uploaded through the browser UI.
pub async fn import_accounts_full_encrypted_bytes(
    bytes: Vec<u8>,
) -> Result<ImportAccountsSummary, String> {
    let imported =
        decode_full_encrypted_store(&bytes, FULL_PRESET_PASSPHRASE).map_err(|e| e.to_string())?;
    validate_imported_store(&imported).map_err(|e| e.to_string())?;
    restore_full_store(imported)
}

/// Find all running Antigravity codex assistant processes
fn find_antigravity_processes() -> anyhow::Result<Vec<u32>> {
    let mut pids = Vec::new();

    #[cfg(unix)]
    {
        // Use ps with custom format to get the pid and full command line
        let output = std::process::Command::new("ps")
            .args(["-eo", "pid,command"])
            .output()?;

        let stdout = String::from_utf8_lossy(&output.stdout);
        for line in stdout.lines().skip(1) {
            let line = line.trim();
            if line.is_empty() {
                continue;
            }

            if let Some((pid_str, command)) = line.split_once(' ') {
                let pid_str = pid_str.trim();
                let command = command.trim();

                // Antigravity processes have a specific path format
                let is_antigravity = (command.contains(".antigravity/extensions/openai.chatgpt")
                    || command.contains(".vscode/extensions/openai.chatgpt"))
                    && (command.ends_with("codex app-server --analytics-default-enabled")
                        || command.contains("/codex app-server"));

                if is_antigravity {
                    if let Ok(pid) = pid_str.parse::<u32>() {
                        pids.push(pid);
                    }
                }
            }
        }
    }

    #[cfg(windows)]
    {
        // Use tasklist on Windows
        // For Windows we might need a more precise WMI query to get command line args,
        // but for now we look for codex.exe PIDs and verify they're not ours
        let output = std::process::Command::new("tasklist")
            .creation_flags(CREATE_NO_WINDOW)
            .args(["/FI", "IMAGENAME eq codex.exe", "/FO", "CSV", "/NH"])
            .output()?;

        let stdout = String::from_utf8_lossy(&output.stdout);
        for line in stdout.lines() {
            let parts: Vec<&str> = line.split(',').collect();
            if parts.len() > 1 {
                let name = parts[0].trim_matches('"').to_lowercase();
                if name == "codex.exe" {
                    let pid_str = parts[1].trim_matches('"');
                    if let Ok(pid) = pid_str.parse::<u32>() {
                        pids.push(pid);
                    }
                }
            }
        }
    }

    Ok(pids)
}

fn encode_slim_payload_from_store(store: &AccountsStore) -> anyhow::Result<String> {
    let codex_accounts = store
        .accounts
        .iter()
        .filter(|account| account.provider == AccountProvider::Codex)
        .collect::<Vec<_>>();

    let active_name = store.active_account_id.as_ref().and_then(|active_id| {
        codex_accounts
            .iter()
            .find(|account| account.id == *active_id)
            .map(|account| account.name.clone())
    });

    let slim_accounts = codex_accounts
        .iter()
        .map(|account| match &account.auth_data {
            AuthData::ApiKey { key } => SlimAccountPayload {
                name: account.name.clone(),
                auth_type: SLIM_AUTH_API_KEY,
                api_key: Some(key.clone()),
                refresh_token: None,
            },
            AuthData::ChatGPT { refresh_token, .. } => SlimAccountPayload {
                name: account.name.clone(),
                auth_type: SLIM_AUTH_CHATGPT,
                api_key: None,
                refresh_token: Some(refresh_token.clone()),
            },
            AuthData::ClaudeOAuth { .. } => unreachable!("Claude accounts are filtered out"),
        })
        .collect();

    let payload = SlimPayload {
        version: SLIM_FORMAT_VERSION,
        active_name,
        accounts: slim_accounts,
    };

    let json = serde_json::to_vec(&payload).context("Failed to serialize slim payload")?;
    let compressed = compress_bytes(&json).context("Failed to compress slim payload")?;

    Ok(format!(
        "{SLIM_EXPORT_PREFIX}{}",
        URL_SAFE_NO_PAD.encode(compressed)
    ))
}

pub(crate) fn finalize_added_account_state(added_account: &StoredAccount) -> anyhow::Result<()> {
    if added_account.provider != AccountProvider::Codex {
        return Ok(());
    }

    let matched_active_id = reconcile_active_account_with_current_auth()?;
    if matched_active_id.is_some() {
        return Ok(());
    }

    let store = load_accounts()?;
    if store.accounts.len() != 1 {
        return Ok(());
    }

    set_active_account(&added_account.id)?;
    switch_to_account(added_account)?;
    touch_account(&added_account.id)?;
    Ok(())
}

fn decode_slim_payload(payload: &str) -> anyhow::Result<SlimPayload> {
    let normalized: String = payload.chars().filter(|c| !c.is_whitespace()).collect();
    if normalized.is_empty() {
        anyhow::bail!("Import string is empty");
    }

    let encoded = normalized
        .strip_prefix(SLIM_EXPORT_PREFIX)
        .unwrap_or(&normalized);

    let compressed = URL_SAFE_NO_PAD
        .decode(encoded)
        .context("Invalid slim import string (base64 decode failed)")?;

    let decompressed = decompress_bytes_with_limit(&compressed, MAX_IMPORT_JSON_BYTES)
        .context("Invalid slim import string (decompression failed)")?;

    let parsed: SlimPayload = serde_json::from_slice(&decompressed)
        .context("Invalid slim import string (JSON parse failed)")?;

    validate_slim_payload(&parsed)?;
    Ok(parsed)
}

fn validate_slim_payload(payload: &SlimPayload) -> anyhow::Result<()> {
    if payload.version != SLIM_FORMAT_VERSION {
        anyhow::bail!("Unsupported slim payload version: {}", payload.version);
    }

    let mut names = HashSet::new();

    for account in &payload.accounts {
        if account.name.trim().is_empty() {
            anyhow::bail!("Slim import contains an account with empty name");
        }

        if !names.insert(account.name.clone()) {
            anyhow::bail!(
                "Slim import contains duplicate account name: {}",
                account.name
            );
        }

        match account.auth_type {
            SLIM_AUTH_API_KEY => {
                if account
                    .api_key
                    .as_ref()
                    .map_or(true, |key| key.trim().is_empty())
                {
                    anyhow::bail!("API key is missing for account {}", account.name);
                }
            }
            SLIM_AUTH_CHATGPT => {
                if account
                    .refresh_token
                    .as_ref()
                    .map_or(true, |token| token.trim().is_empty())
                {
                    anyhow::bail!("Refresh token is missing for account {}", account.name);
                }
            }
            _ => {
                anyhow::bail!(
                    "Unsupported auth type {} for account {}",
                    account.auth_type,
                    account.name
                );
            }
        }
    }

    if let Some(active_name) = &payload.active_name {
        if !names.contains(active_name) {
            anyhow::bail!("Slim import references missing active account: {active_name}");
        }
    }

    Ok(())
}

async fn build_store_from_slim_payload(
    payload: SlimPayload,
    existing_names: &HashSet<String>,
) -> anyhow::Result<AccountsStore> {
    let active_name = payload.active_name;
    let import_candidates: Vec<SlimAccountPayload> = payload
        .accounts
        .into_iter()
        .filter(|entry| !existing_names.contains(&entry.name))
        .collect();

    let accounts = restore_slim_accounts(import_candidates).await?;
    let mut active_account_id = None;

    if let Some(active) = active_name {
        active_account_id = accounts
            .iter()
            .find(|account| account.name == active)
            .map(|account| account.id.clone());
    }

    if active_account_id.is_none() {
        active_account_id = accounts.first().map(|a| a.id.clone());
    }

    Ok(AccountsStore {
        version: 1,
        accounts,
        active_account_id,
        active_claude_account_id: None,
        masked_account_ids: Vec::new(),
        gateway_accounts: Vec::new(),
        active_gateway_id: None,
        zcode_accounts: Vec::new(),
        active_zcode_account_id: None,
        ..Default::default()
    })
}

async fn restore_slim_accounts(
    entries: Vec<SlimAccountPayload>,
) -> anyhow::Result<Vec<StoredAccount>> {
    if entries.is_empty() {
        return Ok(Vec::new());
    }

    let mut restored = Vec::with_capacity(entries.len());
    let mut tasks = stream::iter(entries.into_iter().map(|entry| async move {
        let account_name = entry.name;
        let account = match entry.auth_type {
            SLIM_AUTH_API_KEY => StoredAccount::new_api_key(
                account_name.clone(),
                entry.api_key.context("API key payload is missing")?,
            ),
            SLIM_AUTH_CHATGPT => {
                let refresh_token = entry
                    .refresh_token
                    .context("Refresh token payload is missing")?;
                create_chatgpt_account_from_refresh_token(account_name.clone(), refresh_token)
                    .await
                    .with_context(|| {
                        format!(
                            "Failed to restore ChatGPT account `{account_name}` from refresh token"
                        )
                    })?
            }
            _ => anyhow::bail!("Unsupported auth type in slim payload"),
        };
        Ok::<StoredAccount, anyhow::Error>(account)
    }))
    .buffered(SLIM_IMPORT_CONCURRENCY);

    while let Some(account_result) = tasks.next().await {
        restored.push(account_result?);
    }

    Ok(restored)
}

fn encode_full_encrypted_store(store: &AccountsStore, passphrase: &str) -> anyhow::Result<Vec<u8>> {
    let json = serde_json::to_vec(store).context("Failed to serialize account store")?;
    let compressed = compress_bytes(&json).context("Failed to compress account store")?;

    let mut salt = [0u8; FULL_SALT_LEN];
    rand::rng().fill_bytes(&mut salt);

    let mut nonce = [0u8; FULL_NONCE_LEN];
    rand::rng().fill_bytes(&mut nonce);

    let key = derive_encryption_key(passphrase, &salt);
    let cipher = XChaCha20Poly1305::new((&key).into());
    let ciphertext = cipher
        .encrypt(XNonce::from_slice(&nonce), compressed.as_slice())
        .map_err(|_| anyhow::anyhow!("Failed to encrypt account store"))?;

    let mut out = Vec::with_capacity(4 + 1 + FULL_SALT_LEN + FULL_NONCE_LEN + ciphertext.len());
    out.extend_from_slice(FULL_FILE_MAGIC);
    out.push(FULL_FILE_VERSION);
    out.extend_from_slice(&salt);
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&ciphertext);

    Ok(out)
}

fn decode_full_encrypted_store(
    file_bytes: &[u8],
    passphrase: &str,
) -> anyhow::Result<AccountsStore> {
    if file_bytes.len() as u64 > MAX_IMPORT_FILE_BYTES {
        anyhow::bail!("Encrypted file is too large");
    }

    let header_len = 4 + 1 + FULL_SALT_LEN + FULL_NONCE_LEN;
    if file_bytes.len() <= header_len {
        anyhow::bail!("Encrypted file is invalid or truncated");
    }

    if &file_bytes[..4] != FULL_FILE_MAGIC {
        anyhow::bail!("Encrypted file header is invalid");
    }

    let version = file_bytes[4];
    if version != FULL_FILE_VERSION {
        anyhow::bail!("Unsupported encrypted file version: {version}");
    }

    let salt_start = 5;
    let nonce_start = salt_start + FULL_SALT_LEN;
    let ciphertext_start = nonce_start + FULL_NONCE_LEN;

    let salt = &file_bytes[salt_start..nonce_start];
    let nonce = &file_bytes[nonce_start..ciphertext_start];
    let ciphertext = &file_bytes[ciphertext_start..];

    let key = derive_encryption_key(passphrase, salt);
    let cipher = XChaCha20Poly1305::new((&key).into());
    let compressed = cipher
        .decrypt(XNonce::from_slice(nonce), ciphertext)
        .map_err(|_| {
            anyhow::anyhow!("Failed to decrypt file (wrong passphrase or corrupted file)")
        })?;

    let json = decompress_bytes_with_limit(&compressed, MAX_IMPORT_JSON_BYTES)
        .context("Failed to decompress decrypted payload")?;

    let store: AccountsStore =
        serde_json::from_slice(&json).context("Failed to parse decrypted account payload")?;

    Ok(store)
}

fn derive_encryption_key(passphrase: &str, salt: &[u8]) -> [u8; 32] {
    let mut key = [0u8; 32];
    pbkdf2_hmac::<Sha256>(passphrase.as_bytes(), salt, FULL_KDF_ITERATIONS, &mut key);
    key
}

fn compress_bytes(input: &[u8]) -> anyhow::Result<Vec<u8>> {
    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::best());
    encoder.write_all(input)?;
    encoder.finish().context("Failed to finalize compression")
}

fn decompress_bytes_with_limit(input: &[u8], max_bytes: u64) -> anyhow::Result<Vec<u8>> {
    let mut decoder = ZlibDecoder::new(input);
    let mut limited = decoder.by_ref().take(max_bytes + 1);
    let mut decompressed = Vec::new();
    limited.read_to_end(&mut decompressed)?;

    if decompressed.len() as u64 > max_bytes {
        anyhow::bail!("Import data is too large");
    }

    Ok(decompressed)
}

fn write_encrypted_file(path: &str, bytes: &[u8]) -> anyhow::Result<()> {
    use std::io::Write;

    let destination = std::path::Path::new(path);
    let folder = destination.parent().filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| std::path::Path::new("."));
    let mut file = tempfile::NamedTempFile::new_in(folder)?;
    file.write_all(bytes)?;
    file.as_file().sync_all()?;
    file.persist(destination).with_context(|| format!("Failed to write file: {path}"))?;
    Ok(())
}

fn read_encrypted_file(path: &str) -> anyhow::Result<Vec<u8>> {
    let metadata =
        fs::metadata(path).with_context(|| format!("Failed to read file metadata: {path}"))?;
    if metadata.len() > MAX_IMPORT_FILE_BYTES {
        anyhow::bail!("Encrypted file is too large");
    }

    fs::read(path).with_context(|| format!("Failed to read file: {path}"))
}

fn validate_imported_store(store: &AccountsStore) -> anyhow::Result<()> {
    let mut ids = HashSet::new();
    let mut names = HashSet::new();

    for account in &store.accounts {
        if account.id.trim().is_empty() {
            anyhow::bail!("Import contains an account with empty id");
        }
        if account.name.trim().is_empty() {
            anyhow::bail!("Import contains an account with empty name");
        }
        if !ids.insert(account.id.clone()) {
            anyhow::bail!("Import contains duplicate account id: {}", account.id);
        }
        if !names.insert((account.provider == AccountProvider::Claude, account.name.clone())) {
            anyhow::bail!("Import contains duplicate account name: {}", account.name);
        }
    }

    if let Some(active_id) = &store.active_account_id {
        if !ids.contains(active_id) {
            anyhow::bail!("Import references a missing active account: {active_id}");
        }
    }

    if let Some(active_id) = &store.active_claude_account_id {
        if !ids.contains(active_id) {
            anyhow::bail!("Import references a missing active Claude account: {active_id}");
        }
    }

    Ok(())
}

fn codex_only_store(store: &AccountsStore) -> AccountsStore {
    let accounts = store
        .accounts
        .iter()
        .filter(|account| account.provider == AccountProvider::Codex)
        .cloned()
        .collect::<Vec<_>>();
    let active_account_id = store
        .active_account_id
        .as_ref()
        .filter(|id| accounts.iter().any(|account| &account.id == *id))
        .cloned();

    AccountsStore {
        version: store.version,
        accounts,
        active_account_id,
        active_claude_account_id: None,
        masked_account_ids: store.masked_account_ids.clone(),
        gateway_accounts: store.gateway_accounts.clone(),
        active_gateway_id: store.active_gateway_id.clone(),
        zcode_accounts: store.zcode_accounts.clone(),
        active_zcode_account_id: store.active_zcode_account_id.clone(),
        ..Default::default()
    }
}

fn merge_accounts_store(
    mut current: AccountsStore,
    imported: AccountsStore,
) -> (AccountsStore, ImportAccountsSummary) {
    let imported_version = imported.version;
    let imported_active_id = imported.active_account_id;
    let imported_active_claude_id = imported.active_claude_account_id;
    let total_in_payload = imported.accounts.len();
    let mut imported_count = 0usize;
    let mut existing_ids: HashSet<String> = current.accounts.iter().map(|a| a.id.clone()).collect();
    let mut existing_names: HashSet<String> =
        current.accounts.iter().map(|a| a.name.clone()).collect();

    for account in imported.accounts {
        if existing_ids.contains(&account.id) || existing_names.contains(&account.name) {
            continue;
        }
        existing_ids.insert(account.id.clone());
        existing_names.insert(account.name.clone());
        current.accounts.push(account);
        imported_count += 1;
    }

    current.version = current.version.max(imported_version).max(1);

    let current_active_is_valid = current
        .active_account_id
        .as_ref()
        .is_some_and(|id| current.accounts.iter().any(|a| &a.id == id));

    if !current_active_is_valid {
        if let Some(imported_active) = imported_active_id {
            if current.accounts.iter().any(|a| a.id == imported_active) {
                current.active_account_id = Some(imported_active);
            } else {
                current.active_account_id = current.accounts.first().map(|a| a.id.clone());
            }
        } else {
            current.active_account_id = current.accounts.first().map(|a| a.id.clone());
        }
    }

    let current_claude_active_is_valid =
        current.active_claude_account_id.as_ref().is_some_and(|id| {
            current
                .accounts
                .iter()
                .any(|a| &a.id == id && a.provider == AccountProvider::Claude)
        });

    if !current_claude_active_is_valid {
        if let Some(imported_active) = imported_active_claude_id {
            if current
                .accounts
                .iter()
                .any(|a| a.id == imported_active && a.provider == AccountProvider::Claude)
            {
                current.active_claude_account_id = Some(imported_active);
            } else {
                current.active_claude_account_id = current
                    .accounts
                    .iter()
                    .find(|a| a.provider == AccountProvider::Claude)
                    .map(|a| a.id.clone());
            }
        } else {
            current.active_claude_account_id = current
                .accounts
                .iter()
                .find(|a| a.provider == AccountProvider::Claude)
                .map(|a| a.id.clone());
        }
    }

    (
        current,
        ImportAccountsSummary {
            total_in_payload,
            imported_count,
            skipped_count: total_in_payload.saturating_sub(imported_count),
        },
    )
}

/// Get the list of masked account IDs
#[tauri::command]
pub async fn get_masked_account_ids() -> Result<Vec<String>, String> {
    crate::auth::storage::get_masked_account_ids().map_err(|e| e.to_string())
}

/// Set the list of masked account IDs
#[tauri::command]
pub async fn set_masked_account_ids(ids: Vec<String>) -> Result<(), String> {
    crate::auth::storage::set_masked_account_ids(ids).map_err(|e| e.to_string())
}


#[cfg(test)]
mod backup_transfer_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn portable_backup_round_trips_saved_credentials() -> anyhow::Result<()> {
        let original: AccountsStore = serde_json::from_value(json!({
            "accounts": [{
                "id": "fixture", "name": "Fixture", "auth_mode": "api_key",
                "auth_data": { "type": "api_key", "key": "fixture-key" },
                "created_at": "2026-11-12T00:00:00Z",
                "mail_login": { "address": "a@example.com", "password": "mail-fixture" },
                "login_password": "login-fixture", "totp_secret": "GEZDGNBV",
                "local_setting": "keep-only-in-backup"
            }]
        }))?;
        let file = encode_full_encrypted_store(&original, "fixture-passphrase")?;
        assert!(decode_full_encrypted_store(&file, "wrong-passphrase").is_err());
        let restored = decode_full_encrypted_store(&file, "fixture-passphrase")?;
        validate_imported_store(&restored)?;
        assert_eq!(restored.accounts[0].extra, original.accounts[0].extra);
        let shared = share_bindings(&restored.accounts[0].extra);
        assert_eq!(shared.len(), 3);
        assert_eq!(shared["mail_login"]["password"], "mail-fixture");
        assert_eq!(shared["login_password"], "login-fixture");
        assert!(!shared.contains_key("local_setting"));
        Ok(())
    }
}
