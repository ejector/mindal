//! Where Mindal connects to a host: a Unix socket or a named pipe that only the user can open.
#[cfg(unix)]
mod unix;
#[cfg(unix)]
pub use unix::{Listener, Stream};
#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use windows::{Listener, Stream};
