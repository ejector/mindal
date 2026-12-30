//! What the terminal and the pipe of Windows share.
use std::io;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use windows_sys::Win32::Foundation::{FILETIME, HANDLE};
use windows_sys::Win32::System::Threading::{GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};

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

/// A process, to ask for its time and for `access`. While it is open, no other one gets its number.
pub fn open_process(pid: u32, access: u32) -> io::Result<OwnedHandle> {
    // SAFETY: a call without conditions; the handle is owned.
    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | access, 0, pid) };
    if process.is_null() { Err(io::Error::last_os_error()) } else { Ok(own(process)) }
}

/// When a process was made, in units of 100 ns since 1601; none when that cannot be read. With the
/// PID it tells a process from every other one.
pub fn created(process: &OwnedHandle) -> Option<u64> {
    const NONE: FILETIME = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
    let (mut created, mut others) = (NONE, [NONE; 3]);
    let [exited, kernel, user] = &mut others;
    // SAFETY: the handle is open and the four times are written.
    check(unsafe { GetProcessTimes(raw(process), &mut created, exited, kernel, user) }).ok()?;
    Some(u64::from(created.dwHighDateTime) << 32 | u64::from(created.dwLowDateTime))
}
