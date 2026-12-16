//! A separate, encrypted single-profile record. Never exported or sent to the web client.
use super::{get_config_dir, with_store, AccountsStore};
use crate::auth::{
    credential_storage::{decode, encode},
    replace_private_file,
};
use anyhow::{ensure, Context, Result};
use chrono::Utc;
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{fs, path::PathBuf};

const TTL: i64 = 30 * 86400;
const DETAILS: &str = "other_usage_v1";
const FIELDS: [&str; 6] = [
    "accounts",
    "zcode_accounts",
    "gateway_accounts",
    "claude_token_accounts",
    "linked_accounts_v1",
    "cli_profiles_v1",
];

pub(super) fn dir() -> Result<PathBuf> {
    let scope = Sha256::digest(get_config_dir()?.as_os_str().as_encoded_bytes());
    Ok(super::root()?.join(".trash").join(format!("{scope:x}")))
}

#[derive(Serialize)]
pub(crate) struct Entry {
    pub(super) id: String,
    pub(super) name: String,
    service: String,
    deleted: i64,
    expires: i64,
    present: bool,
}

fn timestamp(id: &str) -> Option<i64> {
    let (time, uuid) = id.split_once('-')?;
    if uuid::Uuid::parse_str(uuid).ok()?.to_string() != uuid {
        return None;
    }
    let time = time.parse::<i64>().ok()?;
    (time > 0 && time <= i64::MAX - TTL).then_some(time)
}

fn files() -> Result<Vec<(String, i64)>> {
    let path = dir()?;
    if !path.try_exists()? {
        return Ok(vec![]);
    }
    let mut rows = vec![];
    for file in fs::read_dir(path)? {
        let file = file?;
        if !file.file_type()?.is_file() {
            continue;
        }
        let Some(id) = file.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if let Some(time) = timestamp(&id) {
            rows.push((id, time));
        }
    }
    rows.sort_unstable_by_key(|row| std::cmp::Reverse(row.1));
    Ok(rows)
}

pub(super) fn expire() -> Result<()> {
    for (id, time) in files()? {
        if time + TTL <= Utc::now().timestamp() {
            fs::remove_file(dir()?.join(id))?;
        }
    }
    Ok(())
}

pub(super) fn capture(store: &AccountsStore, field: &str, id: &str) -> Result<()> {
    ensure!(FIELDS.contains(&field), "Unknown profile type");
    let source = serde_json::to_value(store)?;
    let row = source[field]
        .as_array()
        .and_then(|rows| rows.iter().find(|row| row["id"] == id))
        .context("Profile missing")?;
    let mut details = json!({});
    if let Some(map) = source[DETAILS].as_object() {
        for (k, v) in map {
            if (field == "cli_profiles_v1" && v["keyId"] == id)
                || (matches!(field, "zcode_accounts" | "linked_accounts_v1") && k == id)
            {
                details[k] = v.clone();
            }
        }
    }
    let mut record = AccountsStore::default();
    record.extra.insert("deleted".into(),json!({"field":field,"row":row,"details":details,"masked":store.masked_account_ids.iter().any(|v|v==id)}));
    let path = dir()?;
    fs::create_dir_all(&path)?;
    let file = path.join(format!(
        "{}-{}",
        Utc::now().timestamp(),
        uuid::Uuid::new_v4()
    ));
    replace_private_file(&file, &encode(&record)?)?;
    ensure!(
        decode(&fs::read(file)?)?.extra == record.extra,
        "Trash verification failed"
    );
    Ok(())
}

fn read(id: &str) -> Result<Value> {
    let time = timestamp(id).context("Invalid record")?;
    ensure!(time + TTL > Utc::now().timestamp(), "Expired");
    let mut record = decode(&fs::read(dir()?.join(id))?)?;
    let item = record.extra.remove("deleted").context("Missing data")?;
    ensure!(
        FIELDS.contains(&item["field"].as_str().unwrap_or("")) && item["row"]["id"].is_string(),
        "Invalid profile"
    );
    Ok(item)
}

