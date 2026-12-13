//! Preserve the current local Codex chat across a desktop account switch.

use std::io::Write;
use std::path::Path;
use std::time::Duration;

use anyhow::Result;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use uuid::Uuid;

const ROUTE: &str = "desktop-last-route-v1";
const DRAFTS: &str = "composer-prompt-drafts-v2";
const CONTENT_OWNER: &str = "electron-renderer-content-owner";
const OWNER_SCOPE_PREFIX: &str = "electron-owner-atoms:";
const FULL_ACCESS_WARNING: &str = "full-access-warning-dismissed-at-v2";
const LOCAL_PERMISSION: &str = "permission-selection-by-host-id:local";
const PROJECT_EXPANSION_PREFIX: &str = "sidebar-project-expanded-v1-codex:";
const WARNING_DISMISSAL_MS: i64 = 30 * 24 * 60 * 60 * 1000;

pub(crate) fn owner_scope(id_token: &str, workspace_id: Option<&str>) -> Option<(String, String)> {
    let bytes = URL_SAFE_NO_PAD.decode(id_token.split('.').nth(1)?).ok()?;
    let claims: Value = serde_json::from_slice(&bytes).ok()?;
    let auth = claims.get("https://api.openai.com/auth")?;
    let user = auth
        .get("chatgpt_user_id")
        .and_then(Value::as_str)
        .or_else(|| auth.get("user_id").and_then(Value::as_str))?;
    let workspace =
        workspace_id.or_else(|| auth.get("chatgpt_account_id").and_then(Value::as_str))?;
    let identity = serde_json::to_string(&[user, workspace]).ok()?;
    let read_identity = serde_json::to_string(&["chatgpt", workspace, user]).ok()?;
    Some((
        format!("{OWNER_SCOPE_PREFIX}{:x}", Sha256::digest(identity)),
        format!("{:x}", Sha256::digest(read_identity)),
    ))
}

fn read_value(db: &Connection, scope: &str, key: &str) -> Result<Option<Value>> {
    let raw: Option<String> = db
        .query_row(
            "SELECT value FROM settings WHERE scope = ?1 AND key = ?2",
            params![scope, key],
            |row| row.get(0),
        )
        .optional()?;
    raw.map(|value| serde_json::from_str(&value).map_err(Into::into))
        .transpose()
}

fn write_value(db: &Connection, scope: &str, key: &str, value: &Value) -> Result<()> {
    db.execute(
        "INSERT INTO settings (scope, key, value) VALUES (?1, ?2, ?3)
         ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value
         WHERE value IS NOT excluded.value",
        params![scope, key, serde_json::to_string(value)?],
    )?;
    Ok(())
}

pub(crate) fn keep_local_preferences(
    path: &Path,
    source: &str,
    destination: &str,
    reads: (&str, &str),
) -> Result<()> {
    if source == destination || !path.is_file() {
        return Ok(());
    }
    let mut db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    db.busy_timeout(Duration::from_secs(2))?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    keep_local_choice(
        &tx,
        source,
        destination,
        chrono::Utc::now().timestamp_millis(),
    )?;
    keep_project_expansion(&tx, source, destination)?;
    keep_recent_chats(&tx, source, destination)?;
    keep_unread(&tx, reads.0, reads.1)?;
    tx.commit()?;
    Ok(())
}

const BINDINGS: &str = "client-thread-bindings-v1";
const ACTIVITY: &str = "thread-user-activity-times-v1";
const DESCRIPTIONS: &str = "thread-descriptions-v1";
const READ_STATE: &str = "electron-thread-read-state-v1";
const CLIENT: &str = "client-new-thread:";
const REVERSE: &str = "thread-client-id-v1:local%3A";

