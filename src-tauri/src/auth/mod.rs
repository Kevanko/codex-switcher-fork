//! Authentication module

pub mod oauth_server;
pub mod storage;
pub(crate) mod credential_storage;
pub(crate) mod desktop_state;
pub mod switcher;
pub mod token_refresh;

pub use oauth_server::*;
pub use storage::*;
pub use switcher::*;
pub use token_refresh::*;
