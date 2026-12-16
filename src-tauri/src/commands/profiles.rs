//! Desktop-only CLI launch profiles. Keys stay in the encrypted store and child environment.
use crate::auth::{load_accounts, with_store};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::process::Command;

const FIELD: &str = "cli_profiles_v1";

#[derive(Deserialize, Serialize)]
struct Profile {
    id: String,
    name: String,
    provider: String,
    endpoint: String,
    model: String,
    key: String,
}

fn profiles(store: &crate::types::AccountsStore) -> anyhow::Result<Vec<Profile>> {
    match store.extra.get(FIELD) {
        Some(v) => Ok(serde_json::from_value(v.clone())?),
        None => Ok(vec![]),
    }
}

fn valid(p: &Profile) -> bool {
    if p.name.trim().is_empty() || p.name.len() > 160 || p.key.chars().any(char::is_control) {
        return false;
    }
    match p.provider.as_str() {
        "Z.ai Coding" if p.endpoint == ZAI => (),
        "OpenCode Go" if p.endpoint == GO => (),
        "Qoder" | "Gemini CLI" => return !p.key.is_empty() && p.endpoint.is_empty(),
        "Freebuff" => return p.key.is_empty() && p.endpoint.is_empty(),
        "Gemini" | "DeepSeek" | "Grok" | "OpenCode" | "OpenAI" | "Local" | "Z.ai" => (),
        _ => return false,
    }
    let Ok(url) = reqwest::Url::parse(&p.endpoint) else {
        return false;
    };
    let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    (url.scheme() == "https" || (local && url.scheme() == "http"))
        && (p.provider != "Local" || local)
        && (local || !p.key.is_empty())
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
        && !p.endpoint.contains(['{', '}', '\\'])
        && !p.model.is_empty()
        && p.model.len() <= 160
        && p.model
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "-_./:".contains(c))
        && !matches!(p.model.as_str(), "__proto__" | "prototype" | "constructor")
}

#[tauri::command]
pub async fn list_cli_profiles() -> Result<Vec<Value>, String> {
    super::run_blocking(|| {
        let all = load_accounts()
            .and_then(|s| profiles(&s))
            .map_err(|_| "storage")?;
        Ok(all
            .iter()
            .map(|p| {
                json!({"id":p.id,"name":p.name,"provider":p.provider,
            "model":p.model,"endpoint":p.endpoint,"hasKey":!p.key.is_empty()})
            })
            .collect())
    })
    .await
}

#[tauri::command]
pub async fn save_cli_profile(
    name: String,
    provider: String,
    endpoint: String,
    model: String,
    key: String,
) -> Result<(), String> {
    let p = Profile {
        id: uuid::Uuid::new_v4().to_string(),
        name: name.trim().into(),
        provider,
        endpoint: endpoint.trim().trim_end_matches('/').into(),
        model: model.trim().into(),
        key: key.trim().into(),
    };
    if !valid(&p) {
        return Err("invalid".into());
    }
    super::run_blocking(move || {
        with_store(|store| {
            let mut all = profiles(store)?;
            all.push(p);
            store.extra.insert(FIELD.into(), serde_json::to_value(all)?);
            Ok(((), true))
        })
        .map_err(|_| "storage".to_string())
    })
    .await
}

#[tauri::command]
pub async fn delete_cli_profile(id: String) -> Result<(), String> {
    super::run_blocking(move || {
        with_store(|store| {
            let mut all = profiles(store)?;
            crate::backups::before_delete(store, FIELD, &id)?;
            all.retain(|p| p.id != id);
            if let Some(map) = store.extra.get_mut(DETAILS).and_then(Value::as_object_mut) {
                for d in map.values_mut().filter(|v| v["keyId"] == id) {
                    *d = json!({"email":d["email"],"keyId":""});
                }
            }
            store.extra.insert(FIELD.into(), serde_json::to_value(all)?);
            Ok(((), true))
        })
        .map_err(|_| "storage".to_string())
    })
    .await
}