fn keep_recent_chats(db: &Connection, source: &str, dest: &str) -> Result<()> {
    for key in [BINDINGS, ACTIVITY, DESCRIPTIONS] {
        let Some(Value::Object(entries)) = read_value(db, source, key)? else {
            continue;
        };
        let mut target = match read_value(db, dest, key)? {
            Some(Value::Object(v)) => v,
            None => Map::new(),
            _ => continue,
        };
        for (k, v) in entries {
            match key {
                BINDINGS => {
                    let Some(id) = v.as_str().and_then(|id| local_id(id, "")) else {
                        continue;
                    };
                    if local_id(&k, CLIENT).is_none() || target.get(&k).is_some_and(|old| old != &v)
                    {
                        continue;
                    }
                    let reverse = format!("{REVERSE}{id}");
                    if read_value(db, source, &reverse)?
                        .as_ref()
                        .and_then(Value::as_str)
                        != Some(k.as_str())
                    {
                        continue;
                    }
                    target.retain(|_, old| old != &v);
                    write_value(db, dest, &reverse, &Value::String(k.clone()))?;
                }
                ACTIVITY => {
                    let Ok([host, id]) = serde_json::from_str::<[String; 2]>(&k) else {
                        continue;
                    };
                    if host != "local"
                        || local_id(&id, "").is_none()
                        || v.as_u64() <= target.get(&k).and_then(Value::as_u64)
                    {
                        continue;
                    }
                }
                _ => {
                    if local_id(&k, "").is_none()
                        || !v.is_string()
                        || target.contains_key(&k)
                        || !read_value(db, source, &format!("{REVERSE}{k}"))?
                            .as_ref()
                            .and_then(Value::as_str)
                            .is_some_and(|s| local_id(s, CLIENT).is_some())
                    {
                        continue;
                    }
                }
            }
            target.insert(k, v);
        }
        if !target.is_empty() {
            write_value(db, dest, key, &Value::Object(target))?;
        }
    }
    Ok(())
}

// The desktop uses a separate identity hash for unread marks. Only mirror
// local hosts. Cloud history and remote execution hosts stay account-scoped.
fn keep_unread(db: &Connection, source: &str, dest: &str) -> Result<()> {
    let Some(mut state) = read_value(db, "global", READ_STATE)? else {
        return Ok(());
    };
    if state["version"] != 1 {
        return Ok(());
    }
    let Some(identities) = state
        .get_mut("unreadByIdentity")
        .and_then(Value::as_object_mut)
    else {
        return Ok(());
    };
    let Some(Value::Object(hosts)) = identities.get(source).cloned() else {
        return Ok(());
    };
    let Some(target) = identities
        .entry(dest)
        .or_insert_with(|| Value::Object(Map::new()))
        .as_object_mut()
    else {
        return Ok(());
    };
    for (host, ids) in hosts {
        if host.starts_with("local:")
            && ids.as_array().is_some_and(|values| {
                values
                    .iter()
                    .all(|v| v.as_str().and_then(|s| local_id(s, "")).is_some())
            })
        {
            target.insert(host, ids);
        }
    }
    write_value(db, "global", READ_STATE, &state)
}

fn keep_project_expansion(db: &Connection, source: &str, destination: &str) -> Result<()> {
    let rows = db.execute(
        "INSERT INTO settings (scope, key, value)
         SELECT ?1, key, value FROM settings
         WHERE scope = ?2 AND substr(key, 1, length(?3)) = ?3 AND value IN ('true', 'false')
         ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value
         WHERE value IS NOT excluded.value",
        params![destination, source, PROJECT_EXPANSION_PREFIX],
    )?;
    if rows > 0 {
        db.execute(
            "INSERT OR IGNORE INTO settings (scope, key, value) VALUES ('global', ?1, '{}')",
            [destination],
        )?;
    }
    Ok(())
}

fn keep_local_choice(db: &Connection, source: &str, destination: &str, now: i64) -> Result<()> {
    let Some(selection) = read_value(db, source, LOCAL_PERMISSION)? else {
        return Ok(());
    };
    let Some(mode @ ("auto" | "read-only" | "guardian-approvals" | "full-access")) =
        selection.get("agentMode").and_then(Value::as_str)
    else {
        return Ok(());
    };
    if selection["kind"] != "agent-mode" {
        return Ok(());
    }

    // Codex still resolves this preference against the destination's available modes.
    write_value(
        db,
        destination,
        LOCAL_PERMISSION,
        &serde_json::json!({"kind": "agent-mode", "agentMode": mode}),
    )?;
    db.execute(
        "INSERT OR IGNORE INTO settings (scope, key, value) VALUES ('global', ?1, '{}')",
        [destination],
    )?;
    if mode != "full-access" {
        return Ok(());
    }
    let Some(source_time) = read_value(db, source, FULL_ACCESS_WARNING)?.and_then(|v| v.as_i64())
    else {
        return Ok(());
    };
    if !(now - WARNING_DISMISSAL_MS..=now).contains(&source_time) {
        return Ok(());
    }
    let dest_time = read_value(db, destination, FULL_ACCESS_WARNING)?.and_then(|v| v.as_i64());
    if dest_time.is_none_or(|t| t < source_time || t > now) {
        write_value(
            db,
            destination,
            FULL_ACCESS_WARNING,
            &Value::from(source_time),
        )?;
    }
    Ok(())
}

