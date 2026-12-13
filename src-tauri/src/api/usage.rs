//! Usage API client for fetching rate limits and credits

use anyhow::{Context, Result};
use chrono::{DateTime, Utc};
use futures::{stream, StreamExt};
use reqwest::{
    header::{HeaderMap, HeaderName, HeaderValue, AUTHORIZATION, USER_AGENT},
    StatusCode,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;

use crate::auth::{
    claude_token_expired, ensure_chatgpt_tokens_fresh, ensure_claude_tokens_fresh, load_accounts,
    refresh_chatgpt_tokens, refresh_claude_tokens, switch_to_claude_account,
};
use crate::types::{
    AuthData, CreditStatusDetails, RateLimitDetails, RateLimitStatusPayload, RateLimitWindow,
    StoredAccount, UsageInfo,
};

const CHATGPT_BACKEND_API: &str = "https://chatgpt.com/backend-api";
const CHATGPT_ACCOUNTS_CHECK_API: &str =
    "https://chatgpt.com/backend-api/accounts/check/v4-2023-04-27";
const CHATGPT_CODEX_RESPONSES_API: &str = "https://chatgpt.com/backend-api/codex/responses";
const OPENAI_API: &str = "https://api.openai.com/v1";
const CODEX_USER_AGENT: &str = "codex-cli/1.0.0";
const CHATGPT_ORIGIN: &str = "https://chatgpt.com";
/// chatgpt.com sits behind Cloudflare, which answers a bare `codex-cli` client
/// with a 403 "Enable JavaScript and cookies" challenge (upstream Lampese#108).
const BROWSER_USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64)      AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36";

const CLAUDE_OAUTH_USAGE_API: &str = "https://api.anthropic.com/api/oauth/usage";
const CLAUDE_OAUTH_BETA: &str = "oauth-2025-04-20";
const CLAUDE_PRIMARY_WINDOW_MINUTES: i64 = 5 * 60;
const CLAUDE_SECONDARY_WINDOW_MINUTES: i64 = 7 * 24 * 60;

/// Default cooldown after a 429 when the server does not send Retry-After.
const RATE_LIMIT_DEFAULT_COOLDOWN_SECONDS: i64 = 300;
const RATE_LIMIT_MAX_COOLDOWN_SECONDS: i64 = 3600;

/// Per-account cooldown gate: after a 429 no further requests are sent for
/// that account until the deadline passes; callers get a rate_limited
/// UsageInfo instantly instead.
static RATE_LIMIT_GATE: std::sync::OnceLock<std::sync::Mutex<HashMap<String, i64>>> =
    std::sync::OnceLock::new();

fn rate_limit_gate() -> &'static std::sync::Mutex<HashMap<String, i64>> {
    RATE_LIMIT_GATE.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

/// Seconds remaining in this account's cooldown, if any.
fn rate_limit_remaining(account_id: &str) -> Option<i64> {
    let map = rate_limit_gate().lock().ok()?;
    let until = *map.get(account_id)?;
    let now = Utc::now().timestamp();
    if until > now {
        Some(until - now)
    } else {
        None
    }
}

/// Drop an account's cooldown so the next request is allowed through (used by
/// user-initiated refreshes).
fn clear_rate_limit_cooldown(account_id: &str) {
    if let Ok(mut map) = rate_limit_gate().lock() {
        map.remove(account_id);
    }
}

fn start_rate_limit_cooldown(account_id: &str, seconds: i64) {
    let seconds = seconds.clamp(
        RATE_LIMIT_DEFAULT_COOLDOWN_SECONDS,
        RATE_LIMIT_MAX_COOLDOWN_SECONDS,
    );
    if let Ok(mut map) = rate_limit_gate().lock() {
        map.insert(account_id.to_string(), Utc::now().timestamp() + seconds);
    }
    println!("[Usage] Account {account_id} rate limited, cooling down for {seconds}s");
}

fn retry_after_seconds(response: &reqwest::Response) -> i64 {
    response
        .headers()
        .get("retry-after")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.trim().parse::<i64>().ok())
        .unwrap_or(RATE_LIMIT_DEFAULT_COOLDOWN_SECONDS)
}

/// If the response is a 429, start the cooldown and return the rate_limited
/// UsageInfo to hand back to the UI.
fn handle_rate_limited_response(
    account_id: &str,
    response: &reqwest::Response,
) -> Option<UsageInfo> {
    if response.status() != StatusCode::TOO_MANY_REQUESTS {
        return None;
    }
    let seconds = retry_after_seconds(response);
    start_rate_limit_cooldown(account_id, seconds);
    Some(UsageInfo::rate_limited(account_id.to_string(), seconds))
}

#[derive(Debug, Clone)]
pub struct ChatGptAccountMetadata {
    pub plan_type: Option<String>,
    pub subscription_expires_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Deserialize)]
struct AccountsCheckResponse {
    #[serde(default)]
    accounts: HashMap<String, AccountsCheckEntry>,
}

#[derive(Debug, Deserialize)]
struct AccountsCheckEntry {
    #[serde(default)]
    account: Option<AccountsCheckAccount>,
    #[serde(default)]
    entitlement: Option<AccountsCheckEntitlement>,
}

#[derive(Debug, Deserialize)]
struct AccountsCheckAccount {
    #[serde(default)]
    plan_type: Option<String>,
}

#[derive(Debug, Deserialize)]
struct AccountsCheckEntitlement {
    #[serde(default)]
    expires_at: Option<DateTime<Utc>>,
}

