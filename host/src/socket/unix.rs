use crate::files::private_folder;
use std::io::{self, Read, Write};
use std::net::Shutdown;
use std::os::fd::AsRawFd;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// The longest path used in the data folder: macOS allows 104 bytes, Linux 108.
const MAX_PATH: usize = 100;

pub struct Listener {
    socket: UnixListener,
    path: PathBuf,
}

impl Listener {
    /// Listens in `folder`, or in a private folder under `/tmp` when the path would be too long.
    /// `random` keeps the name apart from that of an earlier host of the session.
    pub fn new(folder: &Path, session: &str, random: &str) -> io::Result<Self> {
        let name = format!("{session}-{}.sock", &random[..8]);
        let mut path = folder.join(&name);
        if path.as_os_str().len() > MAX_PATH {
            // SAFETY: the call has no conditions.
            let folder = PathBuf::from(format!("/tmp/mindal-{}", unsafe { libc::geteuid() }));
            private_folder(&folder)?;
            path = folder.join(&name);
        }
        let socket = UnixListener::bind(&path)?;
        // Nobody else can reach it before that: the folder is private.
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
        Ok(Self { socket, path })
    }

    pub fn address(&self) -> String {
        self.path.to_string_lossy().into_owned()
    }

    pub fn accept(&self) -> io::Result<Stream> {
        self.socket.accept().and_then(|(socket, _)| Stream::new(socket))
    }

    pub fn remove(&self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

/// One connection. One thread reads it, others may write, finish and close it meanwhile.
pub struct Stream {
    socket: UnixStream,
    /// Closing the first makes the second one ready: it wakes the thread that reads.
    finish: UnixStream,
    finished: UnixStream,
}

impl Stream {
    fn new(socket: UnixStream) -> io::Result<Self> {
        let (finish, finished) = UnixStream::pair()?;
        Ok(Self { socket, finish, finished })
    }

    /// Waits for the next bytes and reads them; 0 at the end. None when the stream was told to
    /// finish.
    pub(super) fn read(&self, buffer: &mut [u8], deadline: Option<Instant>) -> io::Result<Option<usize>> {
        loop {
            let watch = |socket: &UnixStream| libc::pollfd { fd: socket.as_raw_fd(), events: libc::POLLIN, revents: 0 };
            let mut sockets = [watch(&self.socket), watch(&self.finished)];
            let timeout = match deadline.map(|deadline| deadline.saturating_duration_since(Instant::now())) {
                None => -1,
                Some(Duration::ZERO) => return Err(io::ErrorKind::TimedOut.into()),
                Some(left) => left.as_millis() as libc::c_int + 1,
            };
            // SAFETY: the array lives during the call. A signal that interrupts it shows as
            // nothing ready.
            unsafe { libc::poll(sockets.as_mut_ptr(), sockets.len() as _, timeout) };
            if sockets[1].revents != 0 {
                return Ok(None);
            }
            if sockets[0].revents != 0 {
                return self.read_available(buffer).map(Some);
            }
        }
    }

    /// How many bytes can be read without waiting.
    pub(super) fn available(&self) -> io::Result<usize> {
        let mut length: libc::c_int = 0;
        // SAFETY: the call writes one number.
        let result = unsafe { libc::ioctl(self.socket.as_raw_fd(), libc::FIONREAD as _, &mut length) };
        if result < 0 { Err(io::Error::last_os_error()) } else { Ok(length as usize) }
    }

    pub(super) fn read_available(&self, buffer: &mut [u8]) -> io::Result<usize> {
        (&self.socket).read(buffer)
    }

    /// The client closed its end.
    pub fn is_gone(&self) -> bool {
        // Without POLLIN macOS tells nothing.
        let mut socket = libc::pollfd { fd: self.socket.as_raw_fd(), events: libc::POLLIN, revents: 0 };
        // SAFETY: the structure lives during the call, which does not wait.
        unsafe { libc::poll(&mut socket, 1, 0) > 0 && socket.revents & libc::POLLHUP != 0 }
    }

    /// Nothing is written any more, and only what the client has sent until now is read.
    pub fn finish(&self) {
        let _ = self.finish.shutdown(Shutdown::Both);
        let _ = self.socket.shutdown(Shutdown::Write);
    }

    /// Ends the connection, also for a thread that writes.
    pub fn close(&self) {
        let _ = self.socket.shutdown(Shutdown::Both);
    }
}

impl Write for &Stream {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        (&self.socket).write(bytes)
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