#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub(crate) struct LocalDesktopState {
    route: Option<Value>,
    drafts: Map<String, Value>,
    #[serde(default)]
    aliases: std::collections::BTreeMap<String, String>,
}

fn local_id<'a>(value: &'a str, prefix: &str) -> Option<&'a str> {
    let id = value.strip_prefix(prefix)?;
    (id.len() == 36 && Uuid::parse_str(id).is_ok()).then_some(id)
}

// Do not treat unknown draft formats, attachments or user edits as empty.
fn placeholder(value: &Value) -> bool {
    if value.is_null() || value.as_str() == Some("") || value.as_object().is_some_and(Map::is_empty)
    {
        return true;
    }
    // Codex can initialize a blank ProseMirror document before replay.
    // Unknown fields, mentions, attachments and pending checks are not blank.
    let Some(entry) = value.as_object() else {
        return false;
    };
    if entry
        .keys()
        .any(|k| !matches!(k.as_str(), "prompt" | "pullRequestChecks"))
        || entry
            .get("pullRequestChecks")
            .is_some_and(|v| !v.as_array().is_some_and(Vec::is_empty))
    {
        return false;
    }
    let Some(prompt) = value["prompt"].as_object() else {
        return false;
    };
    if prompt
        .keys()
        .any(|k| !matches!(k.as_str(), "document" | "plainTextMode"))
    {
        return false;
    }
    let document = &value["prompt"]["document"];
    document["type"] == "doc"
        && document["content"].as_array().is_some_and(|nodes| {
            nodes.is_empty()
                || (nodes.len() == 1
                    && nodes[0]["type"] == "paragraph"
                    && nodes[0]
                        .get("content")
                        .map_or(true, |v| v.as_array().is_some_and(Vec::is_empty)))
        })
}

impl LocalDesktopState {
    pub(crate) fn capture(path: &Path, scope: &str) -> Result<Option<Self>> {
        if !path.is_file() {
            return Ok(None);
        }
        let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        db.busy_timeout(Duration::from_secs(2))?;
        // Older desktops stored a path. Newer versions also need the sidebar
        // location to reopen the same row, particularly for pinned chats.
        let route = read_value(&db, scope, ROUTE)?.filter(|value| {
            value
                .as_str()
                .or_else(|| value.get("route").and_then(Value::as_str))
                .and_then(|path| local_id(path, "/local/"))
                .is_some()
        });
        let mut drafts = read_drafts(&db)?;
        drafts.retain(|key, value| {
            (local_id(key, "local:").is_some() || local_id(key, CLIENT).is_some())
                && !placeholder(value)
        });
        let mut aliases = std::collections::BTreeMap::new();
        // A composer can still be keyed by its provisional client ID after the
        // server thread is created. Keep both keys for the destination renderer.
        if let Some(Value::Object(bindings)) = read_value(&db, scope, BINDINGS)? {
            for (client, id) in bindings {
                let Some(id) = id.as_str().and_then(|s| local_id(s, "")) else {
                    continue;
                };
                if local_id(&client, CLIENT).is_none() {
                    continue;
                }
                if read_value(&db, scope, &format!("{REVERSE}{id}"))?
                    .as_ref()
                    .and_then(Value::as_str)
                    != Some(client.as_str())
                {
                    continue;
                }
                let local = format!("local:{id}");
                if let Some(draft) = drafts.get(&client).or_else(|| drafts.get(&local)).cloned() {
                    aliases.insert(local.clone(), client.clone());
                    aliases.insert(client.clone(), local.clone());
                    drafts.entry(local).or_insert_with(|| draft.clone());
                    drafts.entry(client).or_insert(draft);
                }
            }
        }
        Ok((route.is_some() || !drafts.is_empty()).then_some(Self {
            route,
            drafts,
            aliases,
        }))
    }

    pub(crate) fn with_after_close(mut self, later: Self) -> Self {
        self.route = self.route.or(later.route);
        self.drafts.extend(later.drafts);
        self.aliases.extend(later.aliases);
        self
    }

