//! Account storage module - manages reading and writing accounts.json

use std::fs::{self, File, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use anyhow::{Context, Result};
use chrono::{DateTime, Utc};

use crate::types::{
    AccountProvider, AccountsStore, AuthData, StoredAccount, UsageInfo, ACCOUNTS_STORE_VERSION,
};

/// Get the path to the codex-switcher config directory
pub fn get_config_dir() -> Result<PathBuf> {
    // Accounts live in one folder the person picks. Order: CODEX_SWITCHER_HOME,
    // then the folder written to %APPDATA%\com.lampese.codex-switcher\data-dir.txt,
    // then the default ~/.codex-switcher.
    if let Ok(dir) = std::env::var("CODEX_SWITCHER_HOME") {
        if !dir.trim().is_empty() {
            return Ok(PathBuf::from(dir.trim()));
        }
    }
    if let Some(config) = dirs::config_dir() {
        let pointer = config.join("com.lampese.codex-switcher").join("data-dir.txt");
        if let Ok(text) = fs::read_to_string(pointer) {
            if !text.trim().is_empty() {
                return Ok(PathBuf::from(text.trim()));
            }
        }
    }
    let home = dirs::home_dir().context("Could not find home directory")?;
    Ok(home.join(".codex-switcher"))
}

/// Get the path to accounts.json
pub fn get_accounts_file() -> Result<PathBuf> {
    Ok(get_config_dir()?.join("accounts.json"))
}

/// Load the accounts store from disk
pub fn load_accounts() -> Result<AccountsStore> {
    let path = get_accounts_file()?;
    if let Some(store) = read_accounts(&path, false)? {
        return Ok(store);
    }
    let _lock = lock_account_file(&path)?;
    read_accounts(&path, true)?.context("Account store recovery did not return data")
}

/// Healthy reads use the atomic target directly. A fallback can write to disk only
/// after acquiring the same per-directory lock as mutating transactions.
fn read_accounts(path: &Path, recover: bool) -> Result<Option<AccountsStore>> {
    let content = match fs::read_to_string(path) {
        Ok(content) => content,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let backup_path = path.with_extension("json.bak");
            let backup = match fs::read_to_string(&backup_path) {
                Ok(backup) => backup,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Some(AccountsStore::default())),
                Err(error) => return Err(error).with_context(|| format!("Failed to read {}", backup_path.display())),
            };
            if !recover {
                return Ok(None);
            }
            let mut store = super::credential_storage::decode(backup.as_bytes())
                .with_context(|| format!("Failed to restore accounts from {}", backup_path.display()))?;
            migrate_store(&mut store);
            let protected = super::credential_storage::encode(&store)?;
            replace_private_file(path, &protected)?;
            return Ok(Some(store));
        }
        Err(error) => return Err(error).with_context(|| format!("Failed to read accounts file: {}", path.display())),
    };

    let mut store: AccountsStore = match super::credential_storage::decode(content.as_bytes()) {
        Ok(store) => store,
        Err(parse_error) => {
            if let Some(repaired) = repair_known_trailing_json_corruption(&content) {
                if !recover {
                    return Ok(None);
                }
                let backup_path = path.with_file_name(format!(
                    "accounts.json.broken-{}",
                    Utc::now().format("%Y%m%d-%H%M%S")
                ));
                let store = super::credential_storage::decode(repaired.as_bytes()).with_context(|| {
                    format!("Failed to parse repaired accounts file: {}", path.display())
                })?;
                let protected = super::credential_storage::encode(&store)?;
                replace_private_file(&backup_path, &protected).with_context(|| {
                    format!("Failed to back up repaired accounts file: {}", backup_path.display())
                })?;
                replace_private_file(path, &protected).with_context(|| {
                    format!("Failed to write repaired accounts file: {}", path.display())
                })?;
                store
            } else {
                return Err(parse_error)
                    .with_context(|| format!("Failed to parse accounts file: {}", path.display()));
            }
        }
    };

    migrate_store(&mut store);

    Ok(Some(store))
}

pub(crate) fn migrate_local_sign_in_fields() -> Result<()> {
    with_store(|_| {
        let path = get_accounts_file()?;
        super::credential_storage::migrate_file(&path)?;
        super::credential_storage::migrate_file(&path.with_extension("json.bak"))?;
        Ok(((), false))
    })
}