/// Get usage information for an account. `force` (a user-initiated refresh)
/// ignores the local cooldown gate and tries the network for real, so a stale
/// 429 cooldown never blocks the user until an app restart.
pub async fn get_account_usage(account: &StoredAccount, force: bool) -> Result<UsageInfo> {
    get_account_usage_with_active(account, force, None).await
}

async fn get_account_usage_with_active(account: &StoredAccount, force: bool, active: Option<bool>) -> Result<UsageInfo> {
    // A closed account is not polled: every request is a pointless failed sign-in.
    // Only a fresh login (or "the account works again") clears the marker.
    if account.extra.contains_key(DEACTIVATED_KEY) {
        return Ok(deactivated_info(&account.id));
    }
    if force {
        // Drop any local cooldown so the manual refresh actually hits the API.
        clear_rate_limit_cooldown(&account.id);
    } else if let Some(remaining) = rate_limit_remaining(&account.id) {
        // Honor an active 429 cooldown without touching the network.
        println!(
            "[Usage] Account {} still cooling down ({remaining}s left), skipping fetch",
            account.name
        );
        return Ok(UsageInfo::rate_limited(account.id.clone(), remaining));
    }

    println!("[Usage] Fetching usage for account: {}", account.name);

    match &account.auth_data {
        AuthData::ApiKey { .. } => {
            println!("[Usage] API key accounts don't support usage info");
            Ok(UsageInfo {
                account_id: account.id.clone(),
                plan_type: Some("api_key".to_string()),
                primary_used_percent: None,
                primary_window_minutes: None,
                primary_resets_at: None,
                secondary_used_percent: None,
                secondary_window_minutes: None,
                secondary_resets_at: None,
                has_credits: None,
                unlimited_credits: None,
                credits_balance: None,
                error: Some("Usage info not available for API key accounts".to_string()),
                rate_limited: None,
                error_kind: None,
                from_cache: None,
                reset_credits: None,
                reset_credits_applicable: None,
            })
        }
        AuthData::ChatGPT { .. } => get_usage_with_chatgpt_auth(account, active).await,
        AuthData::ClaudeOAuth { .. } => get_usage_with_claude_auth(account, force).await,
    }
}

/// Send a minimal authenticated request to warm up account traffic paths.
pub async fn warmup_account(account: &StoredAccount) -> Result<()> {
    println!(
        "[Warmup] Sending warm-up request for account: {}",
        account.name
    );

    match &account.auth_data {
        AuthData::ApiKey { key } => warmup_with_api_key(key).await,
        AuthData::ChatGPT { .. } => warmup_with_chatgpt_auth(account).await,
        AuthData::ClaudeOAuth { .. } => {
            anyhow::bail!("Claude warm-up is not supported in this version")
        }
    }
}

pub async fn fetch_chatgpt_account_metadata(
    account: &StoredAccount,
) -> Result<ChatGptAccountMetadata> {
    let (access_token, chatgpt_account_id) = extract_chatgpt_auth(account)?;
    let response =
        send_chatgpt_get_request(CHATGPT_ACCOUNTS_CHECK_API, access_token, chatgpt_account_id)
            .await?;

    let status = response.status();
    if !status.is_success() {
        let body = response.text().await.unwrap_or_default();
        anyhow::bail!("Accounts check API error: {status} - {body}");
    }

    let payload: AccountsCheckResponse = response
        .json()
        .await
        .context("Failed to parse accounts check response")?;

    let selected_entry = chatgpt_account_id
        .and_then(|account_id| payload.accounts.get(account_id))
        .or_else(|| payload.accounts.get("default"))
        .or_else(|| payload.accounts.values().next())
        .context("Accounts check response did not include an account entry")?;

    Ok(ChatGptAccountMetadata {
        plan_type: selected_entry
            .account
            .as_ref()
            .and_then(|account| account.plan_type.clone()),
        subscription_expires_at: selected_entry
            .entitlement
            .as_ref()
            .and_then(|entitlement| entitlement.expires_at),
    })
}