    pub(crate) fn save_draft_copies(&self, codex_home: &Path) -> Result<usize> {
        let dir = codex_home.join("notes").join("switcher-drafts");
        let mut count = 0;
        for (key, draft) in &self.drafts {
            if key.starts_with(CLIENT)
                && self
                    .aliases
                    .get(key)
                    .and_then(|other| self.drafts.get(other))
                    == Some(draft)
            {
                continue;
            }
            if let (Some(id), Some(text)) = (
                local_id(key, "local:").or_else(|| local_id(key, CLIENT)),
                draft_text(draft),
            ) {
                std::fs::create_dir_all(&dir)?;
                save_draft_copy(&dir, id, &text)?;
                count += 1;
            }
        }
        Ok(count)
    }

    pub(crate) fn has_draft(&self) -> bool {
        !self.drafts.is_empty()
    }

    // The second desktop shutdown can outlive Switcher. Keep structured drafts
    // encrypted until the owner-checked transaction actually commits.
    #[cfg(windows)]
    pub(crate) fn stage_replay(&self, db: &Path, destination: &str) -> Result<()> {
        let path = db.with_extension("switcher-pending");
        let mut envelope = crate::types::AccountsStore::default();
        envelope.extra.insert(
            "draft_replay".into(),
            serde_json::to_value((destination, self))?,
        );
        super::storage::replace_private_file(&path, &super::credential_storage::encode(&envelope)?)
    }

    #[cfg(windows)]
    pub(crate) fn recover_replay(db: &Path) -> Result<bool> {
        let path = db.with_extension("switcher-pending");
        if !path.is_file()
            || path.metadata()?.modified()?.elapsed().unwrap_or_default()
                > Duration::from_secs(86400)
        {
            return Ok(false);
        }
        let bytes = std::fs::read(&path)?;
        anyhow::ensure!(super::credential_storage::is_protected(&bytes));
        let mut envelope = super::credential_storage::decode(&bytes)?;
        let (owner, state): (String, Self) = serde_json::from_value(
            envelope
                .extra
                .remove("draft_replay")
                .ok_or_else(|| anyhow::anyhow!("Missing draft state"))?,
        )?;
        if !Self::owner_confirmed(db, &owner)? {
            return Ok(false);
        }
        let inserted = state.replay_draft(db, &owner)?;
        if inserted || !state.needs_draft_replay(db, &owner)? {
            if Self::owner_confirmed(db, &owner)? {
                std::fs::remove_file(path)?;
            }
        }
        Ok(inserted)
    }

    pub(crate) fn owner_confirmed(path: &Path, destination: &str) -> Result<bool> {
        if !path.is_file() {
            return Ok(false);
        }
        let state = (|| {
            let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            db.busy_timeout(Duration::from_millis(100))?;
            owner_matches(&db, destination)
        })();
        match state {
            Err(error) if error.downcast_ref::<rusqlite::Error>().is_some_and(|error|
                matches!(error, rusqlite::Error::SqliteFailure(code, _) if matches!(code.code,
                    rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked
                    | rusqlite::ErrorCode::CannotOpen))) => Ok(false),
            Err(error) if error.to_string().contains("no such table: settings") => Ok(false),
            result => result,
        }
    }

    pub(crate) fn needs_draft_replay(&self, path: &Path, destination: &str) -> Result<bool> {
        let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        db.busy_timeout(Duration::from_secs(2))?;
        self.can_replay(&db, destination)
    }

    fn can_replay(&self, db: &Connection, destination: &str) -> Result<bool> {
        if !self.has_draft() || !owner_matches(db, destination)? {
            return Ok(false);
        }
        let current = read_drafts(db)?;
        Ok(self
            .drafts
            .keys()
            .any(|key| current.get(key).map_or(true, placeholder)))
    }

    pub(crate) fn replay_draft(&self, path: &Path, destination: &str) -> Result<bool> {
        let mut db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        db.busy_timeout(Duration::from_secs(2))?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if !self.can_replay(&tx, destination)? {
            return Ok(false);
        }
        // A first launch can clear the route along with the drafts. Keep any
        // navigation the user made while the new owner was being confirmed.
        if let Some(route) = &self.route {
            if read_value(&tx, destination, ROUTE)?
                .as_ref()
                .map_or(true, placeholder)
            {
                write_value(&tx, destination, ROUTE, route)?;
            }
        }
        let inserted = self.insert_draft(&tx)?;
        tx.commit()?;
        Ok(inserted)
    }

