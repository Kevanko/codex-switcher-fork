//! Tauri commands module

pub mod account;
pub mod autologin;
pub mod claude_token;
pub mod gateway;
pub mod mail;
pub mod oauth;
pub mod process;
pub mod tray;
pub mod usage;
pub mod quota;
pub mod profiles;
pub mod linked_accounts;
pub mod zcode;

pub(crate) async fn run_blocking<T: Send + 'static>(
    operation: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(operation).await.map_err(|error| error.to_string())?
}

pub use account::*;
pub use autologin::*;
pub use claude_token::*;
pub use gateway::*;
pub use mail::*;
pub use oauth::*;
pub use process::*;
pub use tray::*;
pub use usage::*;
pub use zcode::*;
