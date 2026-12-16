//! References to native client accounts. Never read or duplicate credential values.
use crate::auth::{load_accounts, with_store};
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::time::Duration;

const LINKS: &str = "linked_accounts_v1";

#[derive(Serialize, Deserialize, Clone)]
pub struct Link {
    id: String,
    service: String,
    name: String,
    #[serde(default)]
    last_active: Option<i64>,
    #[serde(default)]
    email: Option<String>,
    #[serde(skip)]
    active: bool,
}

fn saved(store: &crate::types::AccountsStore) -> anyhow::Result<Vec<Link>> {
    match store.extra.get(LINKS) {
        Some(v) => Ok(serde_json::from_value(v.clone())?),
        None => Ok(vec![]),
    }
}

fn read_logins(db: &Connection) -> anyhow::Result<Vec<Link>> {
    let mut statement=db.prepare("SELECT id, integration_id, coalesce(label,''), coalesce(active,0) FROM credential ORDER BY active DESC, integration_id, id")?;
    let rows = statement.query_map([], |row| {
        let id: String = row.get(0)?;
        let integration: String = row.get(1)?;
        let label: String = row.get(2)?;
        Ok(Link {
            id: format!("oc:{id}"),
            email: label
                .split_whitespace()
                .map(|s| s.trim_matches(['<', '>', '(', ')']))
                .find(|s| s.contains('@') && s.contains('.'))
                .map(str::to_owned),
            name: if label.trim().is_empty() {
                integration.clone()
            } else {
                label
            },
            service: integration,
            active: row.get(3)?,
            last_active: None,
        })
    })?;
    let mut links = rows.collect::<Result<Vec<_>, _>>()?;
    // Match an account by ID only. The active workspace alone is ambiguous.
    if let Ok(mut emails) = db.prepare("SELECT email FROM account WHERE id=?1") {
        for link in &mut links {
            if link.service == "opencode" && link.email.is_none() {
                link.email = emails
                    .query_row([&link.id[3..]], |r| r.get::<_, String>(0))
                    .ok()
                    .filter(|s| s.contains('@'));
            }
        }
    }
    Ok(links)
}

fn current() -> anyhow::Result<Vec<Link>> {
    let mut rows = opencode()?;
    for (key, name) in [
        ("GEMINI_API_KEY", "Gemini"),
        ("QODER_PERSONAL_ACCESS_TOKEN", "Qoder"),
    ] {
        if std::env::var_os(key).is_some_and(|v| !v.is_empty()) {
            rows.push(Link {
                id: format!("env:{key}"),
                name: name.into(),
                service: name.into(),
                email: None,
                active: false,
                last_active: None,
            });
        }
    }
    Ok(rows)
}

fn opencode() -> anyhow::Result<Vec<Link>> {
    let Some(home) = dirs::home_dir() else {
        return Ok(vec![]);
    };
    let path = std::env::var_os("XDG_DATA_HOME")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| home.join(".local/share"))
        .join("opencode/opencode.db");
    if !path.is_file() {
        return Ok(vec![]);
    }
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    db.busy_timeout(Duration::from_millis(450))?;
    read_logins(&db)
}

fn merge(mut links: Vec<Link>, live: Vec<Link>) -> Vec<serde_json::Value> {
    let mut out = vec![];
    for a in live {
        let old = links
            .iter()
            .position(|v| v.id == a.id && v.service == a.service)
            .map(|i| links.remove(i));
        out.push(
            serde_json::json!({"id":a.id,"integration":a.service,"name":a.name,"email":a.email.as_ref().or_else(||old.as_ref()?.email.as_ref()),"is_active":a.active,
            "saved":old.is_some(),"available":true,"last_active":old.and_then(|v|v.last_active)}),
        );
    }
    for a in links {
        out.push(
            serde_json::json!({"id":a.id,"integration":a.service,"name":a.name,"email":a.email,"is_active":false,
            "saved":true,"available":false,"last_active":a.last_active}),
        );
    }
    out
}

#[tauri::command]
pub async fn list_linked_accounts() -> Result<Vec<serde_json::Value>, String> {
    super::run_blocking(|| {
        let live = current().map_err(|_| "OpenCode database unavailable")?;
        with_store(|store| {
            let mut links = saved(store)?;
            let mut changed = false;
            for a in &mut links {
                let active = live
                    .iter()
                    .any(|b| b.active && a.id == b.id && a.service == b.service);
                if active && a.last_active.is_none() {
                    a.last_active = Some(chrono::Utc::now().timestamp());
                    changed = true;
                }
            }
            if changed {
                store
                    .extra
                    .insert(LINKS.into(), serde_json::to_value(&links)?);
            }
            Ok((merge(links, live), changed))
        })
        .map_err(|_| "Account list unavailable".into())
    })
    .await
}

#[tauri::command]
pub async fn set_account_link(id: String, save: bool) -> Result<(), String> {
    super::run_blocking(move || {
        let login = if save {
            Some(
                current()
                    .map_err(|_| "OpenCode unavailable")?
                    .into_iter()
                    .find(|v| v.id == id)
                    .ok_or("Sign-in changed")?,
            )
        } else {
            None
        };
        with_store(|store| {
            let mut links = saved(store)?;
            if let Some(mut item) = login {
                if links.iter().any(|v| v.id == id) {
                    return Ok(((), false));
                }
                if item.active {
                    item.last_active = Some(chrono::Utc::now().timestamp());
                }
                links.push(item);
            } else {
                crate::backups::before_delete(store, LINKS, &id)?;
                links.retain(|v| v.id != id);
                if let Some(map) = store
                    .extra
                    .get_mut("other_usage_v1")
                    .and_then(serde_json::Value::as_object_mut)
                {
                    map.remove(&id);
                }
            }
            store
                .extra
                .insert(LINKS.into(), serde_json::to_value(links)?);
            Ok(((), true))
        })
        .map_err(|_| "Account storage unavailable".into())
    })
    .await
}