async fn get_usage_with_chatgpt_auth(account: &StoredAccount, active: Option<bool>) -> Result<UsageInfo> {
    // A usage GET does not rotate an OAuth refresh token.  We may therefore read
    // a parked account with its stored *access* token, but must never refresh or
    // sync that account here: a refresh-token exchange can invalidate another
    // client holding the same session.
    let is_active = match active {
        Some(active) => active,
        None => load_accounts()?.active_account_id.as_deref() == Some(account.id.as_str()),
    };
    if !is_active {
        let (access_token, chatgpt_account_id) = extract_chatgpt_auth(account)?;
        let response = send_chatgpt_usage_request(access_token, chatgpt_account_id).await?;
        if let Some(limited) = handle_rate_limited_response(&account.id, &response) {
            return Ok(limited);
        }
        if response.status() == StatusCode::UNAUTHORIZED {
            // An expired access token is normal for a parked session — only the
            // running Codex refreshes it, and we must not rotate it ourselves.
            // Serve the last good card. But a 401 on a token that has NOT
            // expired means the session itself was revoked (logged out, banned,
            // password reset), and hiding that behind stale cache is exactly why
            // a dead account kept showing a healthy bar.
            if chatgpt_access_token_expired(account) {
                return Ok(parked_chatgpt_usage(account));
            }
            let body = response.text().await.unwrap_or_default();
            if is_deactivated_body(&body) {
                mark_deactivated(account).await;
                return Ok(deactivated_info(&account.id));
            }
            let mut info = UsageInfo::error(
                account.id.clone(),
                "Codex session rejected (401) on a token that has not expired".to_string(),
            );
            info.error_kind = Some("auth_revoked".to_string());
            return Ok(info);
        }
        return parse_usage_response(account, response).await;
    }

    // Active account: re-read whatever the Codex CLI wrote to auth.json.
    // ensure_chatgpt_tokens_fresh syncs only — it never rotates the token.
    let fresh_account = ensure_chatgpt_tokens_fresh(account).await?;
    let (access_token, chatgpt_account_id) = extract_chatgpt_auth(&fresh_account)?;

    let response = send_chatgpt_usage_request(access_token, chatgpt_account_id).await?;
    if let Some(limited) = handle_rate_limited_response(&fresh_account.id, &response) {
        return Ok(limited);
    }
    if response.status() == StatusCode::UNAUTHORIZED {
        println!(
            "[Usage] Unauthorized for account {}, re-syncing from auth.json and retrying once",
            fresh_account.name
        );
        // Never rotate the token ourselves — the active account's credential is
        // owned by the running Codex CLI. Re-read whatever the live file has and
        // retry once; if the CLI hasn't refreshed it, surface a soft error.
        let _ = crate::auth::storage::sync_codex_tokens_from_file(&fresh_account.id);
        let retried_account = load_accounts()?
            .accounts
            .into_iter()
            .find(|a| a.id == fresh_account.id);

        if let Some(retried) = retried_account {
            let (retry_token, retry_account_id) = extract_chatgpt_auth(&retried)?;
            if retry_token != access_token {
                let retry_response =
                    send_chatgpt_usage_request(retry_token, retry_account_id).await?;
                if let Some(limited) = handle_rate_limited_response(&retried.id, &retry_response) {
                    return Ok(limited);
                }
                return parse_usage_response(&retried, retry_response).await;
            }
        }

        // The first 401 may already say the account is closed.
        let body = response.text().await.unwrap_or_default();
        if is_deactivated_body(&body) {
            mark_deactivated(&fresh_account).await;
            return Ok(deactivated_info(&fresh_account.id));
        }
        // Not a revoked account: the CLI simply has not refreshed the token yet.
        let mut info = UsageInfo::error(
            fresh_account.id.clone(),
            "Codex session token rejected — open Codex to refresh the login".to_string(),
        );
        info.error_kind = Some("auth_expired".to_string());
        return Ok(info);
    }

    parse_usage_response(&fresh_account, response).await
}

/// True when this account's stored ChatGPT access token is already past its
/// expiry. Used to tell "parked session went stale" apart from "session was
/// revoked".
fn chatgpt_access_token_expired(account: &StoredAccount) -> bool {
    match &account.auth_data {
        AuthData::ChatGPT { access_token, .. } => {
            crate::types::parse_jwt_expiry(access_token)
                // An unreadable token tells us nothing; treat it as expired so we
                // fall back to cache rather than accusing a live account.
                .is_none_or(|expires_at| expires_at <= chrono::Utc::now())
        }
        _ => true,
    }
}

/// Last-known usage for a parked (inactive) Codex account, served WITHOUT any
/// network request so the account's refresh-token chain stays frozen — exactly
/// like a powered-off PC. Mirrors `parked_claude_usage`.
fn parked_chatgpt_usage(account: &StoredAccount) -> UsageInfo {
    match &account.cached_usage {
        Some(snapshot) if snapshot.error.is_none() => {
            let mut snapshot = snapshot.clone();
            snapshot.account_id = account.id.clone();
            snapshot.rate_limited = None;
            // We tried and were refused. Mark the replay so the UI can age it
            // instead of passing month-old numbers off as current.
            snapshot.from_cache = Some(true);
            snapshot
        }
        // Never fetched yet (or last fetch errored): neutral empty bar, not an error,
        // but still flagged so the UI offers a fresh sign-in instead of "refreshed".
        _ => {
            let mut info = UsageInfo::empty(account.id.clone());
            info.from_cache = Some(true);
            info
        }
    }
}

/// Turn an HTTP failure into a cause the UI can explain in the user's language.
/// The raw status text is kept in `error` for the log/tooltip, but `error_kind`
/// is what decides the wording and whether the account is treated as dead.
fn classified_http_error(account_id: &str, status: StatusCode, body: &str) -> UsageInfo {
    if matches!(status, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN) && is_deactivated_body(body) {
        return deactivated_info(account_id);
    }
    let kind = match status {
        StatusCode::UNAUTHORIZED => "auth_revoked",
        // A Cloudflare challenge page is a bot check, not a closed account.
        StatusCode::FORBIDDEN if is_cloudflare_challenge(body) => "server",
        StatusCode::FORBIDDEN => "forbidden",
        _ if status.is_server_error() => "server",
        _ => "http",
    };
    let mut info = UsageInfo::error(account_id.to_string(), format!("API error: {status}"));
    info.error_kind = Some(kind.to_string());
    info
}

/// OpenAI says an account is closed in words ("account_deactivated", "has been
/// deactivated", "deleted or deactivated"), not with a status code of its own.
pub(crate) fn is_deactivated_body(body: &str) -> bool {
    let b = body.to_ascii_lowercase();
    b.contains("account_deactivated") || b.contains("has been deactivated") || b.contains("deleted or deactivated") || b.contains("deactivated_user")
}

/// The marker lives in the account's `extra` map, so older app versions keep it untouched.
pub(crate) const DEACTIVATED_KEY: &str = "deactivated_at";

fn deactivated_info(account_id: &str) -> UsageInfo {
    let mut info = UsageInfo::error(account_id.to_string(), "OpenAI: account deleted or deactivated".to_string());
    info.error_kind = Some("deactivated".to_string());
    info
}

