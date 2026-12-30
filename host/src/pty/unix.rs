//! A pseudo terminal of macOS and Linux.
use super::{thread, Input, Program, LAST_OUTPUT, QUIET};
use crate::protocol::{Args, Exit};
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::process::{Child, Command};
use std::ptr::null_mut;
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

pub struct Pty {
    pub(super) pid: u32,
    pub(super) input: Input,
    terminal: Arc<File>,
    /// The other end is watched by the threads that hold the terminal: a byte says that the
    /// program ended, and when this is dropped they let the terminal go.
    _signal: Arc<File>,
}

impl Pty {
    /// `output` gets what the program prints; `exit` comes after the last of it.
    pub fn start(
        program: &Program,
        output: impl FnMut(&[u8]) + Send + 'static,
        exit: impl FnOnce(Exit) + Send + 'static,
    ) -> Result<Self, String> {
        let system = |error: io::Error| format!("no terminal: {error}");
        let (terminal, program_side) = open(program.cols, program.rows).map_err(system)?;
        let terminal = Arc::new(File::from(terminal));
        let (signalled, signal) = pipe().map_err(system)?;
        let (signalled, signal) = (Arc::new(File::from(signalled)), Arc::new(File::from(signal)));
        let mut child = spawn(program, program_side)?;
        let pid = child.id();

        let (done, all_read) = mpsc::channel();
        let (from, stop) = (terminal.clone(), signalled.clone());
        let threads = thread("output", move || {
            read(&from, &stop, output);
            drop(from);
            let _ = done.send(());
        });
        let to = terminal.clone();
        let (input, write_input) = Input::new(move |bytes| write(&to, &signalled, bytes));
        let threads = threads.and_then(|()| thread("input", write_input));
        // Weak: when the `Pty` is dropped the threads let the terminal go, while the program,
        // which may ignore that, is still waited for.
        let ended = Arc::downgrade(&signal);
        let threads = threads.and_then(|()| {
            thread("exit", move || {
                let status = child.wait();
                if let Some(signal) = ended.upgrade() {
                    let _ = signal.as_ref().write(&[0]);
                }
                let _ = all_read.recv();
                let status = status.unwrap_or_default();
                exit(Exit { code: status.code().unwrap_or(0), signal: status.signal() });
            })
        });
        // Without its threads the program cannot go on: the terminal closes here, and it ends.
        threads.map(|()| Self { pid, input, terminal, _signal: signal })
    }

    pub fn resize(&self, cols: u16, rows: u16) {
        let size = window_size(cols, rows);
        // SAFETY: the descriptor is open and the call only reads `size`.
        unsafe { libc::ioctl(self.terminal.as_raw_fd(), libc::TIOCSWINSZ as _, &size) };
    }

    /// Closes the terminal: the system sends the program a SIGHUP.
    pub fn hang_up(self) {}
}

fn window_size(cols: u16, rows: u16) -> libc::winsize {
    libc::winsize { ws_col: cols, ws_row: rows, ws_xpixel: 0, ws_ypixel: 0 }
}

fn check(result: libc::c_int) -> io::Result<libc::c_int> {
    if result < 0 { Err(io::Error::last_os_error()) } else { Ok(result) }
}

/// Takes over two new descriptors, which no program may inherit.
fn own([first, second]: [libc::c_int; 2]) -> io::Result<(OwnedFd, OwnedFd)> {
    // SAFETY: they are open and belong to nobody else.
    let both = unsafe { (OwnedFd::from_raw_fd(first), OwnedFd::from_raw_fd(second)) };
    for fd in [first, second] {
        check(unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) })?;
    }
    Ok(both)
}

fn pipe() -> io::Result<(OwnedFd, OwnedFd)> {
    let mut ends = [-1; 2];
    // SAFETY: there is room for both descriptors.
    check(unsafe { libc::pipe(ends.as_mut_ptr()) })?;
    own(ends)
}

/// A new terminal: our side, which never blocks, and the program's.
fn open(cols: u16, rows: u16) -> io::Result<(OwnedFd, OwnedFd)> {
    let (mut ours, mut theirs) = (-1, -1);
    let (mut settings, mut size) = (settings(), window_size(cols, rows));
    // SAFETY: the descriptors are written, the settings and the size only read.
    check(unsafe { libc::openpty(&mut ours, &mut theirs, null_mut(), &mut settings, &mut size) })?;
    let both = own([ours, theirs])?;
    check(unsafe { libc::fcntl(ours, libc::F_SETFL, libc::fcntl(ours, libc::F_GETFL) | libc::O_NONBLOCK) })?;
    Ok(both)
}