pub(super) fn client(name: &str) -> Command {
    #[cfg(windows)]
    if let Some(data) = std::env::var_os("APPDATA") {
        let root = std::path::PathBuf::from(data).join("npm/node_modules");
        if name == "opencode" {
            let bin = root.join("@opencode/cli/bin/opencode.exe");
            if bin.is_file() {
                return Command::new(bin);
            }
        }
        if name == "gemini" {
            let entry = root.join("@google/gemini-cli/bundle/gemini.js");
            if entry.is_file() {
                let mut cmd = Command::new("node");
                cmd.arg(entry);
                return cmd;
            }
        }
    }
    Command::new(name)
}

fn launch(p: Profile) -> Result<(), String> {
    if !valid(&p) {
        return Err("invalid".into());
    }
    let mut cmd = match p.provider.as_str() {
        "Qoder" => {
            let mut cmd = client("qodercli");
            cmd.env("QODER_PERSONAL_ACCESS_TOKEN", p.key);
            cmd
        }
        "Gemini CLI" => {
            let mut cmd = client("gemini");
            cmd.env("GEMINI_API_KEY", p.key);
            cmd
        }
        "Freebuff" => client("freebuff"),
        _ => {
            let mut cmd = client("opencode");
            let config = json!({"enabled_providers":["switcher"],"model":format!("switcher/{}",p.model),"provider":{"switcher":{
                "name":"Switcher","npm":"@opencode/ai/providers/openai-compatible",
                "env":["SWITCHER_KEY"],"options":{"baseURL":p.endpoint},
                "models":{(p.model.clone()):{"name":p.model}}}}});
            cmd.arg("--standalone")
                .env("OPENCODE_CONFIG_CONTENT", config.to_string())
                .env("OPENCODE_DISABLE_MODELS_FETCH", "true")
                .env(
                    "SWITCHER_KEY",
                    if p.key.is_empty() {
                        "local".to_string()
                    } else {
                        p.key
                    },
                );
            cmd
        }
    };
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x10);
    }
    #[cfg(not(windows))]
    return Err("unsupported".into());
    #[cfg(windows)]
    {
        cmd.current_dir(std::env::var_os("USERPROFILE").ok_or("home")?);
        let mut child = cmd.spawn().map_err(|_| "missing")?;
        std::thread::sleep(std::time::Duration::from_millis(650));
        if child.try_wait().map_err(|_| "launch")?.is_some() {
            return Err("launch".into());
        }
        Ok(())
    }
}