pub(crate) async fn mark_deactivated(observed: &StoredAccount) {
    let observed = observed.clone();
    let _ = tokio::task::spawn_blocking(move || {
        crate::auth::with_store(|store| {
            let changed = store.accounts.iter_mut().find(|account| account.id == observed.id)
                .is_some_and(|account| apply_deactivation(account, &observed));
            Ok(((), changed))
        })
    }).await;
}

fn apply_deactivation(account: &mut StoredAccount, observed: &StoredAccount) -> bool {
    if account.auth_data != observed.auth_data || account.extra.contains_key(DEACTIVATED_KEY) {
        return false;
    }
    account.extra.insert(DEACTIVATED_KEY.into(), Value::String(Utc::now().to_rfc3339()));
    true
}

fn is_cloudflare_challenge(body: &str) -> bool {
    let body = body.to_ascii_lowercase();
    ["cloudflare", "just a moment", "enable javascript and cookies", "cf-chl"]
        .iter()
        .any(|marker| body.contains(marker))
}

async fn parse_usage_response(
    account: &StoredAccount,
    response: reqwest::Response,
) -> Result<UsageInfo> {
    let status = response.status();
    println!("[Usage] Response status: {status}");

    if !status.is_success() {
        let body = response.text().await.unwrap_or_default();
        println!("[Usage] Error response: {body}");
        let info = classified_http_error(&account.id, status, &body);
        if info.error_kind.as_deref() == Some("deactivated") {
            mark_deactivated(account).await;
        }
        return Ok(info);
    }

    let body_text = response
        .text()
        .await
        .context("Failed to read response body")?;
    println!(
        "[Usage] Response body: {}",
        truncate_text(&body_text, 200)
    );

    let payload: RateLimitStatusPayload =
        serde_json::from_str(&body_text).context("Failed to parse usage response")?;

    println!("[Usage] Parsed plan_type: {}", payload.plan_type);

    let usage = convert_payload_to_usage_info(&account.id, payload);
    println!(
        "[Usage] {} - primary: {:?}%, plan: {:?}",
        account.name, usage.primary_used_percent, usage.plan_type
    );

    Ok(usage)
}

/// One rate-limit window from https://api.anthropic.com/api/oauth/usage.
/// `resets_at` is an ISO 8601 string on this endpoint, but other Claude Code
/// surfaces emit epoch seconds — accept both.
#[derive(Debug, Deserialize)]
struct ClaudeUsageWindow {
    utilization: f64,
    #[serde(default)]
    resets_at: Option<Value>,
}

#[derive(Debug, Deserialize)]
struct ClaudeUsageResponse {
    #[serde(default)]
    five_hour: Option<ClaudeUsageWindow>,
    #[serde(default)]
    seven_day: Option<ClaudeUsageWindow>,
}

fn extract_claude_access_token(account: &StoredAccount) -> Result<String> {
    match &account.auth_data {
        AuthData::ClaudeOAuth { access_token, .. } => Ok(access_token.clone()),
        _ => anyhow::bail!("Account is not using Claude OAuth"),
    }
}

/// True when a Claude account's stored OAuth access token is expired (or within
/// the refresh skew). Non-Claude accounts return false.
fn claude_account_token_expired(account: &StoredAccount) -> bool {
    matches!(
        &account.auth_data,
        AuthData::ClaudeOAuth { expires_at, .. } if claude_token_expired(*expires_at)
    )
}

async fn get_usage_with_claude_auth(account: &StoredAccount, force: bool) -> Result<UsageInfo> {
    // "Powered-off PC" safety model: a parked (inactive) Claude account must
    // NEVER be contacted by the switcher. Anthropic rotates and invalidates the
    // refresh_token on every token refresh, so any request that needs a fresh
    // token would risk refresh-token reuse detection and log the account out of
    // ALL sessions. Inactive accounts therefore serve the last cached usage
    // snapshot (which already carries the window reset timestamps the UI shows),
    // with zero network I/O. Only the ACTIVE account — whose credential file is
    // owned and kept fresh by the running Claude Code — is fetched live.
    let store = load_accounts()?;
    let is_active = store.active_claude_account_id.as_deref() == Some(account.id.as_str());
    if !is_active {
        return Ok(parked_claude_usage(account));
    }

    // Active account: re-read whatever Claude Code wrote to the live credentials
    // file. ensure_claude_tokens_fresh syncs only — it never rotates the token.
    let fresh_account = match ensure_claude_tokens_fresh(account).await {
        Ok(acc) => acc,
        Err(err) => {
            let message = err.to_string();
            // The token endpoint rate-limits too; treat it the same way.
            if message.contains("429") {
                start_rate_limit_cooldown(&account.id, RATE_LIMIT_DEFAULT_COOLDOWN_SECONDS);
                return Ok(UsageInfo::rate_limited(
                    account.id.clone(),
                    RATE_LIMIT_DEFAULT_COOLDOWN_SECONDS,
                ));
            }
            // Usually offline or a transient token-endpoint hiccup; the text
            // mentions "token", which must not be read as a revoked login.
            let mut info = UsageInfo::error(
                account.id.clone(),
                format!("Claude token refresh failed: {message}"),
            );
            info.error_kind = Some("http".to_string());
            return Ok(info);
        }
    };

    // On a user-initiated refresh (force), if the live credential file token is
    // ALSO still expired, Claude Code isn't running to refresh it — and an expired
    // refresh chain means no other holder is using it concurrently. That makes us
    // the sole owner right now, exactly like the switch-in window, so we do the ONE
    // forward refresh ourselves and write it back to .credentials.json. This
    // replaces the old workaround of opening `claude` and typing `/usage` by hand;
    // it stays OFF the background polling path to avoid cross-machine token
    // rotation.
    let fresh_account = if force && claude_account_token_expired(&fresh_account) {
        match refresh_claude_tokens(&fresh_account).await {
            Ok(refreshed) => {
                if let Err(err) = switch_to_claude_account(&refreshed) {
                    println!(
                        "[Usage] Refreshed active Claude token but failed to write .credentials.json: {err}"
                    );
                }
                refreshed
            }
            Err(err) => {
                println!("[Usage] Active Claude token forward-refresh failed: {err}");
                fresh_account
            }
        }
    } else {
        fresh_account
    };

    let access_token = extract_claude_access_token(&fresh_account)?;
    let response = send_claude_usage_request(&access_token).await?;
    if let Some(limited) = handle_rate_limited_response(&fresh_account.id, &response) {
        return Ok(limited);
    }

    let status = response.status();
    if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
        println!(
            "[Usage] Claude token rejected for account {}, re-syncing from live file",
            fresh_account.name
        );
        // Never rotate the token ourselves — the active account's credential is
        // owned by Claude Code. Re-read whatever the live file has and retry once.
        let _ = crate::auth::storage::sync_claude_tokens_from_file(&fresh_account.id);
        let retried_account = load_accounts()?
            .accounts
            .into_iter()
            .find(|a| a.id == fresh_account.id);

        if let Some(retried) = retried_account {
            let retry_token = extract_claude_access_token(&retried)?;
            if retry_token != access_token {
                let retry_response = send_claude_usage_request(&retry_token).await?;
                if let Some(limited) = handle_rate_limited_response(&retried.id, &retry_response) {
                    return Ok(limited);
                }
                return parse_claude_usage_response(&retried, retry_response).await;
            }
        }

        let mut info = UsageInfo::error(
            fresh_account.id.clone(),
            "Claude session token rejected — open Claude Code to refresh the login".to_string(),
        );
        info.error_kind = Some("auth_expired".to_string());
        return Ok(info);
    }

    parse_claude_usage_response(&fresh_account, response).await
}

