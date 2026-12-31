//! A pseudo terminal of macOS and Linux.
use super::{thread, Input, Program, LAST_OUTPUT, QUIET};
use crate::protocol::{Args, Exit};
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::process::{Child, Command};
use std::ptr::null_mut;
use std::sync::{mpsc, Arc, Mutex, MutexGuard, PoisonError, Weak};
use std::time::{Duration, Instant};

pub struct Pty {
    pub(super) pid: u32,
    pub(super) input: Input,
    terminal: Arc<File>,
    /// The other end is watched by the threads that hold the terminal: a byte says that the
    /// program ended, and when this is dropped they let the terminal go.
    _signal: Arc<File>,
    held: Arc<Held>,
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
        let child = spawn(program, program_side)?;
        let pid = child.id();
        let held = Arc::new(Held { pid: pid as _, terminal: Arc::downgrade(&terminal), state: Mutex::default() });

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
        let of_child = held.clone();
        let threads = threads.and_then(|()| {
            thread("exit", move || {
                let how = of_child.wait(child);
                if let Some(signal) = ended.upgrade() {
                    let _ = signal.as_ref().write(&[0]);
                }
                let _ = all_read.recv();
                exit(how);
            })
        });
        // Without its threads the program cannot go on: the terminal closes here, and it ends.
        threads.map(|()| Self { pid, input, terminal, _signal: signal, held })
    }

    pub fn resize(&self, cols: u16, rows: u16) {
        let size = window_size(cols, rows);
        // SAFETY: the descriptor is open and the call only reads `size`.
        unsafe { libc::ioctl(self.terminal.as_raw_fd(), libc::TIOCSWINSZ as _, &size) };
    }

    /// Closes the terminal: the system sends the program a SIGHUP.
    pub fn hang_up(self) {
        self.held.note_front();
    }

    /// Ends the program also after `hang_up`.
    pub fn killer(&self) -> Killer {
        Killer(self.held.clone())
    }
}

/// Ends the program with SIGKILL, for when nobody can read the process table.
pub struct Killer(Arc<Held>);

impl Killer {
    /// Signals what is certainly the program's (`targets`); jobs in other groups stay.
    pub fn kill(&self) {
        self.0.note_front();
        // The lock keeps the program from being waited for between the choice and the signals.
        let mut state = self.0.lock();
        for group in targets(self.0.pid, state.is_reaped, state.front, sessions_in) {
            // SAFETY: a plain system call; the group is none of 0 and 1, which mean others.
            unsafe { libc::kill(-group, libc::SIGKILL) };
        }
        state.front = None;
    }

    /// The terminal has no process of its own.
    pub fn finish(&self) {}
}

/// The program's process. Until this one, its parent, has waited for it, the system gives its number
/// to no other process, group or session.
struct Held {
    pid: libc::pid_t,
    terminal: Weak<File>,
    state: Mutex<HeldState>,
}

#[derive(Default)]
struct HeldState {
    is_reaped: bool,
    /// The group in the terminal's foreground when that was last asked; it cannot be once the terminal is closed.
    front: Option<libc::pid_t>,
}

impl Held {
    fn lock(&self) -> MutexGuard<'_, HeldState> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn note_front(&self) {
        let Some(terminal) = self.terminal.upgrade() else { return };
        // SAFETY: the descriptor is open.
        let front = unsafe { libc::tcgetpgrp(terminal.as_raw_fd()) };
        if front > 0 {
            self.lock().front = Some(front);
        }
    }

    /// Returns how the program ended, when it has. After a hangup, while a program goes on that was in
    /// the foreground beside it, the ended one is not waited for: its number shows `Killer` whose that is.
    fn wait(&self, mut child: Child) -> Exit {
        let seen = when_ended(self.pid);
        let mut state = self.lock();
        if let Some(how) = seen.filter(|_| targets(self.pid, false, state.front, sessions_in).len() > 1) {
            return how;
        }
        let status = child.wait().unwrap_or_default();
        state.is_reaped = true;
        Exit { code: status.code().unwrap_or(0), signal: status.signal() }
    }
}

/// The process groups that are certainly the program's: its own, which it leads and cannot leave, and
/// the one in the foreground of its terminal, while a process of that is in the program's session. The
/// leader need not be there: it may have been the first program of a pipeline. All of a group are in one
/// session, and only who the program started can be in its session, so one shows it for all; the number
/// alone may be another group's by now. None once the program was waited for: its number may be
/// another's by then. `sessions_in`: the sessions of the processes that a group has.
fn targets(pid: libc::pid_t, is_reaped: bool, front: Option<libc::pid_t>, sessions_in: impl Fn(libc::pid_t) -> Vec<libc::pid_t>) -> Vec<libc::pid_t> {
    if is_reaped || pid <= 1 {
        return Vec::new();
    }
    let front = front.filter(|front| *front > 1 && *front != pid && sessions_in(*front).contains(&pid));
    std::iter::once(pid).chain(front).collect()
}

/// The sessions of the processes in a group, asked without `ps`; none when there is no process or it cannot be told.
#[cfg(target_os = "macos")]
fn sessions_in(group: libc::pid_t) -> Vec<libc::pid_t> {
    /// `PROC_PGRP_ONLY` of `sys/proc_info.h`.
    const OF_GROUP: u32 = 2;
    let mut pids = [0 as libc::pid_t; 1024];
    // SAFETY: the list is written up to its size, which is in bytes, as the answer is.
    let length = unsafe { libc::proc_listpids(OF_GROUP, group as u32, pids.as_mut_ptr().cast(), size_of_val(&pids) as _) };
    let count = length.max(0) as usize / size_of::<libc::pid_t>();
    // SAFETY: plain system calls. One that has ended since is in no session, and one that got its number is hardly in this group.
    let session = |pid: &libc::pid_t| unsafe { (libc::getpgid(*pid) == group).then(|| libc::getsid(*pid)) };
    pids.iter().take(count).filter(|pid| **pid > 0).filter_map(session).collect()
}