/// The settings of a terminal; macOS's own ones lack IUTF8, without which a
/// backspace in `cat` leaves a half of a character.
fn settings() -> libc::termios {
    use libc::*;
    // SAFETY: all zeros are a valid value.
    let mut settings: termios = unsafe { std::mem::zeroed() };
    settings.c_iflag = ICRNL | IXON | IXANY | IMAXBEL | BRKINT | IUTF8;
    settings.c_oflag = OPOST | ONLCR;
    settings.c_cflag = CREAD | CS8 | HUPCL;
    settings.c_lflag = ICANON | ISIG | IEXTEN | ECHO | ECHOE | ECHOK | ECHOKE | ECHOCTL;
    #[allow(unused_mut)]
    let mut keys = vec![
        (VEOF, 4),
        (VEOL, 0xFF),
        (VEOL2, 0xFF),
        (VERASE, 0x7F),
        (VWERASE, 23),
        (VKILL, 21),
        (VREPRINT, 18),
        (VINTR, 3),
        (VQUIT, 0x1C),
        (VSUSP, 26),
        (VSTART, 17),
        (VSTOP, 19),
        (VLNEXT, 22),
        (VDISCARD, 15),
        (VMIN, 1),
        (VTIME, 0),
    ];
    #[cfg(target_os = "macos")]
    keys.extend([(VDSUSP, 25), (VSTATUS, 20)]);
    for (key, value) in keys {
        settings.c_cc[key] = value;
    }
    // SAFETY: `settings` is a valid value.
    unsafe {
        cfsetispeed(&mut settings, B38400);
        cfsetospeed(&mut settings, B38400);
    }
    settings
}

/// Starts the program with the terminal as its own one.
fn spawn(program: &Program, terminal: OwnedFd) -> Result<Child, String> {
    let Args::List(args) = &program.args else { return Err("the arguments must be a list".into()) };
    if let Err(error) = std::fs::read_dir(&program.cwd) {
        // A folder that cannot be listed can still be entered.
        if error.kind() != io::ErrorKind::PermissionDenied {
            return Err(format!("cannot open the folder {}: {error}", program.cwd));
        }
    }
    let start = |file: &str, first: &[&str]| {
        let mut command = Command::new(file);
        command.args(first).args(args).current_dir(&program.cwd).env_clear().envs(&program.env).env("PWD", &program.cwd);
        command.stdin(terminal.try_clone()?).stdout(terminal.try_clone()?).stderr(terminal.try_clone()?);
        // SAFETY: only calls that are allowed between fork and exec.
        unsafe { command.pre_exec(take_terminal) };
        command.spawn()
    };
    let started = start(&program.file, &[]).or_else(|error| match error.raw_os_error() {
        // A script without `#!`: macOS runs it with sh, and so does glibc, but not musl.
        Some(libc::ENOEXEC) if program.file.contains('/') => start("/bin/sh", &[&program.file]),
        _ => Err(error),
    });
    started.map_err(|error| format!("{}: {error}", program.file))
}

/// In the new process: gives it a session with the terminal on its stdin, and signals as a program
/// expects them, whatever this process does with them.
fn take_terminal() -> io::Result<()> {
    // SAFETY: plain system calls.
    unsafe {
        check(libc::setsid())?;
        check(libc::ioctl(0, libc::TIOCSCTTY as _, 0))?;
        for signal in 1..=64 {
            // It refuses the numbers that are no signals, and those that cannot be changed.
            libc::signal(signal, libc::SIG_DFL);
        }
        let mut none = std::mem::zeroed();
        libc::sigemptyset(&mut none);
        libc::pthread_sigmask(libc::SIG_SETMASK, &none, null_mut());
    }
    Ok(())
}

/// Waits until the terminal is ready for `events` or `stop` for reading, for ever without a
/// timeout. Returns which of the two is ready.
fn wait(terminal: &File, events: libc::c_short, stop: Option<&File>, timeout: Option<Duration>) -> (bool, bool) {
    let watch = |file: &File, events| libc::pollfd { fd: file.as_raw_fd(), events, revents: 0 };
    let mut files = [watch(terminal, events), watch(stop.unwrap_or(terminal), if stop.is_some() { libc::POLLIN } else { events })];
    let timeout = timeout.map_or(-1, |timeout| timeout.as_millis() as libc::c_int);
    // SAFETY: the array lives during the call. A signal that interrupts it shows as nothing ready.
    unsafe { libc::poll(files.as_mut_ptr(), files.len() as _, timeout) };
    (files[0].revents != 0, stop.is_some() && files[1].revents != 0)
}