/// Last-known usage for a parked (inactive) Claude account, served WITHOUT any
/// network request so the account's refresh-token chain stays frozen — exactly
/// like a powered-off PC. The cached snapshot already contains the window reset
/// timestamps, so the UI keeps showing the last value and its reset countdown.
fn parked_claude_usage(account: &StoredAccount) -> UsageInfo {
    match &account.cached_usage {
        Some(snapshot) if snapshot.error.is_none() => {
            let mut snapshot = snapshot.clone();
            snapshot.account_id = account.id.clone();
            snapshot.rate_limited = None;
            // A replay: the card shows its date instead of passing it off as live.
            snapshot.from_cache = Some(true);
            snapshot
        }
        // Never fetched yet (or last fetch errored): neutral empty bar, not an error.
        _ => UsageInfo::empty(account.id.clone()),
    }
}

async fn send_claude_usage_request(access_token: &str) -> Result<reqwest::Response> {
    let client = crate::http_client()?;
    println!("[Usage] Requesting: {CLAUDE_OAUTH_USAGE_API}");

    client
        .get(CLAUDE_OAUTH_USAGE_API)
        .header(
            AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {access_token}"))
                .context("Invalid Claude access token")?,
        )
        .header("anthropic-beta", CLAUDE_OAUTH_BETA)
        .header("Accept", "application/json")
        .send()
        .await
        .context("Failed to send Claude usage request")
}

async fn parse_claude_usage_response(
    account: &StoredAccount,
    response: reqwest::Response,
) -> Result<UsageInfo> {
    let status = response.status();
    println!("[Usage] Claude response status: {status}");

    if !status.is_success() {
        let body = response.text().await.unwrap_or_default();
        println!("[Usage] Claude error response: {body}");
        return Ok(UsageInfo::error(
            account.id.clone(),
            format!("Claude usage API error: {status}"),
        ));
    }

    let body_text = response
        .text()
        .await
        .context("Failed to read Claude usage response body")?;
    let payload: ClaudeUsageResponse =
        serde_json::from_str(&body_text).context("Failed to parse Claude usage response")?;

    let primary = payload.five_hour.as_ref();
    let secondary = payload.seven_day.as_ref();

    let usage = UsageInfo {
        account_id: account.id.clone(),
        plan_type: account.plan_type.clone(),
        primary_used_percent: primary.map(|w| w.utilization.clamp(0.0, 100.0)),
        primary_window_minutes: primary.map(|_| CLAUDE_PRIMARY_WINDOW_MINUTES),
        primary_resets_at: primary.and_then(claude_window_reset_at),
        secondary_used_percent: secondary.map(|w| w.utilization.clamp(0.0, 100.0)),
        secondary_window_minutes: secondary.map(|_| CLAUDE_SECONDARY_WINDOW_MINUTES),
        secondary_resets_at: secondary.and_then(claude_window_reset_at),
        has_credits: None,
        unlimited_credits: None,
        credits_balance: None,
        error: None,
        rate_limited: None,
        error_kind: None,
        from_cache: None,
        reset_credits: None,
        reset_credits_applicable: None,
    };

    println!(
        "[Usage] {} (Claude) - 5h: {:?}%, 7d: {:?}%",
        account.name, usage.primary_used_percent, usage.secondary_used_percent
    );

    Ok(usage)
}

