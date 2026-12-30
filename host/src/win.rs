//! What the terminal and the pipe of Windows share.
use std::io;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use windows_sys::Win32::Foundation::HANDLE;

/// Text as Windows takes it.
pub fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain([0]).collect()
}

/// The error of a call that returned 0.
pub fn check(result: i32) -> io::Result<()> {
    if result == 0 { Err(io::Error::last_os_error()) } else { Ok(()) }
}

/// Takes over a new handle.
pub fn own(handle: HANDLE) -> OwnedHandle {
    // SAFETY: every caller passes a handle that a call just returned to it.
    unsafe { OwnedHandle::from_raw_handle(handle) }
}

pub fn raw(handle: &OwnedHandle) -> HANDLE {
    handle.as_raw_handle()
}