    pub(crate) fn restore(
        &self,
        path: &Path,
        destination: &str,
        include_draft: bool,
    ) -> Result<()> {
        let mut db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        db.busy_timeout(Duration::from_secs(2))?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(route) = &self.route {
            write_value(&tx, destination, ROUTE, route)?;
            tx.execute(
                "INSERT OR IGNORE INTO settings (scope, key, value) VALUES ('global', ?1, '{}')",
                [destination],
            )?;
        }
        if include_draft {
            self.insert_draft(&tx)?;
        }
        tx.commit()?;
        Ok(())
    }

    fn insert_draft(&self, db: &Connection) -> Result<bool> {
        if !self.has_draft() {
            return Ok(false);
        }
        let mut drafts = read_drafts(db)?;
        let existing = drafts.clone();
        let mut changed = false;
        for (key, draft) in &self.drafts {
            if drafts.get(key).map_or(true, placeholder) {
                changed = true;
                let current = self
                    .aliases
                    .get(key)
                    .and_then(|other| existing.get(other))
                    .filter(|v| !placeholder(v));
                drafts.insert(key.clone(), current.unwrap_or(draft).clone());
            }
        }
        if !changed {
            return Ok(false);
        }
        write_value(db, "atom", DRAFTS, &Value::Object(drafts))?;
        Ok(true)
    }
}

fn read_drafts(db: &Connection) -> Result<Map<String, Value>> {
    match read_value(db, "atom", DRAFTS)? {
        Some(Value::Object(drafts)) => Ok(drafts),
        None => Ok(Map::new()),
        Some(_) => anyhow::bail!("Unexpected Codex draft storage format"),
    }
}

fn save_draft_copy(dir: &Path, id: &str, text: &str) -> Result<()> {
    let digest = format!("{:x}", Sha256::digest(text.as_bytes()));
    let path = dir.join(format!("{id}-{}.txt", &digest[..16]));
    if path.is_file() {
        return Ok(());
    }
    let mut file = tempfile::NamedTempFile::new_in(dir)?;
    file.write_all(text.as_bytes())?;
    file.as_file().sync_all()?;
    match file.persist_noclobber(&path) {
        Ok(_) => Ok(()),
        Err(error) if error.error.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
        Err(error) => Err(error.into()),
    }
}

fn owner_matches(db: &Connection, scope: &str) -> Result<bool> {
    let Some(owner) = scope.strip_prefix(OWNER_SCOPE_PREFIX) else {
        return Ok(false);
    };
    Ok(read_value(db, "global", CONTENT_OWNER)?
        .as_ref()
        .and_then(Value::as_str)
        == Some(owner))
}

fn draft_text(entry: &Value) -> Option<String> {
    let prompt = entry.get("draft").unwrap_or(entry);
    let prompt = prompt.get("prompt").unwrap_or(prompt);
    let text = if let Some(text) = prompt.as_str() {
        text.to_owned()
    } else {
        let mut text = String::new();
        append_document_text(prompt.get("document")?, &mut text);
        text.strip_suffix('\n').unwrap_or(&text).to_owned()
    };
    (!text.trim().is_empty()).then_some(text)
}