fn claude_window_reset_at(window: &ClaudeUsageWindow) -> Option<i64> {
    match window.resets_at.as_ref()? {
        Value::Number(n) => n.as_i64(),
        Value::String(s) => chrono::DateTime::parse_from_rfc3339(s)
            .ok()
            .map(|dt| dt.timestamp()),
        _ => None,
    }
}

// Start one rolling window without refreshing a parked account or trying another
// model after an ambiguous response. HTTP 200 alone does not imply SSE success.
pub(crate) async fn start_idle_window(account: &StoredAccount) -> Result<()> {
    let (token, workspace) = extract_chatgpt_auth(account)?;
    let model = warmup_model_candidates().into_iter().next().context("No model")?;
    let response = send_chatgpt_warmup_request(token, workspace, &model, true).await?;
    if handle_rate_limited_response(&account.id, &response).is_some() {
        anyhow::bail!("Warm-up rate limited");
    }
    anyhow::ensure!(response.status().is_success(), "Warm-up refused");
    let body = response.text().await?;
    anyhow::ensure!(body.lines().filter_map(|s| s.strip_prefix("data:"))
        .filter_map(|s| serde_json::from_str::<Value>(s).ok())
        .any(|v| v["type"] == "response.completed"), "No completed response");
    Ok(())
}

async fn warmup_with_chatgpt_auth(account: &StoredAccount) -> Result<()> {
    let fresh_account = ensure_chatgpt_tokens_fresh(account).await?;
    let (access_token, chatgpt_account_id) = extract_chatgpt_auth(&fresh_account)?;

    let mut token = access_token.to_string();
    let mut chatgpt_id = chatgpt_account_id.map(String::from);
    let mut refreshed = false;
    let mut last_error = String::from("no warm-up model available");

    // The model list changes under us (a hard-coded "gpt-5.4-mini" started
    // failing with 400 "model is not supported"), so walk the models Codex
    // itself currently offers and use the first one the server accepts.
    for model in warmup_model_candidates() {
        let mut response =
            send_chatgpt_warmup_request(&token, chatgpt_id.as_deref(), &model, true).await?;
        if response.status() == StatusCode::UNAUTHORIZED && !refreshed {
            println!(
                "[Warmup] Unauthorized for account {}, refreshing token and retrying once",
                fresh_account.name
            );
            let refreshed_account = refresh_chatgpt_tokens(&fresh_account).await?;
            let (t, id) = extract_chatgpt_auth(&refreshed_account)?;
            token = t.to_string();
            chatgpt_id = id.map(String::from);
            refreshed = true;
            response =
                send_chatgpt_warmup_request(&token, chatgpt_id.as_deref(), &model, true).await?;
        }

        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        if status.is_success() {
            println!("[Warmup] {} warmed with {model}", fresh_account.name);
            log_warmup_response("ChatGPT", &body, true);
            return Ok(());
        }
        println!("[Warmup] {model} refused ({status}): {}", truncate_text(&body, 300));
        last_error = format!("ChatGPT warm-up failed with status {status}: {}", truncate_text(&body, 200));
        // Only a refused model is worth another try; auth/limit errors are final.
        if status != StatusCode::BAD_REQUEST && status != StatusCode::NOT_FOUND {
            break;
        }
    }
    anyhow::bail!(last_error)
}

/// Models to try for a warm-up, cheapest-looking first: the slugs Codex lists in
/// ~/.codex/models_cache.json, then the model from config.toml, then a fallback.
fn warmup_model_candidates() -> Vec<String> {
    let mut models: Vec<String> = Vec::new();
    if let Ok(home) = crate::auth::switcher::get_codex_home() {
        if let Ok(text) = std::fs::read_to_string(home.join("models_cache.json")) {
            if let Ok(v) = serde_json::from_str::<Value>(&text) {
                let list = v.get("models").unwrap_or(&v);
                if let Some(items) = list.as_array() {
                    for m in items {
                        let slug = m.get("slug").or_else(|| m.get("id")).and_then(|s| s.as_str());
                        let listed = m.get("visibility").and_then(|s| s.as_str()) != Some("hide");
                        if let (Some(slug), true) = (slug, listed) {
                            models.push(slug.to_string());
                        }
                    }
                }
            }
        }
        if let Ok(cfg) = std::fs::read_to_string(home.join("config.toml")) {
            let model = cfg.lines().find_map(|l| {
                let (k, v) = l.split_once('=')?;
                (k.trim() == "model").then(|| v.trim().trim_matches('"').to_string())
            });
            if let Some(model) = model {
                models.push(model);
            }
        }
    }
    models.push("gpt-5.6-luna".to_string());
    // Small variants first: a warm-up only needs to touch the quota window.
    let small = |m: &String| ["mini", "luna", "nano"].iter().any(|k| m.contains(k));
    models.sort_by_key(|m| !small(m));
    let mut seen = std::collections::HashSet::new();
    models.retain(|m| seen.insert(m.clone()));
    models.truncate(4);
    models
}

async fn warmup_with_api_key(api_key: &str) -> Result<()> {
    let client = crate::http_client()?;
    let payload = build_warmup_payload("gpt-5.4-mini", false, true);
    let response = client
        .post(format!("{OPENAI_API}/responses"))
        .header(USER_AGENT, CODEX_USER_AGENT)
        .header(AUTHORIZATION, format!("Bearer {api_key}"))
        .json(&payload)
        .send()
        .await
        .context("Failed to send API key warm-up request")?;

    if !response.status().is_success() {
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        println!("[Warmup] API key warm-up error response: {body}");
        anyhow::bail!("API key warm-up failed with status {status}");
    }

    let body = response.text().await.unwrap_or_default();
    log_warmup_response("API key", &body, false);

    Ok(())
}