fn exists(data: &Value, item: &Value) -> bool {
    let row = &item["row"];
    data[item["field"].as_str().unwrap_or("")]
        .as_array()
        .is_some_and(|rows| {
            rows.iter().any(|other| {
                other["id"] == row["id"]
                    || (row["email"].as_str().is_some_and(|email| {
                        !email.is_empty()
                            && other["email"]
                                .as_str()
                                .is_some_and(|s| s.eq_ignore_ascii_case(email))
                    }) && row["provider"] == other["provider"]
                        && row["auth_data"]["account_id"] == other["auth_data"]["account_id"]
                        && row["service"] == other["service"])
            })
        })
}

pub(super) fn list() -> Result<Vec<Entry>> {
    with_store(|store| {
        let live = serde_json::to_value(store)?;
        let mut rows = vec![];
        for (id, deleted) in files()? {
            if deleted + TTL <= Utc::now().timestamp() {
                continue;
            }
            let Ok(item) = read(&id) else {
                crate::applog::log("WARN", "Unreadable trash record");
                continue;
            };
            let row = &item["row"];
            let service = match item["field"].as_str().unwrap_or("") {
                "accounts" if row["provider"] == "claude" => "Claude",
                "accounts" => "Codex",
                "zcode_accounts" => "ZCode",
                "claude_token_accounts" => "Claude CLI",
                "gateway_accounts" => "Gateway",
                "linked_accounts_v1" => row["service"].as_str().unwrap_or("OpenCode"),
                _ => "API",
            };
            rows.push(Entry {
                id,
                name: row["name"].as_str().unwrap_or(service).to_owned(),
                service: service.to_owned(),
                deleted,
                expires: deleted + TTL,
                present: exists(&live, &item),
            });
        }
        Ok((rows, false))
    })
}

pub(super) fn recover(id: &str) -> Result<()> {
    with_store(|store| {
        let item = read(id)?;
        let mut data = serde_json::to_value(&*store)?;
        ensure!(!exists(&data, &item), "Already present");
        let field = item["field"].as_str().context("Missing field")?;
        let mut row = item["row"].clone();
        if data.get(field).is_none() {
            data[field] = json!([])
        }
        let rows = data[field].as_array_mut().context("Invalid profile list")?;
        if let Some(name) = row["name"].as_str().map(str::to_owned) {
            let mut n = 2;
            while rows.iter().any(|v| v["name"] == row["name"]) {
                row["name"] = json!(format!("{name} ({n})"));
                n += 1;
            }
        }
        rows.push(row);
        if let Some(details) = item["details"].as_object() {
            for (key, value) in details {
                if data[DETAILS][key].is_null() {
                    data[DETAILS][key] = value.clone();
                } else if field == "cli_profiles_v1"
                    && data[DETAILS][key]["keyId"] == ""
                    && data[DETAILS][key]["email"] == value["email"]
                {
                    data[DETAILS][key]["keyId"] = value["keyId"].clone();
                }
            }
        }
        let mut restored: AccountsStore = serde_json::from_value(data)?;
        if item["masked"] == true {
            let key = item["row"]["id"].as_str().context("Missing id")?.to_owned();
            if !restored.masked_account_ids.contains(&key) {
                restored.masked_account_ids.push(key)
            }
        }
        *store = restored;
        Ok(((), true))
    })?;
    // Only consume the recovery point after the live store has committed.
    if fs::remove_file(dir()?.join(id)).is_err() {
        crate::applog::log("WARN", "Restored trash entry retained")
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn list_trash() -> Result<Vec<Entry>, String> {
    crate::commands::run_blocking(|| list().map_err(|_| "trash_read".to_string())).await
}
#[tauri::command]
pub(crate) async fn restore_trashed(id: String) -> Result<(), String> {
    crate::commands::run_blocking(move || recover(&id).map_err(|_| "trash_restore".to_string()))
        .await
}
#[tauri::command]
pub(crate) async fn forget_trashed(id: String) -> Result<(), String> {
    crate::commands::run_blocking(move || {
        with_store(|_| {
            timestamp(&id).context("Invalid record")?;
            fs::remove_file(dir()?.join(id))?;
            Ok(((), false))
        })
        .map_err(|_| "trash_delete".to_string())
    })
    .await
}