/// Save the accounts store to disk
fn save_accounts(path: &Path, store: &AccountsStore) -> Result<()> {
    let mut normalized = store.clone();
    migrate_store(&mut normalized);

    // Ensure the config directory exists
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .with_context(|| format!("Failed to create config directory: {}", parent.display()))?;
    }

    let content =
        super::credential_storage::encode(&normalized).context("Failed to serialize accounts store")?;

    // Keep one recoverable generation, without copying a legacy plaintext store verbatim.
    if path.exists() {
        let previous = fs::read(path)?;
        let protected = super::credential_storage::is_protected(&previous);
        let backup_path = path.with_extension("json.bak");
        if protected {
            replace_private_file(&backup_path, &previous)?;
        } else if let Ok(previous) = super::credential_storage::decode(&previous) {
            replace_private_file(&backup_path, &super::credential_storage::encode(&previous)?)?;
        }
    }
    replace_private_file(path, &content)?;
    sweep_stale_temp_files(path, ".accounts.json.tmp-");

    Ok(())
}

/// Best-effort removal of leftover `<prefix>*` temp siblings of `final_path`
/// (excluding the just-written file). Never errors — cleanup is opportunistic.
pub(crate) fn sweep_stale_temp_files(final_path: &std::path::Path, prefix: &str) {
    let Some(dir) = final_path.parent() else {
        return;
    };
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        // Only orphans: a fresh temp file may belong to a writer that is still running.
        let old = entry
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.elapsed().ok())
            .is_none_or(|age| age > std::time::Duration::from_secs(120));
        if name.starts_with(prefix) && old {
            let _ = fs::remove_file(entry.path());
        }
    }
}

/// Serializes every `load → mutate → save` cycle against accounts.json.
///
/// accounts.json holds ALL accounts in one file, and `save_accounts` rewrites
/// the whole file. Usage polling fans out (3 concurrent from the UI, up to 10 on
/// the backend), and each call independently reads the store, mutates one
/// account, and writes everything back. Without serialization a stale concurrent
/// writer clobbers another account's freshly-rotated OAuth refresh token (the
/// rotation is one-shot — the old token is already dead server-side), so that
/// account is left holding an invalid token and silently "falls off" on its next
/// refresh. This lock makes the read-modify-write atomic process-wide.
static STORE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn store_lock() -> &'static Mutex<()> {
    STORE_LOCK.get_or_init(|| Mutex::new(()))
}

fn lock_account_file(path: &Path) -> Result<File> {
    let directory = path.parent().context("Missing account store directory")?;
    fs::create_dir_all(directory)?;
    let lock = OpenOptions::new().create(true).truncate(false).read(true).write(true)
        .open(directory.join(".accounts.lock"))?;
    lock.lock().context("Could not lock the account store")?;
    Ok(lock)
}

/// Atomically read, mutate, and (only when `changed` is true) persist the store.
/// The closure receives the loaded store and returns `(value, changed)`. The
/// whole load→mutate→save sequence runs under a local and an OS file lock,
/// including when the desktop and local web server share the directory.
pub(crate) fn with_store<T>(
    f: impl FnOnce(&mut AccountsStore) -> Result<(T, bool)>,
) -> Result<T> {
    // Recover a poisoned lock: the protected data lives on disk, not in the
    // guard, so a panic in another holder doesn't corrupt our in-memory view.
    let _guard = store_lock().lock().unwrap_or_else(|poison| poison.into_inner());
    let path = get_accounts_file()?;
    let _file = lock_account_file(&path)?;
    let mut store = read_accounts(&path, true)?.context("Account store recovery did not return data")?;
    let bindings = crate::backups::bindings(&store);
    let (value, changed) = f(&mut store)?;
    if changed {
        if bindings != crate::backups::bindings(&store) {
            crate::backups::checkpoint(&store, "automatic")
                .context("Не удалось создать резервную копию привязок")?;
        }
        save_accounts(&path, &store)?;
    }
    Ok(value)
}

fn repair_known_trailing_json_corruption(content: &str) -> Option<String> {
    let trimmed = content.trim_end();
    if !trimmed.ends_with("}]\n}") && !trimmed.ends_with("}]\r\n}") {
        return None;
    }

    let mut repaired = trimmed.to_string();
    let marker = "}]\n}";
    if let Some(index) = repaired.rfind(marker) {
        repaired.replace_range(index.., "}");
        return Some(repaired);
    }

    let marker = "}]\r\n}";
    if let Some(index) = repaired.rfind(marker) {
        repaired.replace_range(index.., "}");
        return Some(repaired);
    }

    None
}

