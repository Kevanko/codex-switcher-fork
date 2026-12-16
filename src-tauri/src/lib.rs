//! Codex Switcher - Multi-account manager for Codex CLI

pub mod api;
pub mod applog;
pub mod auth;
mod backups;
pub mod commands;
pub mod totp;
pub mod types;
pub mod web;

/// Tests that point the data folder at a temporary directory take this lock: the environment
/// variable is process-wide.
#[cfg(test)]
pub(crate) static TEST_ENV: std::sync::Mutex<()> = std::sync::Mutex::new(());


use commands::{
    add_account_from_file, add_claude_account_from_active_session,
    add_claude_account_from_file, cancel_login, check_claude_file_status,
    check_codex_file_status, check_codex_processes, clear_claude_active_session, complete_login,
    complete_reauth_login, add_codex_account_from_active_session,
    activate_gateway_account, add_gateway_account, deactivate_gateway, delete_account, delete_gateway_account, export_accounts_full_encrypted_file, export_accounts_slim_text, export_account_json, import_account_json, set_account_mail, check_mail_login, auto_relogin, set_account_login_password, clear_account_deactivated, fetch_login_code, fetch_login_code_with, remove_account_and_session,
    get_active_account_info, get_gateway_key_secret,
    get_masked_account_ids, get_usage, import_accounts_full_encrypted_file,
    import_accounts_slim_text, list_accounts, list_gateway_accounts,
    refresh_account_metadata, refresh_all_accounts_usage, refresh_usage_stream, refresh_tray_menu, rename_account,
    rename_gateway_account, set_masked_account_ids,
    activate_claude_token_account, add_claude_token_account, create_claude_token_account,
    deactivate_claude_token, delete_claude_token_account, get_claude_token_secret,
    list_claude_token_accounts, rename_claude_token_account,
    set_tray_mode_enabled, setup_tray, start_login, switch_account,
    update_active_claude_account_from_file, warmup_account, warmup_all_accounts,
    list_zcode_accounts, capture_zcode_account, activate_zcode_account, delete_zcode_account,
    rename_zcode_account, import_zcode_account_from_file,
};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // Tray mode hides the window instead of quitting, so clicking the
        // shortcut again used to start a second process — and a second tray
        // icon. Hand the launch to the instance already running instead.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            let _ = commands::tray::show_main_window(app);
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .setup(|app| {
            // Reconcile the Claude-auth environment with the selected state on
            // launch: if no CLI token is active, wipe any
            // stray override env var (a leftover ANTHROPIC_API_KEY from another
            // tool / shared folder, or vars left by a previous crash) so a regular
            // OAuth account isn't silently shadowed ("connectors disabled … takes
            // precedence"). Best-effort, off the UI thread.
            std::thread::spawn(|| {
                #[cfg(windows)]
                if commands::process::resume_interrupted_replay().is_err() {
                    crate::applog::log("WARN","Pending local drafts could not be restored on startup");
                }
                if let Err(error) = auth::storage::migrate_local_sign_in_fields() {
                    crate::applog::log("WARN", &format!("Sign-in storage migration: {error:#}"));
                }
                backups::start_periodic();
                if let Err(error) = backups::snapshot_on_startup() {
                    crate::applog::log("WARN", &format!("Account backup: {error:#}"));
                }
                if let Ok(store) = crate::auth::load_accounts() {
                    if store.active_gateway_id.is_none() && store.active_claude_token_id.is_none() {
                        let _ = crate::commands::gateway::clear_claude_auth_overrides();
                    }
                }
            });

            #[cfg(desktop)]
            setup_tray(app)?;
            #[cfg(desktop)]
            app.handle()
                .plugin(tauri_plugin_updater::Builder::new().build())?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            // Account management
            list_accounts,
            get_active_account_info,
            add_account_from_file,
            add_claude_account_from_file,
            switch_account,
            backups::trash::list_trash,
            backups::trash::restore_trashed,
            backups::trash::forget_trashed,
            backups::list_backups,
            backups::create_backup,
            backups::restore_backup,
            backups::delete_backup,
            totp::get_totp_code,
            totp::set_totp_secret,
            delete_account,
            rename_account,
            export_accounts_slim_text,
            import_accounts_slim_text,
            export_account_json,
            set_account_mail,
            commands::mail::save_sign_in_details,
            check_mail_login,
            auto_relogin,
            clear_account_deactivated,
            applog::log_event,
            applog::read_app_log,
            set_account_login_password,
            fetch_login_code,
            fetch_login_code_with,
            import_account_json,
            remove_account_and_session,
            export_accounts_full_encrypted_file,
            import_accounts_full_encrypted_file,
            // Masked accounts
            get_masked_account_ids,
            set_masked_account_ids,
            // Tray
            commands::tray::hide_to_tray,
            set_tray_mode_enabled,
            refresh_tray_menu,
            // OAuth
            start_login,
            complete_login,
            complete_reauth_login,
            cancel_login,
            // Usage
            commands::quota::start_quota_window,
            commands::quota::redeem_quota_reset,
            get_usage,
            refresh_account_metadata,
            refresh_all_accounts_usage, refresh_usage_stream,
            warmup_account,
            warmup_all_accounts,
            // Process detection
            check_codex_processes,
            // Claude credentials reconciliation
            check_claude_file_status,
            check_codex_file_status,
            add_codex_account_from_active_session,
            add_claude_account_from_active_session,
            update_active_claude_account_from_file,
            clear_claude_active_session,
            // Anthropic-compatible gateway accounts (GLM via z.ai/OpenRouter)
            commands::linked_accounts::list_linked_accounts,
            commands::linked_accounts::native_opencode_limits,
            commands::linked_accounts::set_account_link,
            commands::linked_accounts::switch_opencode_login,
            commands::zcode::has_zcode_login,
            commands::profiles::list_cli_profiles,
            commands::profiles::list_other_details,
            commands::profiles::save_other_details,
            commands::profiles::read_other_usage,
            commands::profiles::save_cli_profile,
            commands::profiles::delete_cli_profile,
            commands::profiles::launch_cli_profile,
            list_gateway_accounts,
            add_gateway_account,
            rename_gateway_account,
            delete_gateway_account,
            activate_gateway_account,
            deactivate_gateway,
            get_gateway_key_secret,
            // Claude CLI long-lived token accounts (setup-token)
            list_claude_token_accounts,
            add_claude_token_account,
            create_claude_token_account,
            rename_claude_token_account,
            delete_claude_token_account,
            activate_claude_token_account,
            deactivate_claude_token,
            get_claude_token_secret,
            // ZCode local sign-in snapshots
            list_zcode_accounts,
            capture_zcode_account,
            activate_zcode_account,
            delete_zcode_account,
            rename_zcode_account,
            import_zcode_account_from_file,
        ])
        .build(tauri::generate_context!())
        .expect("error while running tauri application")
        .run(|app, event| {
            // Take the tray icon down ourselves on the way out. Windows only
            // reaps an icon whose owner vanished when the shell next looks at
            // the notification area, which is why killed instances leave behind
            // ghosts that disappear one by one as the mouse passes over them.
            if matches!(event, tauri::RunEvent::Exit) {
                if let Some(tray) = app.tray_by_id("codex-switcher-tray") {
                    let _ = tray.set_visible(false);
                }
                app.remove_tray_by_id("codex-switcher-tray");
            }
        });
}

/// Reuse connections and bound the time OAuth and usage calls can hold a lock.
pub(crate) fn http_client() -> anyhow::Result<&'static reqwest::Client> {
    static HTTP: std::sync::OnceLock<Result<reqwest::Client, reqwest::Error>> = std::sync::OnceLock::new();
    HTTP.get_or_init(|| reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(10))
        .timeout(std::time::Duration::from_secs(30))
        .build())
        .as_ref()
        .map_err(|error| anyhow::anyhow!("Could not initialize the HTTP client: {error}"))
}