#[tauri::command]
pub async fn launch_cli_profile(id: String) -> Result<(), String> {
    super::run_blocking(move || {
        let p = load_accounts()
            .and_then(|s| profiles(&s))
            .map_err(|_| "storage")?
            .into_iter()
            .find(|p| p.id == id)
            .ok_or("missing")?;
        launch(p)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    // Prevent credentials being routed over plaintext or inserted into config directives.
    #[test]
    fn restrict_profile_routes() {
        let mut p = Profile {
            id: "x".into(),
            name: "test".into(),
            provider: "Local".into(),
            model: "a:b".into(),
            key: String::new(),
            endpoint: "http://127.0.0.1:11434/v1".into(),
        };
        assert!(valid(&p));
        p.endpoint = "https://example.com/v1".into();
        assert!(!valid(&p));
        p.provider = "OpenCode".into();
        assert!(!valid(&p));
        p.key = "fixture".into();
        assert!(valid(&p));
        for url in [
            "http://example.com",
            "https://example.com/{env:X}",
            "https://foo@example.com",
            "https://example.com/?key=test",
        ] {
            p.endpoint = url.into();
            assert!(!valid(&p));
        }
    }
}

// Account links contain no credentials. Resolve the saved key only for explicit actions.
const DETAILS: &str = "other_usage_v1";
const GO: &str = "https://opencode.ai/zen/go/v1";
const ZAI: &str = "https://api.z.ai/api/coding/paas/v4";
#[tauri::command]
pub async fn list_other_details() -> Result<Value, String> {
    super::run_blocking(|| {
        load_accounts()
            .map(|s| s.extra.get(DETAILS).cloned().unwrap_or(json!({})))
            .map_err(|_| "storage".into())
    })
    .await
}
#[tauri::command]
pub async fn save_other_details(
    id: String,
    email: String,
    profile_id: String,
) -> Result<(), String> {
    super::run_blocking(move || {
        with_store(|s| {
            anyhow::ensure!(
                !id.is_empty()
                    && id.len() < 512
                    && email.len() <= 320
                    && !email.chars().any(char::is_control)
            );
            if !profile_id.is_empty() {
                let provider = if id.starts_with("oc:") {
                    "OpenCode Go"
                } else {
                    "Z.ai Coding"
                };
                anyhow::ensure!(profiles(s)?
                    .iter()
                    .any(|p| p.id == profile_id && p.provider == provider && valid(p)));
            }
            let map = s
                .extra
                .entry(DETAILS.to_owned())
                .or_insert(json!({}))
                .as_object_mut()
                .ok_or_else(|| anyhow::anyhow!("storage"))?;
            anyhow::ensure!(
                profile_id.is_empty()
                    || !map
                        .iter()
                        .any(|(k, v)| k != &id && v["keyId"] == profile_id)
            );
            if email.is_empty() && profile_id.is_empty() {
                map.remove(&id);
            } else {
                let d = map.entry(id).or_insert(json!({}));
                if d["keyId"] != profile_id {
                    *d = json!({"keyId":profile_id});
                }
                d["email"] = json!(email);
            }
            Ok(((), true))
        })
        .map_err(|_| "storage".into())
    })
    .await
}

fn decode_limits(go: bool, body: &Value) -> Vec<Value> {
    let mut rows = vec![];
    let mut add = |name: &str, used: &Value, reset: &Value| {
        if let Some(p) = used.as_f64().filter(|v| (0.0..=100.0).contains(v)) {
            let at = reset
                .as_i64()
                .map(|n| if n > 100000000000 { n / 1000 } else { n })
                .filter(|n| *n > 1000000000);
            rows.push(json!({"name":name,"left":100.0-p,"reset":at}));
        }
    };
    if go {
        for name in ["rolling", "weekly", "monthly"] {
            let w = &body["usage"][name];
            add(name, &w["percent"], &w["resetAt"]);
        }
    } else if let Some(limits) = body["data"]["limits"].as_array() {
        for w in limits {
            if matches!(w["type"].as_str(), Some("TOKENS_LIMIT" | "CREDIT_LIMIT")) {
                add(
                    if w["type"] == "CREDIT_LIMIT" {
                        "Credits"
                    } else {
                        "GLM"
                    },
                    &w["percentage"],
                    &w["nextResetTime"],
                );
            }
        }
    }
    rows
}

#[tauri::command]
pub async fn read_other_usage(id: String, profile_id: String, warm: bool) -> Result<Value, String> {
    use std::time::{Duration, Instant};
    static NEXT: tokio::sync::Mutex<Option<Instant>> = tokio::sync::Mutex::const_new(None);
    let mut next = NEXT.try_lock().map_err(|_| "busy")?;
    if next.is_some_and(|at| at > Instant::now()) {
        return Err("cooldown".into());
    }
    let account = id.clone();
    let p = super::run_blocking(move || {
        let s = load_accounts().map_err(|_| "storage")?;
        if profile_id.is_empty()
            || s.extra.get(DETAILS).map(|d| &d[&account]["keyId"]) != Some(&json!(profile_id))
        {
            return Err("link".into());
        }
        let last = s.extra[DETAILS][&account]["lastWarm"]
            .as_i64()
            .unwrap_or_default();
        if warm && chrono::Utc::now().timestamp().saturating_sub(last) < 300 {
            return Err("cooldown".into());
        }
        profiles(&s)
            .map_err(|_| "storage")?
            .into_iter()
            .find(|p| {
                p.id == profile_id
                    && valid(p)
                    && matches!(p.provider.as_str(), "OpenCode Go" | "Z.ai Coding")
            })
            .ok_or_else(|| "link".into())
    })
    .await?;
    let go = p.provider == "OpenCode Go";
    let url = if go {
        "https://opencode.ai/zen/go/v1/usage"
    } else {
        "https://api.z.ai/api/monitor/usage/quota/limit"
    };
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|_| "network")?;
    let request = |req: reqwest::RequestBuilder| async move {
        let r = req.send().await.map_err(|_| "network")?;
        if r.status().as_u16() == 429 {
            return Err("429");
        }
        if !r.status().is_success() {
            return Err("provider");
        }
        r.json::<Value>().await.map_err(|_| "format")
    };
    *next = Some(Instant::now() + Duration::from_secs(2));
    let mut sent = false;
    let mut rows = vec![];
    let mut warning = "";
    for _ in 0..2 {
        match request(client.get(url).bearer_auth(&p.key)).await {
            Ok(body) => {
                let parsed = decode_limits(go, &body);
                if parsed.is_empty() {
                    if sent {
                        warning = "format";
                        break;
                    }
                    return Err("format".into());
                }
                rows = parsed;
            }
            Err(e) => {
                if e == "429" {
                    *next = Some(Instant::now() + Duration::from_secs(90));
                }
                if sent {
                    warning = e;
                    break;
                }
                return Err(e.into());
            }
        }
        if sent
            || !warm
            || !rows.iter().any(|w| {
                matches!(w["name"].as_str(), Some("rolling" | "GLM"))
                    && w["left"] == 100.0
                    && w["reset"].as_i64().unwrap_or(0) <= chrono::Utc::now().timestamp()
            })
            || rows.iter().any(|w| w["left"] == 0.0)
        {
            break;
        }
        let body = json!({"model":p.model,"messages":[{"role":"user","content":"Reply OK"}],"max_tokens":8});
        *next = Some(Instant::now() + Duration::from_secs(15));
        match request(
            client
                .post(format!("{}/chat/completions", p.endpoint))
                .bearer_auth(&p.key)
                .json(&body),
        )
        .await
        {
            Ok(v) if v["choices"][0].is_object() => sent = true,
            Ok(_) => {
                warning = "provider";
                break;
            }
            Err(e) => {
                if e == "429" {
                    *next = Some(Instant::now() + Duration::from_secs(90));
                }
                warning = e;
                break;
            }
        }
        tokio::time::sleep(Duration::from_secs(3)).await;
    }
    super::run_blocking(move || {
        with_store(|s| {
            let d = s
                .extra
                .get_mut(DETAILS)
                .ok_or_else(|| anyhow::anyhow!("link"))?;
            anyhow::ensure!(d[&id]["keyId"] == p.id);
            if sent {
                d[&id]["lastWarm"] = json!(chrono::Utc::now().timestamp());
            }
            d[&id]["rows"] = json!(rows);
            d[&id]["checked"] = json!(chrono::Utc::now().timestamp());
            Ok((
                json!({"details":d[&id],"sent":sent,"warning":warning}),
                true,
            ))
        })
        .map_err(|_| "storage".into())
    })
    .await
}

#[cfg(test)]
mod provider_tests {
    use super::*;
    #[test]
    fn quota_units_and_unknown_values() {
        assert_eq!(
            decode_limits(
                false,
                &json!({"data":{"limits":[{"type":"TIME_LIMIT","percentage":2},{"type":"TOKENS_LIMIT","percentage":24,"nextResetTime":1900000000000i64}]}})
            ),
            vec![json!({"name":"GLM","left":76.0,"reset":1900000000})]
        );
        assert_eq!(
            decode_limits(
                true,
                &json!({"usage":{"rolling":{"percent":100},"weekly":{"percent":-5},"monthly":{}}})
            ),
            vec![json!({"name":"rolling","left":0.0,"reset":null})]
        );
        assert!(decode_limits(false, &json!({"error":"missing"})).is_empty());
    }
}