fn migrate_store(store: &mut AccountsStore) {
    if store.version < ACCOUNTS_STORE_VERSION {
        store.version = ACCOUNTS_STORE_VERSION;
    }
}

/// Replace a file without a gap between the old and new contents.
pub(crate) fn replace_private_file(path: &std::path::Path, bytes: &[u8]) -> Result<()> {
    use std::io::Write;
    let mut temporary = tempfile::NamedTempFile::new_in(path.parent().context("Missing parent directory")?)?;
    temporary.write_all(bytes)?;
    temporary.as_file().sync_all()?;
    temporary.persist(path).with_context(|| format!("Failed to replace {}", path.display()))?;
    Ok(())
}

/// Add a new account to the store
pub fn add_account(account: StoredAccount) -> Result<StoredAccount> {
    add_account_checked(account, false)
}

pub(crate) fn add_account_checked(account: StoredAccount, check_claude_tokens: bool) -> Result<StoredAccount> {
    with_store(|store| {
        if check_claude_tokens {
            if let AuthData::ClaudeOAuth { refresh_token, access_token, .. } = &account.auth_data {
                if let Some(existing) = store.accounts.iter().find(|other| {
                    matches!(&other.auth_data, AuthData::ClaudeOAuth { refresh_token: refresh, access_token: access, .. }
                        if refresh == refresh_token || access == access_token)
                }) {
                    anyhow::bail!("This Claude account is already added as '{}'", existing.name);
                }
            }
        }
        // Check for duplicate names within the same provider
        if store
            .accounts
            .iter()
            .any(|a| a.provider == account.provider && a.name == account.name)
        {
            anyhow::bail!("An account with name '{}' already exists", account.name);
        }

        let account_clone = account.clone();
        store.accounts.push(account);

        match account_clone.provider {
            AccountProvider::Codex => {
                if store.active_account_id.is_none() {
                    store.active_account_id = Some(account_clone.id.clone());
                }
            }
            AccountProvider::Claude => {
                if store.active_claude_account_id.is_none() {
                    store.active_claude_account_id = Some(account_clone.id.clone());
                }
            }
        }

        Ok((account_clone, true))
    })
}

/// Remove an account by ID
pub fn remove_account(account_id: &str) -> Result<()> {
    remove_with_session(account_id, |_| Ok(()))
}

pub(crate) fn remove_with_session(
    account_id: &str,
    clear: impl FnOnce(&AccountsStore) -> Result<()>,
) -> Result<()> {
    with_store(|store| {
        anyhow::ensure!(store.accounts.iter().any(|a| a.id == account_id), "Account not found");
        crate::backups::before_delete(store, "accounts", account_id)?;
        clear(store)?;
        let initial_len = store.accounts.len();
        store.accounts.retain(|a| a.id != account_id);

        if store.accounts.len() == initial_len {
            anyhow::bail!("Account not found: {account_id}");
        }

        // The live auth file still holds the deleted account, so promoting some
        // other account to "active" would be a lie — and the next reconcile would
        // then copy the deleted account's tokens over that other account.
        if store.active_account_id.as_deref() == Some(account_id) {
            store.active_account_id = None;
        }

        if store.active_claude_account_id.as_deref() == Some(account_id) {
            store.active_claude_account_id = None;
        }

        Ok(((), true))
    })
}

/// Update the active account ID
pub fn set_active_account(account_id: &str) -> Result<()> {
    with_store(|store| {
        if !store
            .accounts
            .iter()
            .any(|a| a.id == account_id && a.provider == AccountProvider::Codex)
        {
            anyhow::bail!("Account not found: {account_id}");
        }

        store.active_account_id = Some(account_id.to_string());
        Ok(((), true))
    })
}

pub fn set_active_claude_account(account_id: &str) -> Result<()> {
    with_store(|store| {
        if !store
            .accounts
            .iter()
            .any(|a| a.id == account_id && a.provider == AccountProvider::Claude)
        {
            anyhow::bail!("Claude account not found: {account_id}");
        }

        store.active_claude_account_id = Some(account_id.to_string());
        Ok(((), true))
    })
}