/// Whether an operation may be tried again.
fn again(error: &io::Error) -> bool {
    matches!(error.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted)
}

/// When the thread that reads the terminal rests. A program that prints line by line would wake it
/// for every line, which costs far more than what is done with the line; after a short rest there
/// are many. One that prints so much that it had to wait for the end of a rest gets none for a while.
#[derive(Default)]
struct Rests {
    /// When the last piece came.
    last: Option<Instant>,
    rested: bool,
    /// So many pieces are read without a rest.
    without: u32,
}

impl Rests {
    const TIME: Duration = Duration::from_micros(50);
    /// Pieces that come further apart than this do not get more by a rest.
    const APART: Duration = Duration::from_micros(500);
    /// A piece of this size is a large one: on macOS no more fits into the terminal's buffer.
    const LARGE: usize = 1024;
    const PAUSED: u32 = 256;

    /// Whether to rest after a piece of this length that came now.
    fn after(&mut self, length: usize, now: Instant) -> bool {
        if self.rested && length >= Self::LARGE {
            self.without = Self::PAUSED;
        }
        let close = self.last.replace(now).is_some_and(|last| now.saturating_duration_since(last) < Self::APART);
        self.rested = close && length < Self::LARGE && self.without == 0;
        self.without = self.without.saturating_sub(1);
        self.rested
    }
}

/// Reads the terminal until nobody has it open on the other side, `stop` is closed, or the program
/// ended (`stop` has a byte) and its last output is there.
fn read(terminal: &File, mut stop: &File, mut output: impl FnMut(&[u8])) {
    let mut buffer = vec![0; 64 << 10];
    let mut from = terminal;
    let mut rests = Rests::default();
    let mut read_on = || match from.read(&mut buffer) {
        Ok(length) => {
            output(&buffer[..length]);
            if length > 0 && rests.after(length, Instant::now()) {
                std::thread::sleep(Rests::TIME);
            }
            length > 0
        }
        // At the end Linux says EIO, macOS that there is nothing.
        Err(error) => again(&error),
    };
    loop {
        let (ready, stopped) = wait(terminal, libc::POLLIN, Some(stop), None);
        if stopped {
            break;
        }
        if ready && !read_on() {
            return;
        }
    }
    if !matches!(stop.read(&mut [0]), Ok(1)) {
        return;
    }
    let end = Instant::now() + LAST_OUTPUT;
    while Instant::now() < end && wait(terminal, libc::POLLIN, None, Some(QUIET)).0 && read_on() {}
}

/// Writes all of the input, however long the program takes to read it. False when the terminal is
/// closed or the program ended.
fn write(mut terminal: &File, stop: &File, mut input: &[u8]) -> bool {
    while !input.is_empty() {
        match terminal.write(input) {
            Ok(length) => input = &input[length..],
            Err(error) if again(&error) => {
                if wait(terminal, libc::POLLOUT, Some(stop), None).1 {
                    return false;
                }
            }
            Err(_) => return false,
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reading_rests_after_small_pieces_that_come_close_together() {
        let start = Instant::now();
        let rested = |rests: &mut Rests, pieces: &[(u64, usize)]| -> Vec<bool> {
            pieces.iter().map(|(at, length)| rests.after(*length, start + Duration::from_micros(*at))).collect()
        };
        let large = Rests::LARGE;
        let mut rests = Rests::default();
        // The first one says nothing yet, nor does one that comes late.
        assert_eq!(rested(&mut rests, &[(0, 6), (10, 6), (90, 700), (590, 6), (600, 6)]), [false, true, true, false, true]);
        // After a rest the buffer was full: the program had to wait.
        assert_eq!(rested(&mut rests, &[(700, large)]), [false]);
        assert_eq!(rested(&mut rests, &[(710, 6); Rests::PAUSED as usize]), [vec![false; Rests::PAUSED as usize - 1], vec![true]].concat());
        // Without a rest before it, a large piece says nothing.
        assert_eq!(rested(&mut Rests::default(), &[(0, large), (1, large), (2, 6)]), [false, false, true]);
    }
}
