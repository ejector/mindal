use crate::files::private_folder;
use std::io::{self, Read, Write};
use std::net::Shutdown;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::time::Duration;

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
        self.socket.accept().map(|(stream, _)| Stream(stream))
    }

    pub fn remove(&self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

/// One connection; several threads may read, write and close it at once.
pub struct Stream(UnixStream);

impl Stream {
    /// How long a read may wait.
    pub fn set_timeout(&self, timeout: Option<Duration>) -> io::Result<()> {
        self.0.set_read_timeout(timeout)
    }

    /// Ends what other threads read and write.
    pub fn close(&self) {
        let _ = self.0.shutdown(Shutdown::Both);
    }
}

impl Read for &Stream {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        (&self.0).read(buffer)
    }
}

impl Write for &Stream {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        (&self.0).write(bytes)
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