/// Get an account by ID
pub fn get_account(account_id: &str) -> Result<Option<StoredAccount>> {
    let store = load_accounts()?;
    Ok(store.accounts.into_iter().find(|a| a.id == account_id))
}

/// Get the currently active account
pub fn get_active_account() -> Result<Option<StoredAccount>> {
    let store = load_accounts()?;
    let active_id = match &store.active_account_id {
        Some(id) => id,
        None => return Ok(None),
    };
    Ok(store.accounts.into_iter().find(|a| a.id == *active_id))
}

/// Update an account's last_used_at timestamp
pub fn touch_account(account_id: &str) -> Result<()> {
    with_store(|store| {
        let changed = if let Some(account) =
            store.accounts.iter_mut().find(|a| a.id == account_id)
        {
            account.last_used_at = Some(chrono::Utc::now());
            true
        } else {
            false
        };
        Ok(((), changed))
    })
}

/// Update an account's metadata (name, email, plan_type, subscription expiry)
pub fn update_account_metadata(
    account_id: &str,
    name: Option<String>,
    email: Option<String>,
    plan_type: Option<String>,
    subscription_expires_at: Option<Option<DateTime<Utc>>>,
) -> Result<StoredAccount> {
    with_store(|store| {
        // Check for duplicate names within the same provider (if renaming)
        if let Some(ref new_name) = name {
            let provider = store
                .accounts
                .iter()
                .find(|a| a.id == account_id)
                .map(|a| a.provider);
            if let Some(provider) = provider {
                if store
                    .accounts
                    .iter()
                    .any(|a| a.id != account_id && a.provider == provider && a.name == *new_name)
                {
                    anyhow::bail!("An account with name '{new_name}' already exists");
                }
            }
        }

        // Now find and update the account
        let account = store
            .accounts
            .iter_mut()
            .find(|a| a.id == account_id)
            .context("Account not found")?;

        if let Some(new_name) = name {
            account.name = new_name;
        }

        if email.is_some() {
            account.email = email;
        }

        if plan_type.is_some() {
            account.plan_type = plan_type;
        }

        if let Some(subscription_expires_at) = subscription_expires_at {
            account.subscription_expires_at = subscription_expires_at;
        }

        let updated = account.clone();
        Ok((updated, true))
    })
}

/// Update ChatGPT OAuth tokens for an account and return the updated account.
pub fn update_account_chatgpt_tokens(
    account_id: &str,
    id_token: String,
    access_token: String,
    refresh_token: String,
    chatgpt_account_id: Option<String>,
    email: Option<String>,
    plan_type: Option<String>,
    subscription_expires_at: Option<DateTime<Utc>>,
) -> Result<StoredAccount> {
    with_store(|store| {
        let account = store
            .accounts
            .iter_mut()
            .find(|a| a.id == account_id)
            .context("Account not found")?;

        match &mut account.auth_data {
            AuthData::ChatGPT {
                id_token: stored_id_token,
                access_token: stored_access_token,
                refresh_token: stored_refresh_token,
                account_id: stored_account_id,
            } => {
                *stored_id_token = id_token;
                *stored_access_token = access_token;
                *stored_refresh_token = refresh_token;
                if let Some(new_account_id) = chatgpt_account_id {
                    *stored_account_id = Some(new_account_id);
                }
            }
            AuthData::ApiKey { .. } | AuthData::ClaudeOAuth { .. } => {
                anyhow::bail!("Cannot update ChatGPT OAuth tokens for this account type");
            }
        }

        // A fresh login proves the account is alive again.
        account.extra.remove("deactivated_at");
        account.extra.remove(StoredAccount::USAGE_FAILURE_KEY);
        account.extra.remove(StoredAccount::SIGN_IN_ISSUE_KEY);

        if let Some(new_email) = email {
            account.email = Some(new_email);
        }

        if let Some(new_plan_type) = plan_type {
            account.plan_type = Some(new_plan_type);
        }

        if let Some(subscription_expires_at) = subscription_expires_at {
            account.subscription_expires_at = Some(subscription_expires_at);
        }

        let updated = account.clone();
        Ok((updated, true))
    })
}

