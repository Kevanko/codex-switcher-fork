//! Encrypt the local account store using the current user's system credential store.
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

const STORE_FIELD: &str = "protected_store_dpapi_v1";
const KEYRING_FIELD: &str = "protected_store_keyring_v1";

#[cfg(any(test, target_os = "macos", target_os = "linux"))]
mod keyring_cipher {
    use anyhow::Result;
    use chacha20poly1305::{aead::Aead, KeyInit, XChaCha20Poly1305, XNonce};
    use rand::RngCore;

    pub(super) fn seal(key: &[u8; 32], plaintext: &[u8]) -> Result<Vec<u8>> {
        let mut nonce = [0; 24];
        rand::rng().fill_bytes(&mut nonce);
        let ciphertext = XChaCha20Poly1305::new(key.into())
            .encrypt(XNonce::from_slice(&nonce), plaintext)
            .map_err(|_| anyhow::anyhow!("Could not encrypt account store"))?;
        let mut payload = nonce.to_vec();
        payload.extend(ciphertext);
        Ok(payload)
    }

    pub(super) fn open(key: &[u8; 32], payload: &[u8]) -> Result<Vec<u8>> {
        let (nonce, ciphertext) = payload.split_at_checked(24)
            .ok_or_else(|| anyhow::anyhow!("Invalid encrypted account store"))?;
        XChaCha20Poly1305::new(key.into())
            .decrypt(XNonce::from_slice(nonce), ciphertext)
            .map_err(|_| anyhow::anyhow!("Could not decrypt account store with the current user's key"))
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    pub(super) fn key(create: bool) -> Result<[u8; 32]> {
        use anyhow::Context;
        use std::{fs, sync::Mutex};

        #[cfg(test)]
        if std::env::var_os("CODEX_SWITCHER_HOME").is_some() {
            return Ok([0x5a; 32]);
        }

        static KEY: Mutex<Option<[u8; 32]>> = Mutex::new(None);
        let mut cached = KEY.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(key) = *cached {
            return Ok(key);
        }

        let entry = keyring::Entry::new("com.lampese.codex-switcher", "local-account-store-v1")?;
        let read = || -> Result<[u8; 32], keyring::Error> {
            entry.get_secret()?.try_into().map_err(|_| keyring::Error::Invalid("key".into(), "expected a 32-byte key".into()))
        };
        let key = match read() {
            Ok(key) => key,
            Err(keyring::Error::NoEntry) if create => {
                // Desktop and the optional web server may initialize at the same time.
                let directory = dirs::data_local_dir().context("Missing user data directory")?.join("com.lampese.codex-switcher");
                fs::create_dir_all(&directory)?;
                let lock = fs::OpenOptions::new().create(true).truncate(false).read(true).write(true)
                    .open(directory.join("local-account-key.lock"))?;
                lock.lock()?;
                match read() {
                    Ok(key) => key,
                    Err(keyring::Error::NoEntry) => {
                        let mut key = [0; 32];
                        rand::rng().fill_bytes(&mut key);
                        entry.set_secret(&key).context("Could not save the key in the system credential store")?;
                        anyhow::ensure!(read()? == key, "The system credential store did not preserve the key");
                        key
                    }
                    Err(error) => return Err(error).context("Could not read the system credential store"),
                }
            }
            Err(error) => return Err(error).context("Could not read the account key. Unlock the system credential store."),
        };
        *cached = Some(key);
        Ok(key)
    }
}

pub(crate) fn encode(store: &AccountsStore) -> Result<Vec<u8>> {
    #[cfg(windows)]
    {
        use base64::Engine;
        let ciphertext = windows::transform(serde_json::to_vec(store)?, true)?;
        Ok(serde_json::to_vec(&serde_json::json!({
            (STORE_FIELD): base64::engine::general_purpose::STANDARD.encode(ciphertext)
        }))?)
    }
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        use base64::Engine;
        let key = keyring_cipher::key(true)?;
        let ciphertext = keyring_cipher::seal(&key, &serde_json::to_vec(store)?)?;
        Ok(serde_json::to_vec(&serde_json::json!({
            (KEYRING_FIELD): base64::engine::general_purpose::STANDARD.encode(ciphertext)
        }))?)
    }
    #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
    anyhow::bail!("This platform has no supported account credential store");
}