fn build_warmup_payload(model: &str, stream: bool, include_max_output_tokens: bool) -> serde_json::Value {
    let mut payload = json!({
        "model": model,
        "instructions": "You are Codex.",
        "input": [
            {
                "type": "message",
                "role": "user",
                "content": [
                    {
                        "type": "input_text",
                        "text": "Reply only with OK."
                    }
                ]
            }
        ],
        "tools": [],
        "tool_choice": "auto",
        "parallel_tool_calls": false,
        "reasoning": {
            "effort": "low"
        },
        "store": false,
        "stream": stream
    });

    if include_max_output_tokens {
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("max_output_tokens".to_string(), json!(1));
        }
    }

    payload
}

fn build_chatgpt_headers(
    access_token: &str,
    chatgpt_account_id: Option<&str>,
) -> Result<HeaderMap> {
    use reqwest::header::{ACCEPT, ACCEPT_LANGUAGE, ORIGIN, REFERER};

    let mut headers = HeaderMap::new();
    headers.insert(USER_AGENT, HeaderValue::from_static(BROWSER_USER_AGENT));
    headers.insert(
        AUTHORIZATION,
        HeaderValue::from_str(&format!("Bearer {access_token}")).context("Invalid access token")?,
    );
    headers.insert(ACCEPT, HeaderValue::from_static("application/json, text/plain, */*"));
    headers.insert(ACCEPT_LANGUAGE, HeaderValue::from_static("en-US,en;q=0.9"));
    headers.insert(ORIGIN, HeaderValue::from_static(CHATGPT_ORIGIN));
    headers.insert(REFERER, HeaderValue::from_static(CHATGPT_ORIGIN));
    for (name, value) in [
        ("sec-fetch-dest", "empty"),
        ("sec-fetch-mode", "cors"),
        ("sec-fetch-site", "same-origin"),
    ] {
        headers.insert(HeaderName::from_static(name), HeaderValue::from_static(value));
    }

    if let Some(acc_id) = chatgpt_account_id {
        println!("[Usage] Using ChatGPT Account ID: {acc_id}");
        if let Ok(header_name) = HeaderName::from_bytes(b"chatgpt-account-id") {
            if let Ok(header_value) = HeaderValue::from_str(acc_id) {
                headers.insert(header_name, header_value);
            }
        }
    }

    Ok(headers)
}

fn extract_chatgpt_auth(account: &StoredAccount) -> Result<(&str, Option<&str>)> {
    match &account.auth_data {
        AuthData::ChatGPT {
            access_token,
            account_id,
            ..
        } => Ok((access_token.as_str(), account_id.as_deref())),
        AuthData::ApiKey { .. } | AuthData::ClaudeOAuth { .. } => {
            anyhow::bail!("Account is not using ChatGPT OAuth")
        }
    }
}

async fn send_chatgpt_usage_request(
    access_token: &str,
    chatgpt_account_id: Option<&str>,
) -> Result<reqwest::Response> {
    send_chatgpt_get_request(
        &format!("{CHATGPT_BACKEND_API}/wham/usage"),
        access_token,
        chatgpt_account_id,
    )
    .await
}

async fn send_chatgpt_get_request(
    url: &str,
    access_token: &str,
    chatgpt_account_id: Option<&str>,
) -> Result<reqwest::Response> {
    let client = crate::http_client()?;
    let headers = build_chatgpt_headers(access_token, chatgpt_account_id)?;
    println!("[Usage] Requesting: {url}");

    client
        .get(url)
        .headers(headers)
        .send()
        .await
        .with_context(|| format!("Failed to send GET request to {url}"))
}

async fn send_chatgpt_warmup_request(
    access_token: &str,
    chatgpt_account_id: Option<&str>,
    model: &str,
    stream: bool,
) -> Result<reqwest::Response> {
    let client = crate::http_client()?;
    let headers = build_chatgpt_headers(access_token, chatgpt_account_id)?;
    let payload = build_warmup_payload(model, stream, false);

    client
        .post(CHATGPT_CODEX_RESPONSES_API)
        .headers(headers)
        .json(&payload)
        .send()
        .await
        .context("Failed to send ChatGPT warm-up request")
}

fn log_warmup_response(source: &str, body: &str, is_sse: bool) {
    if body.trim().is_empty() {
        println!("[Warmup] {source} warm-up response was empty");
        return;
    }

    let preview = truncate_text(body, 300);
    println!("[Warmup] {source} warm-up response preview: {preview}");

    let extracted = if is_sse {
        extract_text_from_sse(body)
    } else {
        extract_text_from_json(body)
    };

    if let Some(message) = extracted {
        let message_preview = truncate_text(&message, 200);
        println!("[Warmup] {source} warm-up message: {message_preview}");
    }
}

fn truncate_text(text: &str, max_len: usize) -> String {
    if text.len() <= max_len {
        return text.to_string();
    }
    let cut = (0..=max_len).rev().find(|&i| text.is_char_boundary(i)).unwrap_or(0);
    let mut out = text[..cut].to_string();
    out.push_str("...");
    out
}

fn extract_text_from_sse(body: &str) -> Option<String> {
    let mut last_text: Option<String> = None;
    for line in body.lines() {
        let line = line.trim();
        if !line.starts_with("data:") {
            continue;
        }
        let data = line.trim_start_matches("data:").trim();
        if data.is_empty() || data == "[DONE]" {
            continue;
        }
        if let Ok(value) = serde_json::from_str::<Value>(data) {
            if let Some(text) = extract_last_text_from_value(&value) {
                last_text = Some(text);
            }
        }
    }
    last_text.filter(|text| !text.trim().is_empty())
}