/// Update Claude OAuth tokens for an account and return the updated account.
pub fn update_account_claude_tokens(
    account_id: &str,
    access_token: String,
    refresh_token: String,
    expires_at: i64,
) -> Result<StoredAccount> {
    with_store(|store| {
        let account = store
            .accounts
            .iter_mut()
            .find(|a| a.id == account_id)
            .context("Account not found")?;

        match &mut account.auth_data {
            AuthData::ClaudeOAuth {
                access_token: stored_access,
                refresh_token: stored_refresh,
                expires_at: stored_expires,
                ..
            } => {
                *stored_access = access_token;
                *stored_refresh = refresh_token;
                *stored_expires = expires_at;
            }
            AuthData::ApiKey { .. } | AuthData::ChatGPT { .. } => {
                anyhow::bail!("Cannot update Claude OAuth tokens for this account type");
            }
        }

        let updated = account.clone();
        Ok((updated, true))
    })
}

/// Persist confirmed sign-in failures separately from the last successful quota fetch.
pub fn update_account_usage_cache(observed: &StoredAccount, usage: &UsageInfo) -> Result<()> {
    with_store(|store| Ok(((), persist_usage_snapshot(store, observed, usage))))
}

pub(crate) fn update_usage_batch(observed: &[StoredAccount], usage: &[UsageInfo]) -> Result<()> {
    let accounts: std::collections::HashMap<_, _> = observed.iter().map(|account| (&account.id, account)).collect();
    with_store(|store| {
        let mut changed = false;
        for result in usage {
            if let Some(account) = accounts.get(&result.account_id) {
                changed |= persist_usage_snapshot(store, account, result);
            }
        }
        Ok(((), changed))
    })
}

fn persist_usage_snapshot(store: &mut AccountsStore, observed: &StoredAccount, usage: &UsageInfo) -> bool {
    let issue = match usage.error_kind.as_deref() {
        Some(kind @ ("auth_revoked" | "auth_expired" | "unreachable" | "forbidden")) => Some(kind),
        _ if matches!(observed.auth_data, AuthData::ChatGPT { .. }) && usage.from_cache == Some(true) && usage.error.is_none() => Some("stale"),
        _ => None,
    };
    let fresh = usage.error.is_none() && usage.from_cache != Some(true) && usage.rate_limited != Some(true);
    if issue.is_none() && !fresh && (usage.error.is_none() || usage.rate_limited == Some(true) || usage.from_cache == Some(true)) {
        return false;
    }
    let Some(account) = store.accounts.iter_mut().find(|a| a.id == observed.id) else {
        return false;
    };
    // A reply about the previous session must not overwrite the new session's status.
    account.auth_data == observed.auth_data
        && account.cached_usage_updated_at == observed.cached_usage_updated_at
        && account.extra.get(StoredAccount::SIGN_IN_ISSUE_KEY) == observed.extra.get(StoredAccount::SIGN_IN_ISSUE_KEY)
        && apply_usage_snapshot(account, usage, issue, fresh)
}

fn apply_usage_snapshot(account: &mut StoredAccount, usage: &UsageInfo, issue: Option<&str>, fresh: bool) -> bool {
    let key = StoredAccount::SIGN_IN_ISSUE_KEY;
    if let Some(issue) = issue {
        let previous = account.extra.get(key).and_then(|value| value.as_str());
        // Token expiration is weaker evidence than an already confirmed refusal.
        if previous == Some(issue) || (issue == "stale" && previous.is_some()) {
            return false;
        }
        account.extra.insert(key.to_owned(), serde_json::Value::String(issue.to_owned()));
        return true;
    }
    if !fresh {
        // Preserve the last good figures privately, but never advertise them as current.
        if usage.error.is_some() && !account.extra.contains_key(key) {
            return account.extra.insert(StoredAccount::USAGE_FAILURE_KEY.into(), true.into()).is_none();
        }
        return false;
    }
    account.extra.remove(StoredAccount::USAGE_FAILURE_KEY);
    account.extra.remove(key);
    if let Some(plan) = usage.plan_type.as_ref().filter(|plan| !plan.is_empty()) {
        account.plan_type = Some(plan.clone());
    }
    account.cached_usage = Some(usage.clone());
    account.cached_usage_updated_at = Some(Utc::now());
    true
}