pub(crate) fn decode(bytes: &[u8]) -> Result<AccountsStore> {
    let value: serde_json::Value = serde_json::from_slice(bytes)?;
    if let Some(payload) = value.get(KEYRING_FIELD) {
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        {
            use base64::Engine;
            let data = payload.as_str().ok_or_else(|| anyhow::anyhow!("Invalid store envelope"))?;
            let ciphertext = base64::engine::general_purpose::STANDARD.decode(data)?;
            let clear = keyring_cipher::open(&keyring_cipher::key(false)?, &ciphertext)?;
            return decode_store(serde_json::from_slice(&clear)?);
        }
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            let _ = payload;
            anyhow::bail!("Use a portable backup to restore a keyring-protected store on another system");
        }
    }
    if let Some(payload) = value.get(STORE_FIELD) {
        #[cfg(windows)]
        {
            use base64::Engine;
            let data = payload.as_str().ok_or_else(|| anyhow::anyhow!("Invalid store envelope"))?;
            let clear = windows::transform(base64::engine::general_purpose::STANDARD.decode(data)?, false)?;
            return decode_store(serde_json::from_slice(&clear)?);
        }
        #[cfg(not(windows))]
        {
            let _ = payload;
            anyhow::bail!("Use a portable backup to restore a Windows store on another system");
        }
    }
    decode_store(serde_json::from_value(value)?)
}

pub(super) fn is_protected(bytes: &[u8]) -> bool {
    serde_json::from_slice::<serde_json::Value>(bytes)
        .is_ok_and(|value| value.get(STORE_FIELD).is_some() || value.get(KEYRING_FIELD).is_some())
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

pub(crate) fn migrate_file(path: &std::path::Path) -> Result<()> {
    use anyhow::Context;
    use std::{fs, io::Write};

    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    if is_protected(&bytes) {
        return Ok(());
    }

    let encoded = encode(&decode(&bytes)?)?;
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

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(windows)]
    use serde_json::json;

    // Checks the local keyring envelope independently of desktop keychain access.
    #[test]
    fn keyring_cipher_authenticates_the_store_and_uses_fresh_nonces() -> Result<()> {
        let key = [7; 32];
        let data = b"fixture account credentials";
        let mut sealed = keyring_cipher::seal(&key, data)?;
        assert_ne!(sealed, keyring_cipher::seal(&key, data)?);
        assert_eq!(keyring_cipher::open(&key, &sealed)?, data);
        assert!(keyring_cipher::open(&[8; 32], &sealed).is_err());
        sealed[24] ^= 0x80;
        assert!(keyring_cipher::open(&key, &sealed).is_err());
        Ok(())
    }

    #[cfg(windows)]
    #[test]
    fn local_credentials_are_encrypted_and_legacy_fields_still_load() -> Result<()> {
        let legacy = json!({"accounts":[{"id":"test","name":"Test","auth_mode":"api_key",
            "auth_data":{"type":"api_key","key":"fixture-key"},"created_at":"2026-01-01T00:00:00Z",
            "login_password":"fixture-login","totp_secret":"GEZDGNBV",
            "mail_login":{"address":"test@example.com","password":"fixture-mail"}}]});
        let store = decode(&serde_json::to_vec(&legacy)?)?;
        let encoded = encode(&store)?;
        let disk = std::str::from_utf8(&encoded)?;
        assert!(disk.contains(STORE_FIELD));
        for secret in ["fixture-login", "fixture-mail", "GEZDGNBV", "fixture-key"] {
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
        assert!(text.contains(STORE_FIELD));
        assert!(!text.contains("fixture-login"));
        assert!(!text.contains("fixture-mail"));
        migrate_file(&path)?;
        assert_eq!(std::fs::read(&path)?, migrated);
        Ok(())
    }
}
