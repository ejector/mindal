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