/// Sync a Claude account's stored tokens from the current .credentials.json file.
/// Called right before switching away from an account — saves whatever Claude wrote
/// to the file (including a rotated refresh_token) so the next switch back works.
pub fn sync_claude_tokens_from_file(account_id: &str) -> Result<()> {
    let Ok(Some(file_creds)) = crate::auth::switcher::read_claude_session() else {
        return Ok(());
    };

    // Sync ALL token fields and metadata — Claude rotates refresh_token on every
    // access-token refresh. We know the file belongs to this account because it
    // is currently the active one (caller guarantees this).
    with_store(|store| {
        let changed = store
            .accounts
            .iter_mut()
            .find(|a| a.id == account_id)
            .map(|account| account.sync_claude_credentials(&file_creds))
            .unwrap_or(false);
        Ok(((), changed))
    })
}

/// Sync a Codex (ChatGPT) account's stored tokens from the current ~/.codex/auth.json.
/// Called right before switching away from an account so the stored copy stays fresh.
pub fn sync_codex_tokens_from_file(account_id: &str) -> Result<()> {
    use crate::auth::switcher::read_current_auth;

    let auth = match read_current_auth()? {
        Some(a) => a,
        None => return Ok(()),
    };
    let tokens = match auth.tokens {
        Some(t) => t,
        None => return Ok(()), // API-key account — nothing to sync
    };

    with_store(|store| {
        let mut changed = false;
        if let Some(account) = store.accounts.iter_mut().find(|a| a.id == account_id) {
            if let AuthData::ChatGPT {
                id_token,
                access_token,
                refresh_token,
                account_id: stored_account_id,
            } = &mut account.auth_data
            {
                // Verify this is the same user before overwriting (match by refresh_token or account_id).
                let same_by_refresh = *refresh_token == tokens.refresh_token;
                // account_id is the workspace: two members of one Team share it,
                // so the person (e-mail in the id_token) must match as well.
                let stored_email = crate::types::parse_chatgpt_id_token_claims(id_token).email;
                let file_email = crate::types::parse_chatgpt_id_token_claims(&tokens.id_token).email;
                let same_person = match (&stored_email, &file_email) {
                    (Some(a), Some(b)) => a.eq_ignore_ascii_case(b),
                    _ => true,
                };
                let same_by_id = stored_account_id.is_some()
                    && tokens.account_id.is_some()
                    && *stored_account_id == tokens.account_id
                    && same_person;
                // Never step back: a file read before our own rotation must not
                // overwrite the newer pair we already stored.
                let stored_exp = crate::types::parse_jwt_expiry(access_token);
                let file_exp = crate::types::parse_jwt_expiry(&tokens.access_token);
                let not_older = match (stored_exp, file_exp) {
                    (Some(s), Some(f)) => f >= s,
                    _ => true,
                };

                if (same_by_refresh || same_by_id) && not_older {
                    changed = *id_token != tokens.id_token
                        || *access_token != tokens.access_token
                        || *refresh_token != tokens.refresh_token;

                    if changed {
                        if *access_token != tokens.access_token {
                            account.extra.remove(StoredAccount::USAGE_FAILURE_KEY);
                            account.extra.remove(StoredAccount::SIGN_IN_ISSUE_KEY);
                        }
                        *id_token = tokens.id_token;
                        *access_token = tokens.access_token;
                        *refresh_token = tokens.refresh_token;
                        if stored_account_id.is_none() {
                            *stored_account_id = tokens.account_id;
                        }
                    }
                }
            }
        }
        Ok(((), changed))
    })
}

/// Get the list of masked account IDs
pub fn get_masked_account_ids() -> Result<Vec<String>> {
    let store = load_accounts()?;
    Ok(store.masked_account_ids.clone())
}

/// Set the list of masked account IDs
pub fn set_masked_account_ids(ids: Vec<String>) -> Result<()> {
    with_store(|store| {
        store.masked_account_ids = ids;
        Ok(((), true))
    })
}

#[cfg(test)]
mod tests {
    use super::{apply_usage_snapshot, lock_account_file, sweep_stale_temp_files, StoredAccount, UsageInfo};
    use std::fs;

    // Independent handles model the desktop and web server opening the same store.
    #[test]
    fn store_file_lock_excludes_independent_writers() -> anyhow::Result<()> {
        let directory = tempfile::tempdir()?;
        let path = directory.path().join("accounts.json");
        let owner = lock_account_file(&path)?;
        let second = fs::OpenOptions::new().read(true).write(true)
            .open(directory.path().join(".accounts.lock"))?;
        assert!(matches!(second.try_lock(), Err(std::fs::TryLockError::WouldBlock)));
        drop(owner);
        second.try_lock()?;
        Ok(())
    }