fn extract_text_from_json(body: &str) -> Option<String> {
    let value = serde_json::from_str::<Value>(body).ok()?;
    extract_last_text_from_value(&value)
}

fn extract_last_text_from_value(value: &Value) -> Option<String> {
    let mut last: Option<String> = None;
    collect_last_text(value, &mut last);
    last
}

fn collect_last_text(value: &Value, last: &mut Option<String>) {
    match value {
        Value::Object(map) => {
            for (key, val) in map {
                if matches!(key.as_str(), "text" | "delta" | "output_text") {
                    if let Value::String(text) = val {
                        if !text.is_empty() {
                            *last = Some(text.clone());
                        }
                    }
                }
                collect_last_text(val, last);
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_last_text(item, last);
            }
        }
        _ => {}
    }
}

/// Convert API response to UsageInfo
fn convert_payload_to_usage_info(account_id: &str, payload: RateLimitStatusPayload) -> UsageInfo {
    let (primary, secondary) = extract_rate_limits(payload.rate_limit);
    let credits = extract_credits(payload.credits);
    let reset = payload.rate_limit_reset_credits;

    UsageInfo {
        account_id: account_id.to_string(),
        plan_type: Some(payload.plan_type),
        primary_used_percent: primary.as_ref().map(|w| w.used_percent),
        primary_window_minutes: primary
            .as_ref()
            .and_then(|w| w.limit_window_seconds)
            .map(|s| (i64::from(s) + 59) / 60),
        primary_resets_at: primary.as_ref().and_then(|w| w.reset_at),
        secondary_used_percent: secondary.as_ref().map(|w| w.used_percent),
        secondary_window_minutes: secondary
            .as_ref()
            .and_then(|w| w.limit_window_seconds)
            .map(|s| (i64::from(s) + 59) / 60),
        secondary_resets_at: secondary.as_ref().and_then(|w| w.reset_at),
        has_credits: credits.as_ref().map(|c| c.has_credits),
        unlimited_credits: credits.as_ref().map(|c| c.unlimited),
        credits_balance: credits.and_then(|c| c.balance),
        error: None,
        rate_limited: None,
        error_kind: None,
        from_cache: None,
        reset_credits: reset.as_ref().and_then(|r| r.available_count),
        reset_credits_applicable: reset.as_ref().and_then(|r| r.applicable_available_count),
    }
}

fn extract_rate_limits(
    rate_limit: Option<RateLimitDetails>,
) -> (Option<RateLimitWindow>, Option<RateLimitWindow>) {
    match rate_limit {
        Some(details) => (details.primary_window, details.secondary_window),
        None => (None, None),
    }
}

fn extract_credits(credits: Option<CreditStatusDetails>) -> Option<CreditStatusDetails> {
    credits
}

/// Refresh all account usage
pub async fn refresh_all_usage(
    accounts: &[StoredAccount],
    active_id: Option<&str>,
    progress: impl Fn(&UsageInfo),
) -> Vec<UsageInfo> {
    println!("[Usage] Refreshing usage for {} accounts", accounts.len());

    const CONCURRENCY: usize = 6;
    let results: Vec<UsageInfo> = stream::iter(accounts.iter().cloned())
        .map(|account| async move {
            match get_account_usage_with_active(&account, false, Some(active_id == Some(account.id.as_str()))).await {
                Ok(info) => info,
                Err(e) => {
                    println!("[Usage] Error for {}: {}", account.name, e);
                    UsageInfo::error(account.id.clone(), format!("{e:#}"))
                }
            }
        })
        .buffer_unordered(CONCURRENCY)
        .inspect(progress)
        .collect()
        .await;

    println!("[Usage] Refresh complete");
    results
}

#[cfg(test)]
mod deactivated_tests {
    use super::*;

    #[test]
    fn a_deactivation_reply_cannot_mark_a_renewed_session() {
        let mut observed = StoredAccount::new_api_key("Example".into(), "unused".into());
        let session = |access: &str| AuthData::ChatGPT {
            id_token: "fixture-id".into(),
            access_token: access.into(),
            refresh_token: "fixture-refresh".into(),
            account_id: None,
        };
        observed.auth_data = session("old");
        let mut renewed = observed.clone();
        renewed.auth_data = session("new");
        assert!(!apply_deactivation(&mut renewed, &observed));
        assert!(!renewed.extra.contains_key(DEACTIVATED_KEY));
        let current = renewed.clone();
        assert!(apply_deactivation(&mut renewed, &current));
        assert!(renewed.extra.contains_key(DEACTIVATED_KEY));
        assert!(!apply_deactivation(&mut renewed, &current));
    }

    #[test]
    fn recognises_a_closed_account_but_not_an_expired_token() {
        assert!(is_deactivated_body(r#"{"error":{"code":"account_deactivated","message":"..."}}"#));
        assert!(is_deactivated_body("Your account was deleted or deactivated"));
        assert!(!is_deactivated_body(r#"{"error":{"code":"token_expired","message":"Provided authentication token is expired."}}"#));
        assert!(!is_deactivated_body(r#"{"error":{"code":"unauthorized_unknown"}}"#));
        let info = classified_http_error("a", StatusCode::UNAUTHORIZED, r#"{"detail":{"code":"account_deactivated"}}"#);
        assert_eq!(info.error_kind.as_deref(), Some("deactivated"));
        let plain = classified_http_error("a", StatusCode::UNAUTHORIZED, "{}");
        assert_eq!(plain.error_kind.as_deref(), Some("auth_revoked"));
    }
}
