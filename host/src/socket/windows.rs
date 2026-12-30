use crate::win::{check, own, raw, wide};
use std::io::{self, Read, Write};
use std::os::windows::io::OwnedHandle;
use std::path::Path;
use std::ptr::{null, null_mut};
use std::sync::{Mutex, PoisonError};
use std::time::Duration;
use windows_sys::Win32::Foundation::{
    LocalFree, ERROR_BROKEN_PIPE, ERROR_IO_PENDING, ERROR_PIPE_CONNECTED, INVALID_HANDLE_VALUE, WAIT_TIMEOUT,
};
use windows_sys::Win32::Security::Authorization::{ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW};
use windows_sys::Win32::Security::{GetTokenInformation, TokenUser, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER};
use windows_sys::Win32::Storage::FileSystem::{
    ReadFile, WriteFile, FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OVERLAPPED, PIPE_ACCESS_DUPLEX,
};
use windows_sys::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE,
    PIPE_UNLIMITED_INSTANCES, PIPE_WAIT,
};
use windows_sys::Win32::System::Threading::{CreateEventW, GetCurrentProcess, OpenProcessToken, WaitForSingleObject, INFINITE};
use windows_sys::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};

const BUFFER: u32 = 64 << 10;

pub struct Listener {
    name: String,
    /// The end that waits for the next connection. There is always one, so that a client never
    /// finds no pipe.
    next: Mutex<OwnedHandle>,
}

impl Listener {
    /// Listens on a pipe with a random name.
    pub fn new(_folder: &Path, _session: &str, random: &str) -> io::Result<Self> {
        let name = format!(r"\\.\pipe\mindal-host-{random}");
        let next = Mutex::new(create(&name, FILE_FLAG_FIRST_PIPE_INSTANCE)?);
        Ok(Self { name, next })
    }

    pub fn address(&self) -> String {
        self.name.clone()
    }

    pub fn accept(&self) -> io::Result<Stream> {
        let mut next = self.next.lock().unwrap_or_else(PoisonError::into_inner);
        let connected = run(&next, None, |overlapped| unsafe { ConnectNamedPipe(raw(&next), overlapped) });
        match connected {
            Err(error) if error.raw_os_error() != Some(ERROR_PIPE_CONNECTED as i32) => {
                // A client that came and left already; the pipe must be made free again.
                unsafe { DisconnectNamedPipe(raw(&next)) };
                return Err(error);
            }
            _ => {}
        }
        // Without another end this one waits for the client that comes after this.
        match create(&self.name, 0) {
            Ok(another) => Ok(Stream { pipe: std::mem::replace(&mut next, another), timeout: Mutex::new(None) }),
            Err(error) => {
                unsafe { DisconnectNamedPipe(raw(&next)) };
                Err(error)
            }
        }
    }

    /// The pipe goes with the process.
    pub fn remove(&self) {}
}

/// One end of the pipe, which only this user can open.
fn create(name: &str, first: u32) -> io::Result<OwnedHandle> {
    // Full access for the user and nobody else; without it others could read.
    let access = wide(&format!("D:P(A;;GA;;;{})", user()?));
    let mut descriptor = null_mut();
    // SAFETY: the text ends with 0; the descriptor is freed below.
    check(unsafe { ConvertStringSecurityDescriptorToSecurityDescriptorW(access.as_ptr(), 1, &mut descriptor, null_mut()) })?;
    let security = SECURITY_ATTRIBUTES { nLength: size_of::<SECURITY_ATTRIBUTES>() as u32, lpSecurityDescriptor: descriptor, bInheritHandle: 0 };
    // SAFETY: the name and the descriptor live during the call.
    let (pipe, error) = unsafe {
        let pipe = CreateNamedPipeW(
            wide(name).as_ptr(),
            PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | first,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
            PIPE_UNLIMITED_INSTANCES,
            BUFFER,
            BUFFER,
            0,
            &security,
        );
        let error = io::Error::last_os_error();
        LocalFree(descriptor);
        (pipe, error)
    };
    if pipe == INVALID_HANDLE_VALUE { Err(error) } else { Ok(own(pipe)) }
}