    // Verifies that recovery reads the backup without exposing its credentials in plaintext.
    #[cfg(windows)]
    #[test]
    fn recover_missing_store_atomically_from_legacy_backup() -> anyhow::Result<()> {
        let directory = tempfile::tempdir()?;
        let path = directory.path().join("accounts.json");
        let store = super::AccountsStore {
            accounts: vec![StoredAccount::new_api_key("Example".into(), "fixture-credential".into())],
            ..Default::default()
        };
        fs::write(path.with_extension("json.bak"), serde_json::to_vec(&store)?)?;
        assert!(super::read_accounts(&path, false)?.is_none());
        assert!(!path.exists());
        let _lock = lock_account_file(&path)?;
        let recovered = super::read_accounts(&path, true)?.unwrap();
        assert_eq!(recovered.accounts[0].id, store.accounts[0].id);
        let bytes = fs::read(&path)?;
        assert!(super::super::credential_storage::is_protected(&bytes));
        assert!(!String::from_utf8_lossy(&bytes).contains("fixture-credential"));
        Ok(())
    }

    #[test]
    fn sign_in_status_survives_reload_without_replacing_last_good_usage() {
        let mut account = StoredAccount::new_api_key("Test".to_owned(), "fixture".to_owned());
        let mut quota = UsageInfo::empty(account.id.clone());
        quota.primary_used_percent = Some(25.0);
        assert!(apply_usage_snapshot(&mut account, &quota, None, true));
        let unavailable = UsageInfo::error(account.id.clone(), "offline".into());
        assert!(apply_usage_snapshot(&mut account, &unavailable, None, false));
        let raw = serde_json::to_string(&account).unwrap();
        account = serde_json::from_str(&raw).unwrap();
        assert!(account.extra.contains_key(StoredAccount::USAGE_FAILURE_KEY));
        assert_eq!(account.cached_usage.as_ref(), Some(&quota));
        assert!(apply_usage_snapshot(&mut account, &quota, None, true));
        assert!(!account.extra.contains_key(StoredAccount::USAGE_FAILURE_KEY));
        let checked_at = account.cached_usage_updated_at;

        assert!(apply_usage_snapshot(&mut account, &quota, Some("auth_revoked"), false));
        assert!(!apply_usage_snapshot(&mut account, &quota, Some("stale"), false));
        assert!(!apply_usage_snapshot(&mut account, &quota, None, false));
        let json = serde_json::to_string(&account).unwrap();
        let mut reopened: StoredAccount = serde_json::from_str(&json).unwrap();
        assert_eq!(reopened.extra[StoredAccount::SIGN_IN_ISSUE_KEY], "auth_revoked");
        assert_eq!(reopened.cached_usage.as_ref(), Some(&quota));
        assert_eq!(reopened.cached_usage_updated_at, checked_at);

        assert!(apply_usage_snapshot(&mut reopened, &quota, None, true));
        assert!(!reopened.extra.contains_key(StoredAccount::SIGN_IN_ISSUE_KEY));
    }

    #[test]
    fn sweep_removes_only_prefixed_siblings() {
        let dir = std::env::temp_dir().join(format!("cs-sweep-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let keep = dir.join("accounts.json");
        let stale_a = dir.join(".accounts.json.tmp-111");
        let stale_b = dir.join(".accounts.json.tmp-222");
        let unrelated = dir.join("notes.txt");
        for p in [&keep, &stale_a, &stale_b, &unrelated] {
            fs::write(p, "x").unwrap();
        }
        // stale_a is an old orphan; stale_b was just written by a live writer.
        let past = std::time::SystemTime::now() - std::time::Duration::from_secs(600);
        fs::File::options().write(true).open(&stale_a).unwrap().set_modified(past).unwrap();

        sweep_stale_temp_files(&keep, ".accounts.json.tmp-");

        assert!(keep.exists(), "final file must survive");
        assert!(unrelated.exists(), "non-matching files must survive");
        assert!(!stale_a.exists(), "old orphan temp must be removed");
        assert!(stale_b.exists(), "a fresh temp of a running writer must survive");

        let _ = fs::remove_dir_all(&dir);
    }
}