/// The sessions of the processes in a group, asked without `ps`; none when there is no process or it cannot be told.
#[cfg(not(target_os = "macos"))]
fn sessions_in(group: libc::pid_t) -> Vec<libc::pid_t> {
    let Ok(processes) = std::fs::read_dir("/proc") else { return Vec::new() };
    let is_process = |name: &std::ffi::OsStr| name.to_str().is_some_and(|name| name.bytes().all(|byte| byte.is_ascii_digit()));
    let of_processes = processes.flatten().filter(|entry| is_process(&entry.file_name()));
    // A name of any bytes may be in it.
    let session = |entry: std::fs::DirEntry| session_in(&String::from_utf8_lossy(&std::fs::read(entry.path().join("stat")).ok()?), group);
    of_processes.filter_map(session).collect()
}

/// The session that `/proc/<pid>/stat` tells of a process that is in this group and has not ended.
#[cfg_attr(target_os = "macos", allow(dead_code))]
fn session_in(stat: &str, group: libc::pid_t) -> Option<libc::pid_t> {
    // `<pid> (<name>) <state> <parent> <group> <session> ...`: the name may hold spaces and brackets.
    let mut fields = stat[stat.rfind(')')? + 1..].split_ascii_whitespace();
    let has_ended = matches!(fields.next()?, "Z" | "X" | "x");
    let is_in = fields.nth(1)?.parse() == Ok(group);
    fields.next()?.parse().ok().filter(|_| is_in && !has_ended)
}

/// Returns when a child has ended, and how, without waiting for it: its number stays its own. None when that cannot be told.
fn when_ended(pid: libc::pid_t) -> Option<Exit> {
    // SAFETY: zeros are valid, and the structure is written; its status is that of a child that ended.
    unsafe {
        let mut info: libc::siginfo_t = std::mem::zeroed();
        while libc::waitid(libc::P_PID, pid as _, &mut info, libc::WEXITED | libc::WNOWAIT) < 0 {
            if io::Error::last_os_error().kind() != io::ErrorKind::Interrupted {
                return None;
            }
        }
        let status = info.si_status();
        Some(if info.si_code == libc::CLD_EXITED { Exit { code: status & 0xFF, signal: None } } else { Exit { code: 0, signal: Some(status) } })
    }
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
    fn only_what_is_certainly_the_programs_is_killed() {
        // Nothing is signalled here. 100 is the program, and the groups 200 and 201 are in its session.
        let sessions_in = |group| match group {
            100 | 200 => vec![100],
            201 => vec![100, 100],
            300 => vec![300, 7],
            _ => Vec::new(),
        };
        let targets = |is_reaped, front| targets(100, is_reaped, front, sessions_in);
        assert_eq!(targets(false, None), [100]);
        assert_eq!(targets(false, Some(100)), [100]);
        assert_eq!(targets(false, Some(200)), [100, 200]);
        assert_eq!(targets(false, Some(201)), [100, 201]);
        // Somebody else has the number by now, or nobody.
        assert_eq!(targets(false, Some(300)), [100]);
        assert_eq!(targets(false, Some(400)), [100]);
        // Numbers with which `kill` means other processes.
        for front in [-1, 0, 1] {
            assert_eq!(super::targets(100, false, Some(front), |_| vec![100]), [100]);
            assert_eq!(super::targets(front, false, Some(200), |_| vec![front]), [0; 0]);
        }
        // The program was waited for: its number may be another's.
        assert_eq!(targets(true, Some(200)), [0; 0]);
    }

    #[test]
    fn the_system_tells_the_sessions_of_a_group() {
        // SAFETY: plain system calls.
        let (group, session) = unsafe { (libc::getpgrp(), libc::getsid(0)) };
        let sessions = sessions_in(group);
        assert!(!sessions.is_empty() && sessions.iter().all(|one| *one == session), "{sessions:?}, not {session}");
        // One whose leader has ended: `sh` starts `sleep` in the group that it leads itself.
        let mut leader = Command::new("/bin/sh").args(["-c", "sleep 600 >/dev/null 2>&1 & echo $!"]).process_group(0).stdout(std::process::Stdio::piped()).spawn().unwrap();
        let group = leader.id() as libc::pid_t;
        let mut member = String::new();
        leader.stdout.take().unwrap().read_to_string(&mut member).unwrap();
        leader.wait().unwrap();
        let sessions = sessions_in(group);
        // SAFETY: the group is that of `sleep`, which was started here and runs for minutes.
        assert_eq!(unsafe { libc::kill(-group, libc::SIGKILL) }, 0, "{member}");
        assert_eq!(sessions, [session]);
        let end = Instant::now() + Duration::from_secs(10);
        while !sessions_in(group).is_empty() {
            assert!(Instant::now() < end, "{member} is still there");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn a_process_of_linux_says_its_group_and_session() {
        assert_eq!(session_in("42 (a) b) S 1) S 7 200 100 34816 42 4194304", 200), Some(100));
        assert_eq!(session_in("42 (sh) R 7 200 100 34816 42 4194304", 201), None);
        // It has ended, and only waits to be noticed.
        assert_eq!(session_in("42 (sh) Z 7 200 100 34816 42 4194304", 200), None);
        for broken in ["", "42 (sh", "42 (sh) S", "42 (sh) S 7 200", "42 (sh) S 7 x y"] {
            assert_eq!(session_in(broken, 200), None, "{broken}");
        }
    }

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
