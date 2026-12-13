//! Desktop-only quota actions. Never expose these commands over LAN.
use crate::types::{AuthData, StoredAccount, UsageInfo};
use serde_json::{json, Value};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{ChildStdin, ChildStdout};

async fn selected(id: String, active: bool) -> Result<StoredAccount, String> {
    super::run_blocking(move || {
        let store = crate::auth::load_accounts().map_err(|_| "storage")?;
        if active && store.active_account_id.as_deref() != Some(&id) {
            return Err("inactive".into());
        }
        let account = store
            .accounts
            .into_iter()
            .find(|a| a.id == id)
            .ok_or("missing")?;
        if !matches!(account.auth_data, AuthData::ChatGPT { .. })
            || account.extra.contains_key(StoredAccount::SIGN_IN_ISSUE_KEY)
            || account
                .extra
                .contains_key(crate::api::usage::DEACTIVATED_KEY)
        {
            return Err("unavailable".into());
        }
        Ok(account)
    })
    .await
}

fn idle(u: &UsageInfo, now: i64, expected: i64) -> bool {
    let (minutes, used, at) = if u.primary_used_percent.is_some() {
        (
            u.primary_window_minutes,
            u.primary_used_percent,
            u.primary_resets_at,
        )
    } else {
        (
            u.secondary_window_minutes,
            u.secondary_used_percent,
            u.secondary_resets_at,
        )
    };
    matches!(expected, 300 | 10080 | 43200)
        && minutes == Some(expected)
        && u.error.is_none()
        && u.from_cache != Some(true)
        && u.rate_limited != Some(true)
        && used == Some(0.0)
        && at.is_some_and(|at| (at - now - expected * 60).abs() <= 30)
        && !u.secondary_used_percent.is_some_and(|v| v >= 100.0)
}

#[tauri::command]
pub async fn start_quota_window(account_id: String, minutes: i64) -> Result<bool, String> {
    let _guard = super::account::SWITCH_LOCK.try_lock().map_err(|_| "busy")?;
    let account = selected(account_id.clone(), false).await?;
    let current = crate::api::usage::get_account_usage(&account, false)
        .await
        .map_err(|_| "usage")?;
    if current.rate_limited == Some(true)
        || current.from_cache == Some(true)
        || current.error.is_some()
    {
        return Err("unavailable".into());
    }
    if !idle(&current, chrono::Utc::now().timestamp(), minutes) {
        return Ok(false);
    }
    let fresh = selected(account_id, false).await?;
    crate::api::usage::start_idle_window(&fresh)
        .await
        .map_err(|_| "rejected")?;
    Ok(true)
}

struct Rpc {
    stdin: ChildStdin,
    stdout: tokio::io::Lines<BufReader<ChildStdout>>,
}

impl Rpc {
    async fn send(&mut self, value: Value) -> anyhow::Result<()> {
        self.stdin
            .write_all(format!("{value}\n").as_bytes())
            .await?;
        self.stdin.flush().await?;
        Ok(())
    }

    async fn call(&mut self, id: u64, method: &str, params: Value) -> anyhow::Result<Value> {
        self.send(json!({"method":method, "id":id, "params":params}))
            .await?;
        while let Some(line) = self.stdout.next_line().await? {
            let msg: Value = serde_json::from_str(&line)?;
            if msg["id"] == id && msg.get("method").is_none() {
                anyhow::ensure!(msg.get("result").is_some(), "RPC rejected");
                return Ok(msg["result"].clone());
            }
        }
        anyhow::bail!("Codex exited")
    }
}

async fn redeem(
    executable: std::path::PathBuf,
    account: StoredAccount,
    key: String,
) -> anyhow::Result<String> {
    let AuthData::ChatGPT {
        account_id: Some(workspace),
        ..
    } = account.auth_data
    else {
        anyhow::bail!("Unknown workspace")
    };
    let mut command = tokio::process::Command::new(executable);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    let mut child = command
        .args(["app-server", "--listen", "stdio://"])
        .current_dir(crate::auth::get_codex_home()?)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()?;
    let mut rpc = Rpc {
        stdin: child.stdin.take().ok_or_else(|| anyhow::anyhow!("stdin"))?,
        stdout: BufReader::new(
            child
                .stdout
                .take()
                .ok_or_else(|| anyhow::anyhow!("stdout"))?,
        )
        .lines(),
    };
    rpc.call(
        1,
        "initialize",
        json!({
            "clientInfo":{"name":"switcher_preview","version":"0.3.29"},
            "capabilities":{"experimentalApi":true}
        }),
    )
    .await?;
    rpc.send(json!({"method":"initialized"})).await?;
    let identity = rpc
        .call(2, "account/read", json!({"refreshToken":false}))
        .await?;
    let limits = rpc.call(3, "account/rateLimits/read", json!({})).await?;
    let email = account.email.as_deref().filter(|v| !v.is_empty());
    if workspace.is_empty()
        || limits["accountId"].as_str() != Some(workspace.as_str())
        || email.is_none()
        || identity["account"]["email"].as_str() != email
    {
        return Ok("inactive".into());
    }
    if limits["rateLimitResetCredits"]["availableCount"]
        .as_u64()
        .unwrap_or(0)
        == 0
    {
        return Ok("noCredit".into());
    }
    // Only redeem an earned credit. No purchase or checkout operation.
    let result = rpc
        .call(
            4,
            "account/rateLimitResetCredit/consume",
            json!({"idempotencyKey":key}),
        )
        .await?;
    let outcome = result["outcome"].as_str().unwrap_or("unknown").to_owned();
    drop(rpc);
    let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
    Ok(outcome)
}

#[tauri::command]
pub async fn redeem_quota_reset(account_id: String, request_id: String) -> Result<String, String> {
    let key = uuid::Uuid::parse_str(&request_id)
        .map_err(|_| "invalid")?
        .to_string();
    let _guard = super::account::SWITCH_LOCK.try_lock().map_err(|_| "busy")?;
    let account = selected(account_id, true).await?;
    #[cfg(windows)]
    let executable =
        super::run_blocking(|| super::process::running_codex_cli().ok_or("cli".to_owned())).await?;
    #[cfg(not(windows))]
    let executable = std::path::PathBuf::from("codex");
    tokio::time::timeout(Duration::from_secs(35), redeem(executable, account, key))
        .await
        .map_err(|_| "unknown")?
        .map_err(|_| "unknown".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    // A displayed 100% is insufficient to start a billable request.
    #[test]
    fn only_matching_full_idle_windows_can_warm_up() {
        let mut u = UsageInfo::empty("fixture".into());
        u.primary_window_minutes = Some(300);
        u.primary_used_percent = Some(0.0);
        u.primary_resets_at = Some(18003);
        assert!(idle(&u, 0, 300));
        assert!(!idle(&u, 600, 300));
        u.secondary_used_percent = Some(100.0);
        assert!(!idle(&u, 0, 300));
        u.secondary_used_percent = None;
        u.primary_used_percent = Some(0.1);
        assert!(!idle(&u, 0, 300));
        u.primary_used_percent = Some(0.0);
        u.primary_window_minutes = Some(10080);
        assert!(!idle(&u, 0, 300));
        for minutes in [10080, 43200] {
            u.primary_window_minutes = Some(minutes);
            u.primary_resets_at = Some(minutes * 60 + 2);
            assert!(idle(&u, 0, minutes));
            assert!(!idle(&u, 0, 300));
            assert!(!idle(&u, 120, minutes));
        }
    }
}
