use crate::win::{check, own, raw, wide};
use std::io::{self, Write};
use std::os::windows::io::OwnedHandle;
use std::path::Path;
use std::ptr::{null, null_mut};
use std::sync::{Mutex, PoisonError};
use std::time::Instant;
use windows_sys::Win32::Foundation::{
    LocalFree, ERROR_BROKEN_PIPE, ERROR_IO_PENDING, ERROR_NO_DATA, ERROR_PIPE_CONNECTED, INVALID_HANDLE_VALUE, WAIT_OBJECT_0,
    WAIT_TIMEOUT,
};
use windows_sys::Win32::Security::Authorization::{ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW};
use windows_sys::Win32::Security::{GetTokenInformation, TokenUser, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER};
use windows_sys::Win32::Storage::FileSystem::{
    ReadFile, WriteFile, FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OVERLAPPED, PIPE_ACCESS_DUPLEX,
};
use windows_sys::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, PeekNamedPipe, PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS,
    PIPE_TYPE_BYTE, PIPE_UNLIMITED_INSTANCES, PIPE_WAIT,
};
use windows_sys::Win32::System::Threading::{
    CreateEventW, GetCurrentProcess, OpenProcessToken, SetEvent, WaitForMultipleObjects, WaitForSingleObject, INFINITE,
};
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
        let connected = run(&next, None, None, |overlapped| unsafe { ConnectNamedPipe(raw(&next), overlapped) });
        match connected {
            // With ERROR_NO_DATA the client left already: what it wrote is still to be read.
            Err(error) if ![ERROR_PIPE_CONNECTED, ERROR_NO_DATA].map(|code| Some(code as i32)).contains(&error.raw_os_error()) => {
                unsafe { DisconnectNamedPipe(raw(&next)) };
                return Err(error);
            }
            _ => {}
        }
        // Without another end this one waits for the client that comes after this.
        match create(&self.name, 0) {
            Ok(another) => Stream::new(std::mem::replace(&mut next, another)),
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

/// An event that stays signalled once it is.
fn event() -> io::Result<OwnedHandle> {
    // SAFETY: the event has no name; the handle is owned when there is one.
    let event = unsafe { CreateEventW(null(), 1, 0, null()) };
    check(i32::from(!event.is_null()))?;
    Ok(own(event))
}

/// Runs an operation of a pipe to its end and returns how many bytes it moved; None when `stop`
/// came first. What it works on must live until then, so it is cancelled and waited for when it is
/// stopped or late.
fn run(pipe: &OwnedHandle, stop: Option<&OwnedHandle>, deadline: Option<Instant>, start: impl FnOnce(*mut OVERLAPPED) -> i32) -> io::Result<Option<usize>> {
    let done = event()?;
    // SAFETY: the structure outlives the operation, as is said above.
    unsafe {
        let mut overlapped: OVERLAPPED = std::mem::zeroed();
        overlapped.hEvent = raw(&done);
        if start(&mut overlapped) == 0 {
            let error = io::Error::last_os_error();
            if error.raw_os_error() != Some(ERROR_IO_PENDING as i32) {
                return Err(error);
            }
        }
        let timeout = deadline.map_or(INFINITE, |deadline| deadline.saturating_duration_since(Instant::now()).as_millis() as u32 + 1);
        let events = [raw(&done), stop.map_or(null_mut(), raw)];
        // The first of those that are signalled counts.
        let which = WaitForMultipleObjects(1 + u32::from(stop.is_some()), events.as_ptr(), 0, timeout);
        if which != WAIT_OBJECT_0 {
            CancelIoEx(raw(pipe), &overlapped);
        }
        let mut length = 0;
        // It may have been done before it could be cancelled.
        match check(GetOverlappedResult(raw(pipe), &overlapped, &mut length, 1)) {
            Ok(()) => Ok(Some(length as usize)),
            Err(error) if which == WAIT_OBJECT_0 => Err(error),
            Err(_) if which == WAIT_TIMEOUT => Err(io::ErrorKind::TimedOut.into()),
            Err(_) => Ok(None),
        }
    }
}

/// One connection. One thread reads it, others may write, finish and close it meanwhile.
pub struct Stream {
    pipe: OwnedHandle,
    finished: OwnedHandle,
}

impl Stream {
    fn new(pipe: OwnedHandle) -> io::Result<Self> {
        Ok(Self { pipe, finished: event()? })
    }

    /// Waits for the next bytes and reads them; 0 at the end. None when the stream was told to
    /// finish.
    pub(super) fn read(&self, buffer: &mut [u8], deadline: Option<Instant>) -> io::Result<Option<usize>> {
        if deadline.is_some_and(|deadline| deadline <= Instant::now()) {
            return Err(io::ErrorKind::TimedOut.into());
        }
        // A read of what is there is done at once, before `run` looks at the event.
        // SAFETY: the handle is open.
        if unsafe { WaitForSingleObject(raw(&self.finished), 0) } == WAIT_OBJECT_0 {
            return Ok(None);
        }
        let (at, length) = (buffer.as_mut_ptr(), buffer.len().min(BUFFER as usize) as u32);
        // SAFETY: `run` returns only when the operation is over.
        end_as_0(run(&self.pipe, Some(&self.finished), deadline, |overlapped| unsafe { ReadFile(raw(&self.pipe), at, length, null_mut(), overlapped) }))
    }

    fn peek(&self) -> io::Result<usize> {
        let mut length = 0;
        // SAFETY: the call writes one number and no data.
        check(unsafe { PeekNamedPipe(raw(&self.pipe), null_mut(), 0, null_mut(), &mut length, null_mut()) })?;
        Ok(length as usize)
    }

    /// How many bytes can be read without waiting.
    pub(super) fn available(&self) -> io::Result<usize> {
        end_as_0(self.peek().map(Some)).map(Option::unwrap_or_default)
    }

    pub(super) fn read_available(&self, buffer: &mut [u8]) -> io::Result<usize> {
        let (at, length) = (buffer.as_mut_ptr(), buffer.len().min(BUFFER as usize) as u32);
        // SAFETY: as in `read`.
        let read = run(&self.pipe, None, None, |overlapped| unsafe { ReadFile(raw(&self.pipe), at, length, null_mut(), overlapped) });
        end_as_0(read).map(Option::unwrap_or_default)
    }

    /// The client closed its end, and everything was read.
    pub fn is_gone(&self) -> bool {
        self.peek().is_err()
    }

    /// Nothing is written any more, and only what the client has sent until now is read.
    pub fn finish(&self) {
        // SAFETY: the handle is open.
        unsafe { SetEvent(raw(&self.finished)) };
    }

    /// Ends the connection, also for a thread that writes. What was not read is lost with it.
    pub fn close(&self) {
        // SAFETY: the handle is open.
        unsafe { DisconnectNamedPipe(raw(&self.pipe)) };
    }
}

/// The client is gone and everything was read: that is the end, not an error.
fn end_as_0(result: io::Result<Option<usize>>) -> io::Result<Option<usize>> {
    match result {
        Err(error) if error.raw_os_error() == Some(ERROR_BROKEN_PIPE as i32) => Ok(Some(0)),
        result => result,
    }
}

impl Write for &Stream {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        let (at, length) = (bytes.as_ptr(), bytes.len().min(BUFFER as usize) as u32);
        // SAFETY: as in `read`.
        let written = run(&self.pipe, Some(&self.finished), None, |overlapped| unsafe { WriteFile(raw(&self.pipe), at, length, null_mut(), overlapped) })?;
        written.ok_or_else(|| io::ErrorKind::BrokenPipe.into())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
