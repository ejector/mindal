//! Where Mindal connects to a host: a Unix socket or a named pipe that only the user can open.
#[cfg(unix)]
mod unix;
#[cfg(unix)]
pub use unix::{Listener, Stream};
#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use windows::{Listener, Stream};

use std::io::{self, Read};
use std::time::Instant;

/// What comes over a connection, for the one thread that reads it.
pub struct Incoming<'a> {
    stream: &'a Stream,
    /// Reading fails after it.
    pub deadline: Option<Instant>,
    /// How much is still read, once the connection was told to finish.
    left: Option<usize>,
}

impl<'a> Incoming<'a> {
    pub fn new(stream: &'a Stream, deadline: Instant) -> Self {
        Self { stream, deadline: Some(deadline), left: None }
    }
}

impl Read for Incoming<'_> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let left = match self.left {
            Some(left) => left,
            None => match self.stream.read(buffer, self.deadline)? {
                Some(length) => return Ok(length),
                // What a client wrote before it went is here by now. One that is still there may
                // go on writing: that is not read.
                None => self.stream.available()?,
            },
        };
        let length = buffer.len().min(left);
        let length = if length == 0 { 0 } else { self.stream.read_available(&mut buffer[..length])? };
        self.left = Some(left - length);
        Ok(length)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::time::Duration;

    #[cfg(unix)]
    type Client = std::os::unix::net::UnixStream;
    #[cfg(windows)]
    type Client = std::fs::File;

    #[cfg(unix)]
    fn connect(address: &str) -> Client {
        Client::connect(address).unwrap()
    }
    #[cfg(windows)]
    fn connect(address: &str) -> Client {
        std::fs::OpenOptions::new().read(true).write(true).open(address).unwrap()
    }

    /// Runs a test with a listener of its own.
    fn with_listener(test: impl FnOnce(&Listener)) {
        static COUNT: AtomicU32 = AtomicU32::new(0);
        let name = format!("{:08x}{:08x}", std::process::id(), COUNT.fetch_add(1, Ordering::Relaxed));
        let folder = std::env::temp_dir().join(format!("mh-{name}"));
        std::fs::create_dir(&folder).unwrap();
        let listener = Listener::new(&folder, "s", &name).unwrap();
        test(&listener);
        listener.remove();
        std::fs::remove_dir(&folder).unwrap();
    }

    fn incoming(stream: &Stream) -> Incoming<'_> {
        Incoming::new(stream, Instant::now() + Duration::from_secs(10))
    }

    #[test]
    fn what_a_client_wrote_before_it_went_is_read() {
        with_listener(|listener| {
            for gone_before_accept in [false, true] {
                for finish in [false, true] {
                    let mut client = connect(&listener.address());
                    let early = (!gone_before_accept).then(|| listener.accept().unwrap());
                    client.write_all(b"the last words").unwrap();
                    drop(client);
                    let stream = early.unwrap_or_else(|| listener.accept().unwrap());
                    // With a pipe that is only known when everything was read.
                    assert!(cfg!(windows) || stream.is_gone());
                    assert!((&stream).write_all(b"nobody reads this").is_err());
                    if finish {
                        stream.finish();
                    }
                    let mut read = Vec::new();
                    incoming(&stream).read_to_end(&mut read).unwrap();
                    assert_eq!(read, b"the last words");
                    assert!(stream.is_gone());
                }
            }
        });
    }

    #[test]
    fn a_finished_connection_gives_what_is_there_and_ends() {
        with_listener(|listener| {
            let mut client = connect(&listener.address());
            let stream = listener.accept().unwrap();
            client.write_all(b"before").unwrap();
            assert!(!stream.is_gone());
            stream.finish();
            let (mut first, mut rest) = ([0; 2], Vec::new());
            let mut from = incoming(&stream);
            from.read_exact(&mut first).unwrap();
            client.write_all(b"after").unwrap();
            from.read_to_end(&mut rest).unwrap();
            assert_eq!((&first[..], &rest[..]), (&b"be"[..], &b"fore"[..]));
        });
    }

    #[test]
    fn finishing_wakes_threads_that_read_and_write() {
        with_listener(|listener| {
            let _client = connect(&listener.address());
            let stream = listener.accept().unwrap();
            std::thread::scope(|scope| {
                let read = scope.spawn(|| incoming(&stream).read_to_end(&mut Vec::new()));
                // More than what the system takes for a client that reads nothing.
                let written = scope.spawn(|| (&stream).write_all(&vec![0; 8 << 20]));
                std::thread::sleep(Duration::from_millis(100));
                stream.finish();
                assert_eq!(read.join().unwrap().unwrap(), 0);
                assert!(written.join().unwrap().is_err());
            });
        });
    }

    #[test]
    fn the_deadline_is_for_everything_that_is_read() {
        with_listener(|listener| {
            let mut client = connect(&listener.address());
            let stream = listener.accept().unwrap();
            let start = Instant::now();
            let mut from = Incoming::new(&stream, start + Duration::from_millis(300));
            let read = std::thread::scope(|scope| {
                scope.spawn(|| {
                    for _ in 0..10 {
                        let _ = client.write_all(b"x");
                        std::thread::sleep(Duration::from_millis(60));
                    }
                });
                from.read_exact(&mut [0; 10])
            });
            assert_eq!(read.unwrap_err().kind(), io::ErrorKind::TimedOut);
        });
    }

    /// Why a connection is only closed after everything was read.
    #[cfg(windows)]
    #[test]
    fn closing_a_pipe_loses_what_was_not_read() {
        with_listener(|listener| {
            let mut client = connect(&listener.address());
            let stream = listener.accept().unwrap();
            client.write_all(b"the last words").unwrap();
            drop(client);
            assert_eq!(stream.available().unwrap(), 14);
            stream.close();
            let mut read = Vec::new();
            assert!(incoming(&stream).read_to_end(&mut read).is_err());
            assert_eq!(read, b"");
        });
    }
}
