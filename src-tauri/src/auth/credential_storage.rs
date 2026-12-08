//! Encrypt local sign-in fields with the current Windows user's DPAPI key.
//! Portable exports use their existing passphrase encryption instead.

use crate::types::AccountsStore;
use anyhow::Result;

#[cfg(windows)]
mod windows {
    use anyhow::{Context, Result};
    use std::{ffi::c_void, ptr};

    #[repr(C)]
    struct Blob {
        len: u32,
        data: *mut u8,
    }

    #[link(name = "crypt32")]
    extern "system" {
        fn CryptProtectData(
            input: *const Blob,
            description: *const u16,
            entropy: *const Blob,
            reserved: *mut c_void,
            prompt: *mut c_void,
            flags: u32,
            output: *mut Blob,
        ) -> i32;
        fn CryptUnprotectData(
            input: *const Blob,
            description: *mut *mut u16,
            entropy: *const Blob,
            reserved: *mut c_void,
            prompt: *mut c_void,
            flags: u32,
            output: *mut Blob,
        ) -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn LocalFree(memory: *mut c_void) -> *mut c_void;
    }

    pub(super) fn transform(mut bytes: Vec<u8>, encrypt: bool) -> Result<Vec<u8>> {
        let input = Blob {
            len: bytes.len().try_into()?,
            data: bytes.as_mut_ptr(),
        };
        let mut output = Blob {
            len: 0,
            data: ptr::null_mut(),
        };
        // DPAPI owns the output allocation. Prevent any interactive prompt.
        const UI_FORBIDDEN: u32 = 1;
        unsafe {
            let success = if encrypt {
                CryptProtectData(
                    &input,
                    ptr::null(),
                    ptr::null(),
                    ptr::null_mut(),
                    ptr::null_mut(),
                    UI_FORBIDDEN,
                    &mut output,
                )
            } else {
                CryptUnprotectData(
                    &input,
                    ptr::null_mut(),
                    ptr::null(),
                    ptr::null_mut(),
                    ptr::null_mut(),
                    UI_FORBIDDEN,
                    &mut output,
                )
            };
            if success == 0 {
                return Err(std::io::Error::last_os_error())
                    .context("Windows DPAPI could not process sign-in credentials");
            }
            if output.data.is_null() {
                anyhow::bail!("Windows DPAPI returned no credential data");
            }
            let result = std::slice::from_raw_parts(output.data, output.len as usize).to_vec();
            LocalFree(output.data.cast());
            Ok(result)
        }
    }
}

const FIELD: &str = "protected_signin_dpapi";

pub(crate) fn encode(store: &AccountsStore) -> Result<Vec<u8>> {
    #[cfg(windows)]
    {
        use base64::Engine;
        let mut sealed = store.clone();
        for account in &mut sealed.accounts {
            let fields: serde_json::Map<String, serde_json::Value> = crate::backups::SHARE_BINDINGS
                .iter()
                .filter_map(|&key| {
                    account
                        .extra
                        .remove(key)
                        .map(|value| (key.to_owned(), value))
                })
                .collect();
            if !fields.is_empty() {
                let ciphertext = windows::transform(serde_json::to_vec(&fields)?, true)?;
                account.extra.insert(
                    FIELD.into(),
                    base64::engine::general_purpose::STANDARD
                        .encode(ciphertext)
                        .into(),
                );
            }
        }
        Ok(serde_json::to_vec_pretty(&sealed)?)
    }
    #[cfg(not(windows))]
    Ok(serde_json::to_vec_pretty(store)?)
}

pub(crate) fn decode(bytes: &[u8]) -> Result<AccountsStore> {
    decode_store(serde_json::from_slice(bytes)?)
}

pub(crate) fn decode_store(mut store: AccountsStore) -> Result<AccountsStore> {
    for account in &mut store.accounts {
        if let Some(payload) = account.extra.remove(FIELD) {
            #[cfg(windows)]
            {
                use base64::Engine;
                let data = payload
                    .as_str()
                    .ok_or_else(|| anyhow::anyhow!("Invalid credential envelope"))?;
                let clear = windows::transform(
                    base64::engine::general_purpose::STANDARD.decode(data)?,
                    false,
                )?;
                let fields: serde_json::Map<String, serde_json::Value> =
                    serde_json::from_slice(&clear)?;
                for &key in crate::backups::SHARE_BINDINGS {
                    if let Some(value) = fields.get(key) {
                        account.extra.insert(key.into(), value.clone());
                    }
                }
            }
            #[cfg(not(windows))]
            {
                let _ = payload;
                anyhow::bail!("Use a portable backup to restore Windows-protected credentials on another system");
            }
        }
    }
    Ok(store)
}

#[cfg(windows)]
pub(crate) fn migrate_file(path: &std::path::Path) -> Result<()> {
    use anyhow::Context;
    use std::{fs, io::Write};

    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    let store: AccountsStore = serde_json::from_slice(&bytes)?;
    if crate::backups::bindings(&store).is_empty() {
        return Ok(());
    }

    let encoded = encode(&decode_store(store)?)?;
    let mut temporary =
        tempfile::NamedTempFile::new_in(path.parent().context("Missing store directory")?)?;
    temporary.write_all(&encoded)?;
    temporary.as_file().sync_all()?;
    if fs::read(path)? != bytes {
        anyhow::bail!("Credentials changed while the store was being migrated");
    }
    temporary.persist(path)?;
    Ok(())
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn local_credentials_are_encrypted_and_legacy_fields_still_load() -> Result<()> {
        let legacy = json!({"accounts":[{"id":"test","name":"Test","auth_mode":"api_key",
            "auth_data":{"type":"api_key","key":"fixture-key"},"created_at":"2026-01-01T00:00:00Z",
            "login_password":"fixture-login","totp_secret":"GEZDGNBV",
            "mail_login":{"address":"test@example.com","password":"fixture-mail"}}]});
        let store = decode(&serde_json::to_vec(&legacy)?)?;
        let encoded = encode(&store)?;
        let disk = std::str::from_utf8(&encoded)?;
        assert!(disk.contains(FIELD));
        for secret in ["fixture-login", "fixture-mail", "GEZDGNBV"] {
            assert!(!disk.contains(secret));
        }
        assert_eq!(decode(&encoded)?.accounts[0].extra, store.accounts[0].extra);

        let directory = tempfile::tempdir()?;
        let path = directory.path().join("accounts.json");
        std::fs::write(&path, serde_json::to_vec(&legacy)?)?;
        migrate_file(&path)?;
        let migrated = std::fs::read(&path)?;
        assert_eq!(
            decode(&migrated)?.accounts[0].extra,
            store.accounts[0].extra
        );
        let text = std::str::from_utf8(&migrated)?;
        assert!(text.contains(FIELD));
        assert!(!text.contains("fixture-login"));
        assert!(!text.contains("fixture-mail"));
        migrate_file(&path)?;
        assert_eq!(std::fs::read(&path)?, migrated);
        Ok(())
    }
}
