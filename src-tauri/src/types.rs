//! Core types for Codex Switcher

use base64::Engine;
use chrono::{DateTime, TimeZone, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

pub const ACCOUNTS_STORE_VERSION: u32 = 2;

/// The main storage structure for all accounts
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountsStore {
    /// Schema version for future migrations
    #[serde(default = "default_accounts_store_version")]
    pub version: u32,
    /// List of all stored accounts
    pub accounts: Vec<StoredAccount>,
    /// Currently active account ID
    pub active_account_id: Option<String>,
    /// Currently active Claude account ID
    #[serde(default)]
    pub active_claude_account_id: Option<String>,
    /// Set of account IDs that are masked (hidden)
    #[serde(default)]
    pub masked_account_ids: Vec<String>,
    /// Claude CLI long-lived token accounts (`claude setup-token`). Fully
    /// separate from `accounts` — these authenticate via the
    /// CLAUDE_CODE_OAUTH_TOKEN env var and never touch ~/.claude/.credentials.json.
    #[serde(default)]
    pub claude_token_accounts: Vec<ClaudeTokenAccount>,
    /// Currently active Claude CLI token account ID.
    #[serde(default)]
    pub active_claude_token_id: Option<String>,
    /// Anthropic-compatible gateway accounts (GLM via z.ai/OpenRouter, etc.).
    /// Fully separate from the OAuth `accounts`: a
    /// stable API key consumed by Claude Code via the `ANTHROPIC_BASE_URL` /
    /// `ANTHROPIC_AUTH_TOKEN` env vars. Never rotates, never touches
    /// ~/.claude/.credentials.json.
    #[serde(default)]
    pub gateway_accounts: Vec<GatewayAccount>,
    /// Currently active gateway account ID.
    #[serde(default)]
    pub active_gateway_id: Option<String>,
    #[serde(default)]
    pub zcode_accounts: Vec<ZcodeAccount>,
    #[serde(default)]
    pub active_zcode_account_id: Option<String>,
    /// Every field this build does not know about, kept verbatim. A newer (or
    /// older) version's data — e.g. a feature this build lacks — survives a
    /// load/save round-trip instead of being silently dropped. Updating or
    /// downgrading must never cost anyone their accounts.
    #[serde(flatten)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

impl AccountsStore {
    pub(crate) fn profile_count(&self) -> usize {
        self.accounts.len() + self.claude_token_accounts.len() + self.gateway_accounts.len() + self.zcode_accounts.len()
            + ["linked_accounts_v1", "cli_profiles_v1"].iter()
                .filter_map(|k| self.extra.get(*k)?.as_array()).map(Vec::len).sum::<usize>()
    }
}

impl Default for AccountsStore {
    fn default() -> Self {
        Self {
            version: ACCOUNTS_STORE_VERSION,
            accounts: Vec::new(),
            active_account_id: None,
            active_claude_account_id: None,
            masked_account_ids: Vec::new(),
            claude_token_accounts: Vec::new(),
            active_claude_token_id: None,
            gateway_accounts: Vec::new(),
            active_gateway_id: None,
            zcode_accounts: Vec::new(),
            active_zcode_account_id: None,
            extra: serde_json::Map::new(),
        }
    }
}

/// Local, same-device ZCode sign-in snapshot. Credentials are encrypted by
/// ZCode itself; the switcher stores the two files verbatim and never parses
/// or transmits their secrets.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ZcodeAccount {
    pub id: String,
    pub name: String,
    pub credentials_json: String,
    pub config_json: String,
    pub created_at: DateTime<Utc>,
    /// Plan and token balances as they stood when this snapshot was last live.
    #[serde(default)]
    pub plan: Option<ZcodePlanInfo>,
    /// When this snapshot last became the live ZCode session. ZCode logs every
    /// account into one file, so this is what lets a reading be attributed to
    /// the right account instead of to whoever was signed in most recently.
    #[serde(default)]
    pub activated_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ZcodeAccountInfo {
    pub activated_at: Option<DateTime<Utc>>,
    pub id: String,
    pub name: String,
    pub is_active: bool,
    pub created_at: DateTime<Utc>,
    pub plan: Option<ZcodePlanInfo>,
    /// Which Z.ai plan this snapshot is entitled to: `coding` (paid GLM Coding
    /// Plan), `start` (the free Start Plan) or `none`. Read from the snapshot's
    /// own `config.json`, so it is right for parked accounts too.
    pub entitlement: String,
}

fn default_accounts_store_version() -> u32 {
    1
}

/// A Claude CLI long-lived token account (from `claude setup-token`).
///
/// Unlike the OAuth `StoredAccount`s, the token here is STABLE — it never
/// rotates and is not subject to reuse detection — and is consumed only via the
/// `CLAUDE_CODE_OAUTH_TOKEN` environment variable. Switching between these is
/// therefore completely safe and never risks a session revoke.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClaudeTokenAccount {
    pub id: String,
    pub name: String,
    /// The long-lived `CLAUDE_CODE_OAUTH_TOKEN` value.
    pub token: String,
    /// When the token was created/added.
    pub created_at: DateTime<Utc>,
    /// Hard expiry. `setup-token` lives exactly one year; for a pasted token we
    /// best-estimate created_at + 365d.
    pub expires_at: DateTime<Utc>,
    /// Optional free-text plan label shown in the UI (e.g. "Max").
    #[serde(default)]
    pub plan_label: Option<String>,
}

/// UI-facing view of a token account — the secret is masked.
#[derive(Debug, Clone, Serialize)]
pub struct ClaudeTokenAccountInfo {
    pub id: String,
    pub name: String,
    pub created_at: DateTime<Utc>,
    pub expires_at: DateTime<Utc>,
    pub is_active: bool,
    /// Masked token for display, e.g. "sk-ant-…a1b2".
    pub token_masked: String,
    pub plan_label: Option<String>,
}

impl ClaudeTokenAccountInfo {
    pub fn from_account(account: &ClaudeTokenAccount, is_active: bool) -> Self {
        Self {
            id: account.id.clone(),
            name: account.name.clone(),
            created_at: account.created_at,
            expires_at: account.expires_at,
            is_active,
            token_masked: mask_token(&account.token),
            plan_label: account.plan_label.clone(),
        }
    }
}

/// An Anthropic-compatible gateway account (GLM via z.ai / OpenRouter / custom).
///
/// The key is STABLE (no rotation, no reuse detection) and is consumed only via
/// the `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN` (+ optional `ANTHROPIC_MODEL`)
/// environment variables, so Claude Code routes to the gateway instead of
/// Anthropic. Switching between these never risks a session revoke.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GatewayAccount {
    pub id: String,
    pub name: String,
    /// Anthropic-compatible base URL, e.g. `https://api.z.ai/api/anthropic`.
    pub base_url: String,
    /// The API key sent as `ANTHROPIC_AUTH_TOKEN`.
    pub key: String,
    /// Optional model id pinned via `ANTHROPIC_MODEL`, e.g. `glm-5.2`.
    #[serde(default)]
    pub model: Option<String>,
    pub created_at: DateTime<Utc>,
}

