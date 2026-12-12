//! Usage query Tauri commands

use crate::api::usage::{
    fetch_chatgpt_account_metadata, get_account_usage, refresh_all_usage,
    warmup_account as send_warmup,
};
use crate::auth::{
    get_account, load_accounts, refresh_chatgpt_tokens, update_account_metadata,
    update_account_usage_cache,
};
use crate::types::{AccountInfo, AuthData, UsageInfo, WarmupSummary};
use futures::{stream, StreamExt};

/// Get usage info for a specific account
#[tauri::command]
pub async fn get_usage(account_id: String, force: Option<bool>) -> Result<UsageInfo, String> {
    let account = super::run_blocking(move || {
        get_account(&account_id).map_err(|e| e.to_string())?
            .ok_or_else(|| format!("Account not found: {account_id}"))
    }).await?;

    let key = format!("usage:{}", account.name);
    let usage = match get_account_usage(&account, force.unwrap_or(false)).await {
        Ok(u) => u,
        Err(e) => {
            // {:#} keeps the cause chain (TLS, DNS, timeout) instead of only "Failed to send GET request".
            crate::applog::log_change(&key, "ERROR", &format!("{}: usage request failed: {e:#}", account.name));
            let failure = UsageInfo::error(account.id.clone(), "Usage unavailable".into());
            super::run_blocking(move || {
                update_account_usage_cache(&account, &failure).map_err(|error| error.to_string())
            }).await?;
            return Err(format!("{e:#}"));
        }
    };
    match (&usage.error, usage.from_cache) {
        (Some(err), _) => crate::applog::log_change(&key, "WARN", &format!("{}: {} ({})", account.name, err, usage.error_kind.as_deref().unwrap_or("?"))),
        (None, Some(true)) => crate::applog::log_change(&key, "WARN", &format!("{}: sign-in refused, showing cached figures", account.name)),
        _ => crate::applog::clear_key(&key),
    }
    super::run_blocking(move || {
        if let Err(error) = update_account_usage_cache(&account, &usage) {
            crate::applog::log_change(&format!("usage-storage:{}", account.id), "ERROR", &format!("{error:#}"));
        }
        Ok(usage)
    }).await
}

/// Force-refresh account metadata for a specific account.
/// For ChatGPT accounts this refreshes OAuth tokens and pulls live subscription metadata.
/// For API key accounts this is a no-op.
#[tauri::command]
pub async fn refresh_account_metadata(account_id: String) -> Result<AccountInfo, String> {
    let account = get_account(&account_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("Account not found: {account_id}"))?;

    let updated = match &account.auth_data {
        AuthData::ApiKey { .. } => account,
        AuthData::ClaudeOAuth { .. } => account,
        AuthData::ChatGPT { .. } => {
            let refreshed = refresh_chatgpt_tokens(&account)
                .await
                .map_err(|e| e.to_string())?;
            let live_metadata = fetch_chatgpt_account_metadata(&refreshed)
                .await
                .map_err(|e| e.to_string())?;

            update_account_metadata(
                &account_id,
                None,
                None,
                live_metadata.plan_type,
                Some(live_metadata.subscription_expires_at),
            )
            .map_err(|e| e.to_string())?
        }
    };

    let store = load_accounts().map_err(|e| e.to_string())?;
    let active_id = store.active_account_id.as_deref();
    let active_claude_id = store.active_claude_account_id.as_deref();
    Ok(AccountInfo::from_stored(
        &updated,
        active_id,
        active_claude_id,
    ))
}

/// Refresh usage info for all accounts
#[tauri::command]
pub async fn refresh_all_accounts_usage(account_ids: Option<Vec<String>>) -> Result<Vec<UsageInfo>, String> {
    refresh_batch(account_ids, None).await
}

#[tauri::command]
pub async fn refresh_usage_stream(
    account_ids: Vec<String>,
    progress: tauri::ipc::Channel<UsageInfo>,
) -> Result<Vec<UsageInfo>, String> {
    refresh_batch(Some(account_ids), Some(progress)).await
}

async fn refresh_batch(
    account_ids: Option<Vec<String>>,
    progress: Option<tauri::ipc::Channel<UsageInfo>>,
) -> Result<Vec<UsageInfo>, String> {
    let mut store = tokio::task::spawn_blocking(load_accounts)
        .await.map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    if let Some(ids) = account_ids {
        let ids: std::collections::HashSet<_> = ids.into_iter().collect();
        store.accounts.retain(|account| ids.contains(&account.id));
    }
    let usage_list = refresh_all_usage(&store.accounts, store.active_account_id.as_deref(), |usage| {
        if let Some(channel) = &progress {
            // The final response is authoritative if the window closes or misses a message.
            let _ = channel.send(usage.clone());
        }
    }).await;
    tokio::task::spawn_blocking(move || {
        crate::auth::storage::update_usage_batch(&store.accounts, &usage_list)?;
        Ok::<_, anyhow::Error>(usage_list)
    })
    .await.map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

/// Send a minimal warm-up request for one account
#[tauri::command]
pub async fn warmup_account(account_id: String) -> Result<(), String> {
    let account = get_account(&account_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("Account not found: {account_id}"))?;

    send_warmup(&account).await.map_err(|e| e.to_string())
}

/// Send minimal warm-up requests for all accounts
#[tauri::command]
pub async fn warmup_all_accounts() -> Result<WarmupSummary, String> {
    let store = load_accounts().map_err(|e| e.to_string())?;
    let accounts = store
        .accounts
        .into_iter()
        .filter(|account| !matches!(account.auth_data, AuthData::ClaudeOAuth { .. }))
        .collect::<Vec<_>>();
    let total_accounts = accounts.len();
    let concurrency = total_accounts.min(10).max(1);

    let results: Vec<(String, bool)> = stream::iter(accounts.into_iter())
        .map(|account| async move {
            let account_id = account.id.clone();
            let failed = send_warmup(&account).await.is_err();
            (account_id, failed)
        })
        .buffer_unordered(concurrency)
        .collect()
        .await;

    let failed_account_ids = results
        .into_iter()
        .filter_map(|(account_id, failed)| failed.then_some(account_id))
        .collect::<Vec<_>>();

    let warmed_accounts = total_accounts.saturating_sub(failed_account_ids.len());
    Ok(WarmupSummary {
        total_accounts,
        warmed_accounts,
        failed_account_ids,
    })
}