fn append_document_text(node: &Value, out: &mut String) {
    match node.get("type").and_then(Value::as_str) {
        Some("text") => {
            if let Some(text) = node.get("text").and_then(Value::as_str) {
                out.push_str(text);
            }
        }
        Some("hardBreak" | "hard_break") => out.push('\n'),
        _ => {
            if let Some(children) = node.get("content").and_then(Value::as_array) {
                for child in children {
                    append_document_text(child, out);
                }
            }
            if matches!(
                node.get("type").and_then(Value::as_str),
                Some("paragraph" | "heading" | "codeBlock")
            ) {
                out.push('\n');
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn preserves_collapsed_and_expanded_projects_without_touching_other_settings() -> Result<()> {
        let db = Connection::open_in_memory()?;
        db.execute_batch(
            "CREATE TABLE settings (
            scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
            PRIMARY KEY (scope, key)
        ) WITHOUT ROWID",
        )?;
        let collapsed = format!("{PROJECT_EXPANSION_PREFIX}collapsed");
        let expanded = format!("{PROJECT_EXPANSION_PREFIX}expanded");
        let destination_only = format!("{PROJECT_EXPANSION_PREFIX}destination-only");
        let malformed = format!("{PROJECT_EXPANSION_PREFIX}malformed");
        write_value(&db, "old", &collapsed, &json!(false))?;
        write_value(&db, "old", &expanded, &json!(true))?;
        write_value(&db, "old", &malformed, &json!({}))?;
        write_value(&db, "new", &collapsed, &json!(true))?;
        write_value(&db, "new", &destination_only, &json!(false))?;
        write_value(&db, "old", "unrelated", &json!("source only"))?;
        keep_project_expansion(&db, "old", "new")?;
        assert_eq!(read_value(&db, "new", &collapsed)?, Some(json!(false)));
        assert_eq!(read_value(&db, "new", &expanded)?, Some(json!(true)));
        assert_eq!(
            read_value(&db, "new", &destination_only)?,
            Some(json!(false))
        );
        assert_eq!(read_value(&db, "new", &malformed)?, None);
        assert_eq!(read_value(&db, "new", "unrelated")?, None);
        Ok(())
    }

    #[test]
    fn shares_explicit_local_mode_and_keeps_warning_expiration() -> Result<()> {
        let db = Connection::open_in_memory()?;
        db.execute_batch(
            "CREATE TABLE settings (
            scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
            PRIMARY KEY (scope, key)
        ) WITHOUT ROWID",
        )?;
        let now = WARNING_DISMISSAL_MS * 2;
        write_value(&db, "old", FULL_ACCESS_WARNING, &json!(now - 1000))?;
        let full = json!({"kind": "agent-mode", "agentMode": "full-access"});
        keep_local_choice(&db, "old", "new", now)?;
        write_value(&db, "old", LOCAL_PERMISSION, &full)?;
        keep_local_choice(&db, "old", "enabled", now)?;
        assert_eq!(read_value(&db, "new", FULL_ACCESS_WARNING)?, None);
        assert_eq!(read_value(&db, "new", LOCAL_PERMISSION)?, None);
        assert_eq!(
            read_value(&db, "enabled", FULL_ACCESS_WARNING)?,
            Some(json!(now - 1000))
        );
        assert_eq!(read_value(&db, "enabled", LOCAL_PERMISSION)?, Some(full));
        write_value(&db, "old", FULL_ACCESS_WARNING, &json!(1))?;
        keep_local_choice(&db, "old", "enabled", now)?;
        assert_eq!(
            read_value(&db, "enabled", FULL_ACCESS_WARNING)?,
            Some(json!(now - 1000))
        );
        Ok(())
    }

    // Cover the SQLite format used by Codex without opening the real profile.
    #[test]
    fn restores_local_chat_and_missing_draft_without_overwriting_other_state() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let path = temp.path().join("settings.sqlite");
        let db = Connection::open(&path)?;
        db.execute_batch(
            "CREATE TABLE settings (
            scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
            PRIMARY KEY (scope, key)
        ) WITHOUT ROWID",
        )?;
        let id = "01900000-0000-7000-8000-000000000001";
        let route = json!(format!("/local/{id}"));
        let key = format!("local:{id}");
        write_value(&db, "old", ROUTE, &route)?;
        write_value(&db, "new", ROUTE, &json!("/cloud/thread"))?;
        write_value(&db, "new", "unrelated", &json!({"keep": true}))?;
        write_value(&db, "atom", DRAFTS, &json!({(&key): {"prompt": "draft"}}))?;
        let first = LocalDesktopState::capture(&path, "old")?.unwrap();
        let second = LocalDesktopState::capture(&path, "old")?.unwrap();
        assert_eq!(first.save_draft_copies(temp.path())?, 1);
        assert_eq!(first.save_draft_copies(temp.path())?, 1);
        let mut copies = std::fs::read_dir(temp.path().join("notes/switcher-drafts"))?;
        assert_eq!(
            std::fs::read_to_string(copies.next().unwrap()?.path())?,
            "draft"
        );
        assert!(copies.next().is_none());
        write_value(&db, "atom", DRAFTS, &json!({"other": {"prompt": "keep"}}))?;
        first.restore(&path, "new", true)?;
        assert_eq!(read_value(&db, "new", ROUTE)?, Some(route.clone()));
        assert_eq!(read_value(&db, "old", ROUTE)?, Some(route));
        assert_eq!(
            read_value(&db, "new", "unrelated")?,
            Some(json!({"keep": true}))
        );
        assert_eq!(
            read_value(&db, "atom", DRAFTS)?,
            Some(json!({
                "other": {"prompt": "keep"}, (&key): {"prompt": "draft"}
            }))
        );
        let newer = json!({(&key): {"prompt": "newer"}});
        write_value(&db, "atom", DRAFTS, &newer)?;
        second.restore(&path, "new", true)?;
        assert_eq!(read_value(&db, "atom", DRAFTS)?, Some(newer));
        Ok(())
    }

    // Reproduce Codex clearing draft atoms on the first launch under a different owner.
    // Exercise the current renderer's paired draft IDs and separate unread identity.
    #[test]
    fn switch_keeps_local_composer_route_and_recent_marks() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let path = temp.path().join("settings.sqlite");
        let db = Connection::open(&path)?;
        db.execute_batch(
            "CREATE TABLE settings(scope TEXT,key TEXT,value TEXT,PRIMARY KEY(scope,key))",
        )?;
        let id = "01900000-0000-7000-8000-000000000001";
        let client = "client-new-thread:01900000-0000-7000-8000-000000000002";
        let reverse = format!("{REVERSE}{id}");
        let local = format!("local:{id}");
        let dest = format!("{OWNER_SCOPE_PREFIX}new");
        let route =
            json!({"route":format!("/local/{id}"),"row":{"sidebarThreadLocationId":"chats"}});
        let draft = json!({"prompt":"unsent"});
        write_value(&db, "old", ROUTE, &route)?;
        write_value(&db, "old", BINDINGS, &json!({(client):id}))?;
        write_value(&db, "old", &reverse, &json!(client))?;
        let activity = serde_json::to_string(&["local", id])?;
        write_value(&db, "old", ACTIVITY, &json!({(&activity):100}))?;
        write_value(
            &db,
            "old",
            DESCRIPTIONS,
            &json!({(id):"title","01900000-0000-7000-8000-000000000099":"other"}),
        )?;
        write_value(
            &db,
            "global",
            READ_STATE,
            &json!({"version":1,"unreadByIdentity":{
                "from":{"local:host":[id],"remote:other":[id]},"to":{"remote:other":[]}
            }}),
        )?;
        write_value(&db, "atom", DRAFTS, &json!({(client):draft}))?;
        let before = LocalDesktopState::capture(&path, "old")?.unwrap();
        write_value(
            &db,
            "old",
            ROUTE,
            &json!("/local/01900000-0000-7000-8000-000000000003"),
        )?;
        let chat = before.with_after_close(LocalDesktopState::capture(&path, "old")?.unwrap());
        chat.restore(&path, &dest, false)?;
        keep_local_preferences(&path, "old", &dest, ("from", "to"))?;
        assert_eq!(read_value(&db, &dest, ROUTE)?, Some(route));
        assert_eq!(read_value(&db, &dest, &reverse)?, Some(json!(client)));
        assert_eq!(read_value(&db, &dest, ACTIVITY)?.unwrap()[&activity], 100);
        assert_eq!(read_value(&db, &dest, DESCRIPTIONS)?.unwrap()[id], "title");
        assert_eq!(
            read_value(&db, &dest, DESCRIPTIONS)?
                .unwrap()
                .as_object()
                .unwrap()
                .len(),
            1
        );
        let marks = read_value(&db, "global", READ_STATE)?.unwrap();
        assert_eq!(
            marks["unreadByIdentity"]["to"],
            json!({"local:host":[id],"remote:other":[]})
        );
        write_value(&db, "global", CONTENT_OWNER, &json!("new"))?;
        let blank = json!({"prompt":{"document":{"type":"doc","content":[{"type":"paragraph"}]}},"pullRequestChecks":[]});
        write_value(&db, "atom", DRAFTS, &json!({(&local):blank}))?;
        assert!(chat.replay_draft(&path, &dest)?);
        assert_eq!(read_drafts(&db)?[&local], draft);
        assert_eq!(read_drafts(&db)?[client], draft);
        write_value(&db, "atom", DRAFTS, &json!({(&local):{"prompt":"fresh"}}))?;
        assert!(chat.replay_draft(&path, &dest)?);
        assert_eq!(read_drafts(&db)?[client]["prompt"], "fresh");
        Ok(())
    }

    #[test]
    fn replays_open_and_closed_chat_drafts_without_overwriting_new_input() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let path = temp.path().join("settings.sqlite");
        let db = Connection::open(&path)?;
        db.execute_batch(
            "CREATE TABLE settings (
            scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
            PRIMARY KEY (scope, key)
            ) WITHOUT ROWID",
        )?;
        let id = "01900000-0000-7000-8000-000000000001";
        let route = json!({
            "route": format!("/local/{id}"),
            "row": {"sidebarThreadLocationId": "pinned:local-fixture"}
        });
        let key = format!("local:{id}");
        let closed = "local:01900000-0000-7000-8000-000000000002";
        let remote = "remote:01900000-0000-7000-8000-000000000003";
        let destination = format!("{OWNER_SCOPE_PREFIX}new");
        let draft = json!({"prompt": "Тест\nВторая строка"});
        write_value(&db, "old", ROUTE, &route)?;
        write_value(&db, "global", CONTENT_OWNER, &json!("old"))?;
        write_value(
            &db,
            "atom",
            DRAFTS,
            &json!({(&key): draft, (closed): {"prompt": "closed"}, (remote): {"prompt": "remote"}}),
        )?;
        let chat = LocalDesktopState::capture(&path, "old")?.unwrap();
        assert_eq!(chat.route, Some(route.clone()));
        for invalid in [
            json!({"route": "/cloud/thread"}),
            json!({"route": "/local/bad"}),
            json!({"row": {"sidebarThreadLocationId": "chats"}}),
        ] {
            write_value(&db, "invalid", ROUTE, &invalid)?;
            assert!(LocalDesktopState::capture(&path, "invalid")?
                .unwrap()
                .route
                .is_none());
        }
        assert_eq!(chat.drafts.len(), 2);
        let without_open_chat = LocalDesktopState::capture(&path, "no-route")?.unwrap();
        assert!(without_open_chat.route.is_none());
        assert_eq!(without_open_chat.drafts.len(), 2);
        write_value(
            &db,
            "atom",
            DRAFTS,
            &json!({(closed): {"prompt": "last edit before close"}}),
        )?;
        let after_close = LocalDesktopState::capture(&path, "old")?.unwrap();
        let chat = chat.with_after_close(after_close);
        #[cfg(windows)]
        {
            chat.stage_replay(&path, &destination)?;
            assert!(!LocalDesktopState::recover_replay(&path)?);
            write_value(&db, "global", CONTENT_OWNER, &json!("new"))?;
            assert!(LocalDesktopState::recover_replay(&path)?);
            assert_eq!(read_drafts(&db)?[&key], draft);
            assert!(!LocalDesktopState::recover_replay(&path)?);
            write_value(&db, "global", CONTENT_OWNER, &json!("old"))?;
            write_value(&db, "atom", DRAFTS, &json!({}))?;
        }
        chat.restore(&path, &destination, false)?;
        assert_eq!(read_value(&db, &destination, ROUTE)?, Some(route.clone()));
        let newer = json!({"prompt": "New input"});
        let surviving = json!({(&key): newer, "other": {"prompt": "keep"}});
        write_value(&db, "atom", DRAFTS, &surviving)?;
        assert!(!chat.replay_draft(&path, &destination)?);
        write_value(&db, "global", CONTENT_OWNER, &json!("new"))?;
        let current_route = json!("/cloud/thread");
        write_value(&db, &destination, ROUTE, &current_route)?;
        assert!(chat.needs_draft_replay(&path, &destination)?);
        assert!(chat.replay_draft(&path, &destination)?);
        assert_eq!(
            read_value(&db, "atom", DRAFTS)?,
            Some(
                json!({(&key): newer, "other": {"prompt": "keep"}, (closed): {"prompt": "last edit before close"}})
            )
        );
        assert_eq!(read_value(&db, &destination, ROUTE)?, Some(current_route));
        assert!(!chat.replay_draft(&path, &destination)?);
        write_value(&db, &destination, ROUTE, &Value::Null)?;
        write_value(&db, "atom", DRAFTS, &json!({(&key): null, (closed): {}}))?;
        assert!(chat.replay_draft(&path, &destination)?);
        assert_eq!(read_value(&db, &destination, ROUTE)?, Some(route));
        assert_eq!(
            read_value(&db, "atom", DRAFTS)?,
            Some(json!({(&key): draft, (closed): {"prompt": "last edit before close"}}))
        );
        Ok(())
    }

    #[test]
    fn backup_preserves_split_text_and_line_breaks() {
        let draft = json!({"prompt": {"document": {"type": "doc", "content": [
            {"type": "paragraph", "content": [
                {"type": "text", "text": "test "},
                {"type": "text", "text": "025"},
                {"type": "hardBreak"},
                {"type": "text", "text": "second line"}
            ]},
            {"type": "paragraph", "content": [{"type": "text", "text": "last line"}]}
        ]}}});
        assert_eq!(
            draft_text(&draft).as_deref(),
            Some("test 025\nsecond line\nlast line")
        );
    }
}