/// The user's SID as text.
fn user() -> io::Result<String> {
    let mut token = null_mut();
    // SAFETY: the handle is written and then owned.
    check(unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) })?;
    let token = own(token);
    // Enough for the structure and the longest SID, and aligned for it.
    let (mut buffer, mut length) = ([0u64; 32], 0);
    // SAFETY: the call writes at most the size of the buffer.
    check(unsafe { GetTokenInformation(raw(&token), TokenUser, buffer.as_mut_ptr().cast(), size_of_val(&buffer) as u32, &mut length) })?;
    let mut text = null_mut();
    // SAFETY: the buffer holds a TOKEN_USER now, whose SID is in the buffer as well.
    check(unsafe { ConvertSidToStringSidW((*buffer.as_ptr().cast::<TOKEN_USER>()).User.Sid, &mut text) })?;
    // SAFETY: the text ends with 0 and is ours until `LocalFree`.
    unsafe {
        let length = (0..).take_while(|at| *text.add(*at) != 0).count();
        let sid = String::from_utf16_lossy(std::slice::from_raw_parts(text, length));
        LocalFree(text.cast());
        Ok(sid)
    }
}

/// Runs an operation of a pipe to its end and returns how many bytes it moved. What it works on
/// must live until then, so it is cancelled and waited for when the time is over.
fn run(pipe: &OwnedHandle, timeout: Option<Duration>, start: impl FnOnce(*mut OVERLAPPED) -> i32) -> io::Result<usize> {
    // SAFETY: the event has no name; the structure outlives the operation, as is said above.
    unsafe {
        let event = CreateEventW(null(), 1, 0, null());
        check(i32::from(!event.is_null()))?;
        let event = own(event);
        let mut overlapped: OVERLAPPED = std::mem::zeroed();
        overlapped.hEvent = raw(&event);
        if start(&mut overlapped) == 0 {
            let error = io::Error::last_os_error();
            if error.raw_os_error() != Some(ERROR_IO_PENDING as i32) {
                return Err(error);
            }
        }
        let timeout = timeout.map_or(INFINITE, |timeout| timeout.as_millis() as u32);
        let late = WaitForSingleObject(raw(&event), timeout) == WAIT_TIMEOUT;
        if late {
            CancelIoEx(raw(pipe), &overlapped);
        }
        let mut length = 0;
        let result = check(GetOverlappedResult(raw(pipe), &overlapped, &mut length, 1));
        if late && result.is_err() { Err(io::ErrorKind::TimedOut.into()) } else { result.map(|()| length as usize) }
    }
}

/// One connection; several threads may read, write and close it at once.
pub struct Stream {
    pipe: OwnedHandle,
    timeout: Mutex<Option<Duration>>,
}

impl Stream {
    /// How long a read may wait.
    pub fn set_timeout(&self, timeout: Option<Duration>) -> io::Result<()> {
        *self.timeout.lock().unwrap_or_else(PoisonError::into_inner) = timeout;
        Ok(())
    }

    /// Ends what other threads read and write.
    pub fn close(&self) {
        // SAFETY: the handle is open.
        unsafe { DisconnectNamedPipe(raw(&self.pipe)) };
    }
}

impl Read for &Stream {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let timeout = *self.timeout.lock().unwrap_or_else(PoisonError::into_inner);
        let (at, length) = (buffer.as_mut_ptr(), buffer.len().min(BUFFER as usize) as u32);
        // SAFETY: `run` returns only when the operation is over.
        match run(&self.pipe, timeout, |overlapped| unsafe { ReadFile(raw(&self.pipe), at, length, null_mut(), overlapped) }) {
            Err(error) if error.raw_os_error() == Some(ERROR_BROKEN_PIPE as i32) => Ok(0),
            result => result,
        }
    }
}

impl Write for &Stream {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        let (at, length) = (bytes.as_ptr(), bytes.len().min(BUFFER as usize) as u32);
        // SAFETY: as in `read`.
        run(&self.pipe, None, |overlapped| unsafe { WriteFile(raw(&self.pipe), at, length, null_mut(), overlapped) })
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
