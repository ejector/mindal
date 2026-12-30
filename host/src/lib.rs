//! `mindal-host`: one session's program and screen, which outlive Mindal. `PROTOCOL.md` says how
//! Mindal starts it and talks to it.
pub mod client;
pub mod colors;
pub mod ffi;
pub mod files;
pub mod keep;
pub mod osc;
pub mod parser;
pub mod protocol;
pub mod pty;
pub mod screen;
pub mod session;
pub mod socket;
pub mod window;
#[cfg(windows)]
mod win;
