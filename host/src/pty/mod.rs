//! The program of a session in a pseudo terminal, started and ended as node-pty did it.
//!
//! `Pty::start` runs a program; its output and its end come in threads of their own. Dropping a
//! `Pty` closes the terminal, which tells the program to end.
#[cfg(unix)]
mod unix;
#[cfg(unix)]
pub use unix::Pty;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use windows::{print_console_processes, Pty};

use crate::protocol::Args;
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{mpsc, Arc};
use std::time::Duration;

pub struct Program {
    pub file: String,
    pub args: Args,
    pub cwd: String,
    pub env: BTreeMap<String, String>,
    pub cols: u16,
    pub rows: u16,
    /// The terminal shows text already, which must stay: ConPTY would clear it.
    pub keep_text: bool,
}

/// How long output may still come after the program ended: until it was quiet for a while, but not
/// longer than the second time. A job that it left behind may hold the terminal open and go on.
const QUIET: Duration = Duration::from_millis(200);
const LAST_OUTPUT: Duration = Duration::from_secs(2);

/// Most input that waits for a program which does not read it; what comes then is lost.
const MAX_WAITING_INPUT: usize = 64 << 20;
/// The same for the answers to its queries.
const MAX_WAITING_REPLIES: usize = 1 << 20;

/// Bytes on their way to the program: writing may block, so a thread does it.
struct Input {
    queue: mpsc::Sender<Vec<u8>>,
    waiting: Arc<AtomicUsize>,
}

impl Input {
    /// The second value gives `write` each piece, until the queue is dropped or a write fails.
    fn new(mut write: impl FnMut(&[u8]) -> bool + Send + 'static) -> (Self, impl FnOnce() + Send + 'static) {
        let (queue, pieces) = mpsc::channel::<Vec<u8>>();
        let waiting = Arc::new(AtomicUsize::new(0));
        let left = waiting.clone();
        let run = move || {
            for piece in pieces {
                if !write(&piece) {
                    break;
                }
                left.fetch_sub(piece.len(), Ordering::Relaxed);
            }
        };
        (Self { queue, waiting }, run)
    }

    fn push(&self, bytes: &[u8], limit: usize) {
        if self.waiting.load(Ordering::Relaxed) + bytes.len() > limit {
            return;
        }
        self.waiting.fetch_add(bytes.len(), Ordering::Relaxed);
        // It fails when the program is gone.
        let _ = self.queue.send(bytes.to_vec());
    }
}

impl Pty {
    pub fn pid(&self) -> u32 {
        self.pid
    }

    pub fn write(&self, input: &[u8]) {
        self.input.push(input, MAX_WAITING_INPUT);
    }

    pub fn reply(&self, reply: &str) {
        self.input.push(reply.as_bytes(), MAX_WAITING_REPLIES);
    }
}

/// Starts a thread; `std::thread::spawn` would panic when the system has none left.
fn thread(name: &str, run: impl FnOnce() + Send + 'static) -> Result<(), String> {
    let started = std::thread::Builder::new().name(name.into()).spawn(run);
    started.map(drop).map_err(|error| format!("no thread: {error}"))
}

/// The command line of a Windows program, quoted as `CommandLineToArgvW` reads it. An argument
/// that is in quotes already stays as it is, as in node-pty.
#[cfg_attr(unix, allow(dead_code))]
fn command_line(file: &str, args: &Args) -> String {
    let mut line = String::new();
    match args {
        Args::List(args) => {
            for arg in std::iter::once(file).chain(args.iter().map(String::as_str)) {
                if !line.is_empty() {
                    line.push(' ');
                }
                quote(arg, &mut line);
            }
        }
        Args::Line(rest) => {
            quote(file, &mut line);
            if !rest.is_empty() {
                line.push(' ');
                line += rest;
            }
        }
    }
    line
}

fn quote(arg: &str, line: &mut String) {
    let in_quotes = arg.len() > 1 && arg.starts_with('"') && arg.ends_with('"');
    let quotes = arg.is_empty() || (arg.contains([' ', '\t']) && arg.chars().nth(1).is_some() && !in_quotes);
    if quotes {
        line.push('"');
    }
    let mut backslashes = 0;
    for c in arg.chars() {
        match c {
            '\\' => backslashes += 1,
            '"' => {
                line.extend(std::iter::repeat('\\').take(backslashes + 1));
                backslashes = 0;
            }
            _ => backslashes = 0,
        }
        line.push(c);
    }
    if quotes {
        line.extend(std::iter::repeat('\\').take(backslashes));
        line.push('"');
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_command_line_is_quoted_as_windows_programs_read_it() {
        let list = |args: &[&str]| Args::List(args.iter().map(|arg| arg.to_string()).collect());
        // The expected ones are what node-pty's `argsToCommandLine` gives.
        for (file, args, expected) in [
            ("cmd.exe", list(&[]), r"cmd.exe"),
            (r"C:\Program Files\a.exe", list(&["one", "two words", ""]), r#""C:\Program Files\a.exe" one "two words" """#),
            ("a", list(&[r#"say "hi""#, r#"\"#, r"dir\", r"my dir\", r#"back\"slash"#]), r#"a "say \"hi\"" \ dir\ "my dir\\" back\\\"slash"#),
            ("a", list(&[r#""in quotes""#, "tab\there", " "]), "a \\\"in quotes\\\" \"tab\there\"  "),
            ("cmd.exe", Args::Line(r#"/d /s /c "echo "a b"""#.into()), r#"cmd.exe /d /s /c "echo "a b"""#),
            (r"C:\a b\cmd.exe", Args::Line(String::new()), r#""C:\a b\cmd.exe""#),
        ] {
            assert_eq!(command_line(file, &args), expected);
        }
    }
}