#[tauri::command]
pub async fn switch_opencode_login(id: String) -> Result<(), String> {
    let _guard = super::account::SWITCH_LOCK.try_lock().map_err(|_| "busy")?;
    let login = super::run_blocking(move || {
        let links = load_accounts()
            .and_then(|s| saved(&s))
            .map_err(|_| "storage")?;
        let login = current()
            .map_err(|_| "OpenCode unavailable")?
            .into_iter()
            .find(|v| {
                v.id == id
                    && !v.active
                    && links.iter().any(|a| a.id == v.id && a.service == v.service)
            })
            .ok_or("Sign-in changed")?;
        Ok(login)
    })
    .await?;
    let native = login.id.strip_prefix("oc:").ok_or("invalid")?;
    if [native, login.service.as_str()].iter().any(|s| {
        s.is_empty()
            || s.starts_with('-')
            || !s
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
    }) {
        return Err("invalid".into());
    }
    use std::process::Stdio;
    let mut cmd = tokio::process::Command::from(super::profiles::client("opencode"));
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    cmd.args(["auth", "switch", &login.service, native])
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let status = tokio::time::timeout(Duration::from_secs(20), cmd.status())
        .await
        .map_err(|_| "Timeout")?
        .map_err(|_| "OpenCode unavailable")?;
    if !status.success() {
        return Err("OpenCode declined switch".into());
    }
    super::run_blocking(move || {
        if current()
            .map_err(|_| "OpenCode unavailable")?
            .iter()
            .any(|v| v.id == login.id && v.active)
        {
            Ok(())
        } else {
            Err("OpenCode did not confirm switch".into())
        }
    })
    .await
}

fn go_limits(data: &serde_json::Value) -> Vec<serde_json::Value> {
    ["rolling", "weekly", "monthly"]
        .into_iter()
        .filter_map(|name| {
            let w = &data["go"][name];
            let percent = w["percent"]
                .as_f64()
                .filter(|v| (0.0..=100.0).contains(v))?;
            let reset = w["resetsAt"].as_i64()? / 1000;
            let left = if w["limited"].as_bool()? {
                0.0
            } else {
                100.0 - percent
            };
            Some(serde_json::json!({"name":name,"left":left,"reset":reset}))
        })
        .collect()
}

fn active_go() -> Option<String> {
    let mut rows = opencode()
        .ok()?
        .into_iter()
        .filter(|a| a.active && a.service == "opencode");
    let id = rows.next()?.id;
    rows.next().is_none().then_some(id)
}

// OpenCode owns the session. Its usage operation returns only workspace counters.
#[tauri::command]
pub async fn native_opencode_limits(id: String) -> Result<Vec<serde_json::Value>, String> {
    use std::{process::Stdio, time::Instant};
    static LAST: tokio::sync::Mutex<Option<(Instant, String, Vec<serde_json::Value>)>> =
        tokio::sync::Mutex::const_new(None);
    let mut last = LAST.lock().await;
    if active_go().as_ref() != Some(&id) {
        return Err("inactive".into());
    }
    if let Some((at, prev, rows)) = last.as_ref() {
        if prev == &id && at.elapsed() < Duration::from_secs(30) {
            return Ok(rows.clone());
        }
    }
    *last = Some((Instant::now(), id.clone(), vec![]));
    let mut cmd = tokio::process::Command::from(super::profiles::client("opencode"));
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    cmd.current_dir(dirs::home_dir().ok_or("home")?)
        .args(["api", "--standalone", "experimental.usage.limits"])
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stderr(Stdio::null());
    let result = tokio::time::timeout(Duration::from_secs(12), cmd.output())
        .await
        .map_err(|_| "timeout")?
        .map_err(|_| "unavailable")?;
    if !result.status.success() || active_go().as_ref() != Some(&id) {
        return Err("unavailable".into());
    }
    let body: serde_json::Value = serde_json::from_slice(&result.stdout).map_err(|_| "format")?;
    let rows = go_limits(&body["data"]);
    *last = Some((Instant::now(), id, rows.clone()));
    Ok(rows)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn native_windows_use_remaining_percent_and_epoch_seconds() {
        let rows = go_limits(
            &serde_json::json!({"go":{"rolling":{"percent":1,"limited":false,"resetsAt":1797113115000i64},"weekly":{"percent":99,"limited":true,"resetsAt":1797206400000i64}}}),
        );
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["left"], 99.0);
        assert_eq!(rows[0]["reset"], 1797113115);
        assert_eq!(rows[1]["left"], 0.0);
    }
    // Local links are distinct from the credentials currently selected in OpenCode.
    #[test]
    fn detect_without_values_and_do_not_keep_stale_active_badges() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE credential(id TEXT,integration_id TEXT,label TEXT,active INTEGER);
            INSERT INTO credential VALUES ('a','provider','first',1),('b','provider','second',NULL);").unwrap();
        let live = read_logins(&db).unwrap();
        let mut saved = live.clone();
        saved[0].last_active = Some(10);
        let rows = merge(vec![saved[1].clone()], live);
        assert_eq!(rows[0]["saved"], false);
        assert_eq!(rows[0]["is_active"], true);
        assert_eq!(rows[1]["is_active"], false);
        let rows = merge(saved, vec![]);
        assert_eq!(rows[0]["available"], false);
        assert_eq!(rows[0]["is_active"], false);
        assert_eq!(rows[0]["last_active"], 10);
    }
}