/// UI-facing view of a gateway account — the key is masked.
#[derive(Debug, Clone, Serialize)]
pub struct GatewayAccountInfo {
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub model: Option<String>,
    pub key_masked: String,
    pub is_active: bool,
    pub created_at: DateTime<Utc>,
}

impl GatewayAccountInfo {
    pub fn from_account(account: &GatewayAccount, is_active: bool) -> Self {
        Self {
            id: account.id.clone(),
            name: account.name.clone(),
            base_url: account.base_url.clone(),
            model: account.model.clone(),
            key_masked: mask_token(&account.key),
            is_active,
            created_at: account.created_at,
        }
    }
}

/// Mask a secret token for display: keep a short prefix and the last 4 chars.
pub fn mask_token(token: &str) -> String {
    let trimmed = token.trim();
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 10 {
        return "•".repeat(chars.len().max(4));
    }
    let prefix: String = chars.iter().take(10).collect();
    let suffix: String = chars.iter().rev().take(4).collect::<Vec<_>>().into_iter().rev().collect();
    format!("{prefix}…{suffix}")
}

/// A stored account with all its metadata and credentials
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredAccount {
    /// Unique identifier (UUID)
    pub id: String,
    /// User-defined display name
    pub name: String,
    /// Email extracted from ID token (for ChatGPT auth)
    pub email: Option<String>,
    /// Plan type: free, plus, pro, team, business, enterprise, edu
    pub plan_type: Option<String>,
    /// Subscription expiration extracted from ChatGPT ID token, when available
    #[serde(default)]
    pub subscription_expires_at: Option<DateTime<Utc>>,
    /// Product/provider this account belongs to
    #[serde(default)]
    pub provider: AccountProvider,
    /// Authentication mode
    pub auth_mode: AuthMode,
    /// Authentication credentials
    pub auth_data: AuthData,
    /// When the account was added
    pub created_at: DateTime<Utc>,
    /// Last time this account was used
    #[serde(default)]
    pub last_used_at: Option<DateTime<Utc>>,
    /// Last successfully fetched usage snapshot for this account
    #[serde(default)]
    pub cached_usage: Option<UsageInfo>,
    /// When the cached usage snapshot was last updated
    #[serde(default)]
    pub cached_usage_updated_at: Option<DateTime<Utc>>,
    /// Fields from other app versions, kept verbatim (see `AccountsStore::extra`).
    #[serde(flatten)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

impl StoredAccount {
    pub(crate) const USAGE_FAILURE_KEY: &'static str = "usage_unavailable";
    pub(crate) const SIGN_IN_ISSUE_KEY: &'static str = "last_sign_in_issue";

    /// Create a new account with API key authentication
    pub fn new_api_key(name: String, api_key: String) -> Self {
        Self {
            id: Uuid::new_v4().to_string(),
            name,
            email: None,
            plan_type: None,
            subscription_expires_at: None,
            provider: AccountProvider::Codex,
            auth_mode: AuthMode::ApiKey,
            auth_data: AuthData::ApiKey { key: api_key },
            created_at: Utc::now(),
            last_used_at: None,
            cached_usage: None,
            cached_usage_updated_at: None,
            extra: serde_json::Map::new(),
        }
    }

    /// Create a new account with ChatGPT OAuth authentication
    pub fn new_chatgpt(
        name: String,
        email: Option<String>,
        plan_type: Option<String>,
        subscription_expires_at: Option<DateTime<Utc>>,
        id_token: String,
        access_token: String,
        refresh_token: String,
        account_id: Option<String>,
    ) -> Self {
        Self {
            id: Uuid::new_v4().to_string(),
            name,
            email,
            plan_type,
            subscription_expires_at,
            provider: AccountProvider::Codex,
            auth_mode: AuthMode::ChatGPT,
            auth_data: AuthData::ChatGPT {
                id_token,
                access_token,
                refresh_token,
                account_id,
            },
            created_at: Utc::now(),
            last_used_at: None,
            cached_usage: None,
            cached_usage_updated_at: None,
            extra: serde_json::Map::new(),
        }
    }

    /// Create a new account backed by Claude Code credentials.
    pub fn new_claude(name: String, credentials: ClaudeCredentialsFile) -> Self {
        let plan_type = credentials.claude_ai_oauth.subscription_type.clone();
        Self {
            id: Uuid::new_v4().to_string(),
            name,
            email: None,
            plan_type,
            subscription_expires_at: None,
            provider: AccountProvider::Claude,
            auth_mode: AuthMode::ClaudeOAuth,
            auth_data: AuthData::ClaudeOAuth {
                access_token: credentials.claude_ai_oauth.access_token,
                refresh_token: credentials.claude_ai_oauth.refresh_token,
                expires_at: credentials.claude_ai_oauth.expires_at,
                scopes: credentials.claude_ai_oauth.scopes,
                subscription_type: credentials.claude_ai_oauth.subscription_type,
                rate_limit_tier: credentials.claude_ai_oauth.rate_limit_tier,
                organization_uuid: credentials.organization_uuid,
            },
            created_at: Utc::now(),
            last_used_at: None,
            cached_usage: None,
            cached_usage_updated_at: None,
            extra: serde_json::Map::new(),
        }
    }

    /// Whether the live ~/.claude/.credentials.json plausibly belongs to this
    /// stored Claude account when refresh tokens no longer match (rotation).
    /// Verified by organization UUID when both sides have one; a missing stored
    /// UUID is unverifiable-but-allowed (it gets filled on the next sync).
    pub fn claude_org_matches(&self, file: &ClaudeCredentialsFile) -> bool {
        match &self.auth_data {
            AuthData::ClaudeOAuth {
                organization_uuid, ..
            } => match (organization_uuid, &file.organization_uuid) {
                (Some(stored), Some(live)) => stored == live,
                (Some(_), None) => false,
                (None, _) => true,
            },
            _ => false,
        }
    }

    /// Sync this Claude account's tokens and metadata from a live credentials
    /// file. Returns true when anything changed. No-op for non-Claude accounts
    /// and for files with empty tokens.
    pub fn sync_claude_credentials(&mut self, file: &ClaudeCredentialsFile) -> bool {
        let oauth = &file.claude_ai_oauth;
        if oauth.access_token.trim().is_empty() || oauth.refresh_token.trim().is_empty() {
            return false;
        }

        let mut changed = false;

        if let AuthData::ClaudeOAuth {
            access_token,
            refresh_token,
            expires_at,
            scopes,
            subscription_type,
            rate_limit_tier,
            organization_uuid,
        } = &mut self.auth_data
        {
            if *access_token != oauth.access_token {
                *access_token = oauth.access_token.clone();
                changed = true;
            }
            if *refresh_token != oauth.refresh_token {
                *refresh_token = oauth.refresh_token.clone();
                changed = true;
            }
            if *expires_at != oauth.expires_at {
                *expires_at = oauth.expires_at;
                changed = true;
            }
            if *scopes != oauth.scopes {
                *scopes = oauth.scopes.clone();
                changed = true;
            }
            // Metadata: only overwrite known values, never erase them with None.
            if oauth.subscription_type.is_some() && *subscription_type != oauth.subscription_type {
                *subscription_type = oauth.subscription_type.clone();
                changed = true;
            }
            if oauth.rate_limit_tier.is_some() && *rate_limit_tier != oauth.rate_limit_tier {
                *rate_limit_tier = oauth.rate_limit_tier.clone();
                changed = true;
            }
            if file.organization_uuid.is_some() && *organization_uuid != file.organization_uuid {
                *organization_uuid = file.organization_uuid.clone();
                changed = true;
            }
        } else {
            return false;
        }

        if oauth.subscription_type.is_some() && self.plan_type != oauth.subscription_type {
            self.plan_type = oauth.subscription_type.clone();
            changed = true;
        }

        changed
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AccountProvider {
    Codex,
    Claude,
}

impl Default for AccountProvider {
    fn default() -> Self {
        Self::Codex
    }
}

/// Authentication mode
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AuthMode {
    /// Using an OpenAI API key
    ApiKey,
    /// Using ChatGPT OAuth tokens
    #[serde(rename = "chat_g_p_t")]
    ChatGPT,
    /// Using Claude OAuth credentials
    #[serde(rename = "claude_oauth")]
    ClaudeOAuth,
}

/// Authentication data (credentials)
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AuthData {
    /// API key authentication
    ApiKey {
        /// The API key
        key: String,
    },
    /// ChatGPT OAuth authentication
    ChatGPT {
        /// JWT ID token containing user info
        id_token: String,
        /// Access token for API calls
        access_token: String,
        /// Refresh token for token renewal
        refresh_token: String,
        /// ChatGPT account ID
        account_id: Option<String>,
    },
    #[serde(rename = "claude_oauth")]
    ClaudeOAuth {
        access_token: String,
        refresh_token: String,
        expires_at: i64,
        #[serde(default)]
        scopes: Vec<String>,
        subscription_type: Option<String>,
        rate_limit_tier: Option<String>,
        organization_uuid: Option<String>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeCredentialsFile {
    #[serde(rename = "claudeAiOauth")]
    pub claude_ai_oauth: ClaudeAiOauthCredentials,
    pub organization_uuid: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeAiOauthCredentials {
    pub access_token: String,
    pub refresh_token: String,
    pub expires_at: i64,
    #[serde(default)]
    pub scopes: Vec<String>,
    pub subscription_type: Option<String>,
    pub rate_limit_tier: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct ChatGptIdTokenClaims {
    pub email: Option<String>,
    pub plan_type: Option<String>,
    pub account_id: Option<String>,
    pub subscription_expires_at: Option<DateTime<Utc>>,
}

pub fn parse_chatgpt_id_token_claims(id_token: &str) -> ChatGptIdTokenClaims {
    let parts: Vec<&str> = id_token.split('.').collect();
    if parts.len() != 3 {
        return ChatGptIdTokenClaims::default();
    }

    let payload = match base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(parts[1]) {
        Ok(bytes) => bytes,
        Err(_) => return ChatGptIdTokenClaims::default(),
    };

    let json: serde_json::Value = match serde_json::from_slice(&payload) {
        Ok(value) => value,
        Err(_) => return ChatGptIdTokenClaims::default(),
    };

    let auth_claims = json.get("https://api.openai.com/auth");

    ChatGptIdTokenClaims {
        email: json.get("email").and_then(|v| v.as_str()).map(String::from),
        plan_type: auth_claims
            .and_then(|auth| auth.get("chatgpt_plan_type"))
            .and_then(|v| v.as_str())
            .map(String::from),
        account_id: auth_claims
            .and_then(|auth| auth.get("chatgpt_account_id"))
            .and_then(|v| v.as_str())
            .map(String::from),
        subscription_expires_at: auth_claims
            .and_then(|auth| auth.get("chatgpt_subscription_active_until"))
            .and_then(|v| v.as_str())
            .and_then(|value| DateTime::parse_from_rfc3339(value).ok())
            .map(|value| value.with_timezone(&Utc)),
    }
}

// ============================================================================
// Types for Codex's auth.json format (for compatibility)
// ============================================================================

/// The official Codex auth.json format
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuthDotJson {
    /// OpenAI API key (for API key auth mode)
    #[serde(rename = "OPENAI_API_KEY", skip_serializing_if = "Option::is_none")]
    pub openai_api_key: Option<String>,
    /// OAuth tokens (for ChatGPT auth mode)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tokens: Option<TokenData>,
    /// Last token refresh timestamp
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_refresh: Option<DateTime<Utc>>,
}

/// Token data stored in auth.json
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TokenData {
    /// JWT ID token
    pub id_token: String,
    /// Access token
    pub access_token: String,
    /// Refresh token
    pub refresh_token: String,
    /// Account ID
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
}

// ============================================================================
// Types for frontend communication
// ============================================================================

/// Account info sent to the frontend (without sensitive data)
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountInfo {
    pub id: String,
    pub name: String,
    pub email: Option<String>,
    pub plan_type: Option<String>,
    pub subscription_expires_at: Option<DateTime<Utc>>,
    pub auth_token_expires_at: Option<DateTime<Utc>>,
    pub provider: AccountProvider,
    pub auth_mode: AuthMode,
    pub claude_subscription_type: Option<String>,
    pub claude_rate_limit_tier: Option<String>,
    pub claude_organization_uuid: Option<String>,
    pub is_active: bool,
    pub created_at: DateTime<Utc>,
    pub last_used_at: Option<DateTime<Utc>>,
    pub cached_usage: Option<UsageInfo>,
    pub cached_usage_updated_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub last_sign_in_issue: Option<String>,
    /// Mailbox that receives this account's login codes (password never leaves the backend).
    pub mail_address: Option<String>,
    /// The account's own password is saved (used by automatic re-login).
    pub has_login_password: bool,
    /// A two-step (TOTP) setup key is saved; the key itself never leaves the backend.
    pub has_totp_secret: bool,
    /// OpenAI reported the account deleted or deactivated.
    pub deactivated: bool,
}

impl AccountInfo {
    pub fn from_stored(
        account: &StoredAccount,
        active_id: Option<&str>,
        active_claude_id: Option<&str>,
    ) -> Self {
        let fallback_subscription_expires_at = match &account.auth_data {
            AuthData::ChatGPT { id_token, .. } => {
                parse_chatgpt_id_token_claims(id_token).subscription_expires_at
            }
            AuthData::ApiKey { .. } | AuthData::ClaudeOAuth { .. } => None,
        };

        Self {
            id: account.id.clone(),
            name: account.name.clone(),
            email: account.email.clone(),
            plan_type: account.plan_type.clone(),
            subscription_expires_at: account
                .subscription_expires_at
                .clone()
                .or(fallback_subscription_expires_at),
            auth_token_expires_at: match &account.auth_data {
                AuthData::ChatGPT { access_token, .. } => parse_jwt_expiry(access_token),
                AuthData::ClaudeOAuth { expires_at, .. } => parse_claude_expiry(*expires_at),
                AuthData::ApiKey { .. } => None,
            },
            provider: account.provider,
            auth_mode: account.auth_mode,
            is_active: match account.provider {
                AccountProvider::Codex => active_id == Some(&account.id),
                AccountProvider::Claude => active_claude_id == Some(&account.id),
            },
            claude_subscription_type: match &account.auth_data {
                AuthData::ClaudeOAuth {
                    subscription_type, ..
                } => subscription_type.clone(),
                _ => None,
            },
            claude_rate_limit_tier: match &account.auth_data {
                AuthData::ClaudeOAuth {
                    rate_limit_tier, ..
                } => rate_limit_tier.clone(),
                _ => None,
            },
            claude_organization_uuid: match &account.auth_data {
                AuthData::ClaudeOAuth {
                    organization_uuid, ..
                } => organization_uuid.clone(),
                _ => None,
            },
            created_at: account.created_at,
            last_used_at: account.last_used_at,
            cached_usage: if account.extra.contains_key(StoredAccount::USAGE_FAILURE_KEY) {
                Some(UsageInfo::error(account.id.clone(), "Usage unavailable".into()))
            } else {
                account.cached_usage.clone()
            },
            cached_usage_updated_at: account.cached_usage_updated_at,
            last_sign_in_issue: account.extra.get(StoredAccount::SIGN_IN_ISSUE_KEY)
                .and_then(|value| value.as_str()).map(str::to_owned),
            mail_address: account
                .extra
                .get("mail_login")
                .and_then(|m| m.get("address"))
                .and_then(|v| v.as_str())
                .map(str::to_string),
            deactivated: account.extra.contains_key("deactivated_at"),
            has_login_password: account.extra.get("login_password").and_then(|v| v.as_str()).map_or(false, |p| !p.is_empty()),
            has_totp_secret: account.extra.get(crate::totp::KEY).and_then(|v| v.as_str()).map_or(false, |p| !p.is_empty()),
        }
    }
}

pub fn parse_jwt_expiry(token: &str) -> Option<DateTime<Utc>> {
    let parts: Vec<&str> = token.split('.').collect();
    if parts.len() != 3 {
        return None;
    }

    let payload = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(parts[1])
        .ok()?;
    let json: serde_json::Value = serde_json::from_slice(&payload).ok()?;
    let exp = json.get("exp").and_then(|value| value.as_i64())?;
    Utc.timestamp_opt(exp, 0).single()
}

pub fn parse_claude_expiry(expires_at: i64) -> Option<DateTime<Utc>> {
    if expires_at <= 0 {
        return None;
    }

    let seconds = if expires_at > 10_000_000_000 {
        expires_at / 1000
    } else {
        expires_at
    };
    Utc.timestamp_opt(seconds, 0).single()
}

/// Usage information for an account
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct UsageInfo {
    /// Account ID
    pub account_id: String,
    /// Plan type
    pub plan_type: Option<String>,
    /// Primary rate limit window usage (percentage 0-100)
    pub primary_used_percent: Option<f64>,
    /// Primary window duration in minutes
    pub primary_window_minutes: Option<i64>,
    /// Primary window reset timestamp (unix seconds)
    pub primary_resets_at: Option<i64>,
    /// Secondary rate limit window usage (percentage 0-100)
    pub secondary_used_percent: Option<f64>,
    /// Secondary window duration in minutes
    pub secondary_window_minutes: Option<i64>,
    /// Secondary window reset timestamp (unix seconds)
    pub secondary_resets_at: Option<i64>,
    /// Whether the account has credits
    pub has_credits: Option<bool>,
    /// Whether credits are unlimited
    pub unlimited_credits: Option<bool>,
    /// Credit balance string (e.g., "$10.50")
    pub credits_balance: Option<String>,
    /// Error message if usage fetch failed
    pub error: Option<String>,
    /// True when the failure is a transient rate limit (HTTP 429) — the UI
    /// should keep showing the last known data with a warning, not an error.
    #[serde(default)]
    pub rate_limited: Option<bool>,
    /// Machine-readable cause, so the UI can say what actually happened instead
    /// of printing a raw "API error: 403 Forbidden". One of: `auth_revoked`,
    /// `auth_expired`, `forbidden`, `server`, `http`, `rate_limited`.
    #[serde(default)]
    pub error_kind: Option<String>,
    /// True when these numbers are a replayed snapshot because the live request
    /// was refused — we asked and were turned away. Distinct from an error: the
    /// figures are real, just old, and the UI must say so rather than pretend the
    /// account is healthy.
    #[serde(default)]
    pub from_cache: Option<bool>,
    /// "Limit resets" the account can still spend (`rate_limit_reset_credits.available_count`).
    #[serde(default)]
    pub reset_credits: Option<i64>,
    /// How many of them would apply right now (0 while no limit is exhausted).
    #[serde(default)]
    pub reset_credits_applicable: Option<i64>,
}

impl UsageInfo {
    pub fn error(account_id: String, error: String) -> Self {
        Self {
            account_id,
            plan_type: None,
            primary_used_percent: None,
            primary_window_minutes: None,
            primary_resets_at: None,
            secondary_used_percent: None,
            secondary_window_minutes: None,
            secondary_resets_at: None,
            has_credits: None,
            unlimited_credits: None,
            credits_balance: None,
            error: Some(error),
            rate_limited: None,
            error_kind: None,
            from_cache: None,
            reset_credits: None,
            reset_credits_applicable: None,
        }
    }

    pub fn rate_limited(account_id: String, retry_in_seconds: i64) -> Self {
        let mut info = Self::error(
            account_id,
            format!("Rate limited (429), retrying in ~{retry_in_seconds}s"),
        );
        info.rate_limited = Some(true);
        info.error_kind = Some("rate_limited".to_string());
        info
    }

    /// A neutral, data-less snapshot — no usage values and no error. Used for a
    /// parked (inactive) account that has never been fetched, so the UI shows an
    /// empty bar instead of an error state.
    pub fn empty(account_id: String) -> Self {
        Self {
            account_id,
            plan_type: None,
            primary_used_percent: None,
            primary_window_minutes: None,
            primary_resets_at: None,
            secondary_used_percent: None,
            secondary_window_minutes: None,
            secondary_resets_at: None,
            has_credits: None,
            unlimited_credits: None,
            credits_balance: None,
            error: None,
            rate_limited: None,
            error_kind: None,
            from_cache: None,
            reset_credits: None,
            reset_credits_applicable: None,
        }
    }
}

/// Warm-up execution summary across accounts
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WarmupSummary {
    /// Number of accounts that were targeted
    pub total_accounts: usize,
    /// Number of accounts whose warm-up request succeeded
    pub warmed_accounts: usize,
    /// Account IDs whose warm-up request failed
    pub failed_account_ids: Vec<String>,
}

/// Import summary for account config import operations.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportAccountsSummary {
    /// Number of accounts found in the imported payload.
    pub total_in_payload: usize,
    /// Number of accounts actually imported.
    pub imported_count: usize,
    /// Number of accounts skipped because they already exist.
    pub skipped_count: usize,
}

/// OAuth login information returned to frontend
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OAuthLoginInfo {
    /// The authorization URL to open in browser
    pub auth_url: String,
    /// The local callback port
    pub callback_port: u16,
    pub expires_at_ms: i64,
}

// ============================================================================
// API Response types (from Codex backend)
// ============================================================================

/// Rate limit status from API
#[derive(Debug, Clone, Deserialize)]
pub struct RateLimitStatusPayload {
    pub plan_type: String,
    #[serde(default)]
    pub rate_limit: Option<RateLimitDetails>,
    #[serde(default)]
    pub credits: Option<CreditStatusDetails>,
    #[serde(default)]
    pub rate_limit_reset_credits: Option<ResetCreditsDetails>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ResetCreditsDetails {
    #[serde(default)]
    pub available_count: Option<i64>,
    #[serde(default)]
    pub applicable_available_count: Option<i64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RateLimitDetails {
    pub primary_window: Option<RateLimitWindow>,
    pub secondary_window: Option<RateLimitWindow>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RateLimitWindow {
    pub used_percent: f64,
    pub limit_window_seconds: Option<i32>,
    pub reset_at: Option<i64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CreditStatusDetails {
    pub has_credits: bool,
    pub unlimited: bool,
    #[serde(default)]
    pub balance: Option<String>,
}

/// The store must load, and save back unchanged, whatever version wrote it —
/// that is what makes "update from any version to the latest" safe for data.
#[cfg(test)]
mod store_compat_tests {
    use super::AccountsStore;
    use serde_json::{json, Value};

    fn round_trip(input: &Value) -> Value {
        let store: AccountsStore = serde_json::from_value(input.clone())
            .unwrap_or_else(|e| panic!("store failed to load: {e}\n{input:#}"));
        serde_json::to_value(&store).unwrap()
    }

    /// Every key in `input` must survive with the same value.
    fn assert_nothing_lost(input: &Value, output: &Value, path: &str) {
        match (input, output) {
            (Value::Object(a), Value::Object(b)) => {
                for (k, v) in a {
                    let p = format!("{path}.{k}");
                    // `null` and an absent optional field mean the same thing.
                    if v.is_null() && b.get(k).map_or(true, Value::is_null) {
                        continue;
                    }
                    let got = b.get(k).unwrap_or_else(|| panic!("lost field {p}"));
                    assert_nothing_lost(v, got, &p);
                }
            }
            (Value::Array(a), Value::Array(b)) => {
                assert_eq!(a.len(), b.len(), "array length changed at {path}");
                for (i, (x, y)) in a.iter().zip(b).enumerate() {
                    assert_nothing_lost(x, y, &format!("{path}[{i}]"));
                }
            }
            (a, b) => assert_eq!(a, b, "value changed at {path}"),
        }
    }

    fn codex_account(id: &str) -> Value {
        json!({
            "id": id, "name": format!("acc-{id}"), "email": "a@example.com", "plan_type": "plus",
            "auth_mode": "chat_g_p_t",
            "auth_data": {"type": "chat_g_p_t", "id_token": "h.e.s", "access_token": "at", "refresh_token": "rt", "account_id": "acc"},
            "created_at": "2025-01-01T00:00:00Z"
        })
    }

    #[test]
    fn loads_a_minimal_early_0_2_store() {
        // Shape written by the oldest builds: no provider, no Claude, no extras.
        let input = json!({"version": 1, "accounts": [codex_account("1")], "active_account_id": "1"});
        let out = round_trip(&input);
        assert_nothing_lost(&input, &out, "$");
        assert_eq!(out["accounts"][0]["provider"], "codex");
    }

    #[test]
    fn keeps_claude_tokens_and_gateways_from_0_3_9() {
        let input = json!({
            "version": 1, "accounts": [codex_account("1")], "active_account_id": "1",
            "active_claude_account_id": null, "masked_account_ids": ["1"],
            "claude_token_accounts": [{"id": "t1", "name": "cli", "token": "sk-ant-oat01-x",
                "created_at": "2026-01-01T00:00:00Z", "expires_at": "2027-01-01T00:00:00Z", "plan_label": "Max"}],
            "active_claude_token_id": "t1",
            "gateway_accounts": [{"id": "g1", "name": "glm", "base_url": "https://api.z.ai/api/anthropic",
                "key": "k", "model": "glm-5.2", "created_at": "2026-01-01T00:00:00Z"}],
            "active_gateway_id": "g1",
            "zcode_accounts": [], "active_zcode_account_id": null
        });
        assert_nothing_lost(&input, &round_trip(&input), "$");
    }

    #[test]
    fn keeps_fields_written_by_a_newer_version() {
        // A downgrade (or an older build reading a newer store) must not drop
        // data it does not understand — neither on the store nor on an account.
        let mut acc = codex_account("1");
        acc["some_future_flag"] = json!({"nested": [1, 2, 3]});
        let input = json!({
            "version": 9, "accounts": [acc], "active_account_id": "1",
            "a_feature_from_the_future": [{"id": "x", "secret": "keep me"}]
        });
        assert_nothing_lost(&input, &round_trip(&input), "$");
    }

    #[test]
    fn saving_twice_is_stable() {
        let input = json!({"version": 1, "accounts": [codex_account("1")], "active_account_id": "1", "x": 1});
        let once = round_trip(&input);
        assert_eq!(once, round_trip(&once));
    }
}

#[cfg(test)]
mod tests {
    use super::{
        parse_chatgpt_id_token_claims, parse_claude_expiry, AccountProvider, ClaudeCredentialsFile,
        StoredAccount,
    };
    use base64::Engine;

    #[test]
    fn parses_subscription_expiry_from_realistic_id_token_claims() {
        let payload = r#"{"email":"user@example.com","https://api.openai.com/auth":{"chatgpt_plan_type":"plus","chatgpt_account_id":"acc_123","chatgpt_subscription_active_until":"2026-04-23T05:03:38+00:00"}}"#;
        let encoded = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(payload);
        let token = format!("header.{encoded}.signature");

        let claims = parse_chatgpt_id_token_claims(&token);

        assert_eq!(claims.email.as_deref(), Some("user@example.com"));
        assert_eq!(claims.plan_type.as_deref(), Some("plus"));
        assert_eq!(claims.account_id.as_deref(), Some("acc_123"));
        assert_eq!(
            claims
                .subscription_expires_at
                .map(|value| value.to_rfc3339()),
            Some("2026-04-23T05:03:38+00:00".to_string())
        );
    }

    #[test]
    fn parses_claude_credentials_shape() {
        let payload = r#"{
            "claudeAiOauth": {
                "accessToken": "access",
                "refreshToken": "refresh",
                "expiresAt": 1893456000000,
                "scopes": ["user:inference"],
                "subscriptionType": "pro",
                "rateLimitTier": "tier_1"
            },
            "organizationUuid": "org_123"
        }"#;

        let credentials: ClaudeCredentialsFile = serde_json::from_str(payload).unwrap();

        assert_eq!(credentials.claude_ai_oauth.access_token, "access");
        assert_eq!(credentials.claude_ai_oauth.refresh_token, "refresh");
        assert_eq!(credentials.claude_ai_oauth.expires_at, 1893456000000);
        assert_eq!(
            credentials.claude_ai_oauth.subscription_type.as_deref(),
            Some("pro")
        );
        assert_eq!(
            credentials.claude_ai_oauth.rate_limit_tier.as_deref(),
            Some("tier_1")
        );
        assert_eq!(credentials.organization_uuid.as_deref(), Some("org_123"));
    }

    #[test]
    fn parses_claude_expiry_seconds_and_milliseconds() {
        assert_eq!(
            parse_claude_expiry(1893456000).map(|value| value.to_rfc3339()),
            Some("2030-01-01T00:00:00+00:00".to_string())
        );
        assert_eq!(
            parse_claude_expiry(1893456000000).map(|value| value.to_rfc3339()),
            Some("2030-01-01T00:00:00+00:00".to_string())
        );
    }

    #[test]
    fn old_accounts_without_provider_default_to_codex() {
        let payload = r#"{
            "id": "legacy",
            "name": "Legacy account",
            "email": null,
            "plan_type": null,
            "subscription_expires_at": null,
            "auth_mode": "api_key",
            "auth_data": {
                "type": "api_key",
                "key": "sk-test"
            },
            "created_at": "2026-01-01T00:00:00Z",
            "last_used_at": null,
            "cached_usage": null,
            "cached_usage_updated_at": null
        }"#;

        let account: StoredAccount = serde_json::from_str(payload).unwrap();

        assert_eq!(account.provider, AccountProvider::Codex);
    }
}

/// What ZCode itself knows about the signed-in Z.ai plan: which plans are
/// active, when they end, and how many model tokens are left on each.
///
/// ZCode encrypts `credentials.json` with a device-bound key, so the switcher
/// cannot call the billing API on a snapshot's behalf. It reads the numbers
/// ZCode already fetched instead, which also means a parked snapshot honestly
/// shows the figures from the moment it was captured.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct ZcodePlanInfo {
    #[serde(default)]
    pub email: Option<String>,
    #[serde(default)]
    pub plans: Vec<ZcodePlanEntry>,
    #[serde(default)]
    pub balances: Vec<ZcodeBalance>,
    pub captured_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ZcodePlanEntry {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub status: String,
    /// Unix seconds; the plan's end of validity.
    #[serde(default)]
    pub ends_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ZcodeBalance {
    /// Model the quota applies to, e.g. "GLM-5.3-Flash".
    #[serde(default)]
    pub show_name: String,
    #[serde(default)]
    pub total_units: Option<i64>,
    #[serde(default)]
    pub used_units: Option<i64>,
    #[serde(default)]
    pub remaining_units: Option<i64>,
}
