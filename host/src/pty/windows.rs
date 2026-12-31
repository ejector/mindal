//! A pseudo console (ConPTY) of Windows.
use super::programs::{belonging, in_console, Place, Process};
use super::{command_line, thread, Input, Program, LAST_OUTPUT, QUIET};
use crate::protocol::Exit;
use crate::win::{check, created, open_process, own, raw, wide};
use std::collections::{BTreeMap, HashMap};
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::windows::io::OwnedHandle;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::ptr::{null, null_mut};
use std::sync::{mpsc, Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};
use windows_sys::Wdk::System::Threading::{NtQueryInformationProcess, PROCESSINFOCLASS};
use windows_sys::Win32::Foundation::{ERROR_INVALID_PARAMETER, FILETIME, INVALID_HANDLE_VALUE, WAIT_OBJECT_0};
use windows_sys::Win32::System::Console::{
    AttachConsole, ClosePseudoConsole, CreatePseudoConsole, FreeConsole, GetConsoleProcessList, GetConsoleWindow, ResizePseudoConsole,
    SetConsoleCtrlHandler, COORD, HPCON, PSEUDOCONSOLE_INHERIT_CURSOR,
};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows_sys::Win32::System::Pipes::CreatePipe;
use windows_sys::Win32::System::SystemInformation::GetSystemTimeAsFileTime;
use windows_sys::Win32::System::Threading::{
    CreateProcessW, DeleteProcThreadAttributeList, GetCurrentProcessId, GetExitCodeProcess, InitializeProcThreadAttributeList,
    TerminateProcess, UpdateProcThreadAttribute, WaitForSingleObject, CREATE_NO_WINDOW, CREATE_UNICODE_ENVIRONMENT,
    EXTENDED_STARTUPINFO_PRESENT, INFINITE, PROCESS_INFORMATION, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
    PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, STARTF_USESTDHANDLES, STARTUPINFOEXW,
};

const PIPE_BUFFER: u32 = 128 << 10;

/// How long the processes of a session may take to end by themselves when it is closed.
const GRACE: Duration = Duration::from_secs(2);

/// How often it is looked meanwhile for what they have started since.
const LOOK_AGAIN: Duration = Duration::from_millis(250);

/// How long the process that serves the console may go on when nobody is left in it.
const SERVER_GRACE: Duration = Duration::from_millis(500);

/// How long a new process may take until it is in its console.
const STARTING: Duration = Duration::from_millis(500);

/// How long the output may take to end once the console is closed.
const LAST_FRAME: Duration = Duration::from_secs(5);

pub struct Pty {
    pub(super) pid: u32,
    pub(super) input: Input,
    process: Arc<OwnedHandle>,
    console: Arc<Console>,
}

/// The pseudo console, until it is closed.
struct Console {
    handle: Mutex<Option<HPCON>>,
    /// The process that serves it, and when it was made. Held open, it keeps its number, which with that
    /// time tells the processes in the console from all others (`in_console`), also after the close.
    server: Option<(u32, u64, OwnedHandle)>,
}

impl Console {
    fn close(&self) {
        let console = self.handle.lock().unwrap_or_else(PoisonError::into_inner).take();
        if let Some(console) = console {
            // SAFETY: it was open, and nobody else can close it now. It may wait until the
            // output was read, so the lock is free by then.
            unsafe { ClosePseudoConsole(console) };
        }
    }
}

impl Drop for Console {
    fn drop(&mut self) {
        self.close();
    }
}

impl Pty {
    /// `output` gets what the program prints; `exit` comes after the last of it.
    pub fn start(
        program: &Program,
        mut output: impl FnMut(&[u8]) + Send + 'static,
        exit: impl FnOnce(Exit) + Send + 'static,
    ) -> Result<Self, String> {
        let file = find(&program.file, &program.env).ok_or_else(|| format!("File not found: {}", program.file))?;
        let system = |error: io::Error| format!("no terminal: {error}");
        let (console_input, to) = pipe().map_err(system)?;
        let (from, console_output) = pipe().map_err(system)?;
        let (mut to, mut from) = (File::from(to), File::from(from));
        let flags = if program.keep_text { PSEUDOCONSOLE_INHERIT_CURSOR } else { 0 };
        let mut console: HPCON = 0;
        // SAFETY: the handles are open; the console takes copies of them.
        let result = unsafe { CreatePseudoConsole(size(program.cols, program.rows), raw(&console_input), raw(&console_output), flags, &mut console) };
        if result < 0 {
            return Err(format!("no terminal: error {result:#x}"));
        }
        let held = Arc::new(Console { handle: Mutex::new(Some(console)), server: console_server() });

        // A process that was started detached ignores Ctrl+C, and its programs inherit that.
        // SAFETY: without a handler the call only brings the default back.
        unsafe { SetConsoleCtrlHandler(None, 0) };
        let (process, pid) = spawn(&file, program, console).map_err(|error| format!("Cannot create process, error code: {}", error.raw_os_error().unwrap_or(0)))?;
        // Ours would keep the output open after the console's end.
        drop((console_input, console_output));
        let process = Arc::new(process);

        let last_output = Arc::new(Mutex::new(Instant::now()));
        let (done, all_read) = mpsc::channel();
        let seen = last_output.clone();
        let threads = thread("output", move || {
            let mut buffer = vec![0; 64 << 10];
            loop {
                match from.read(&mut buffer) {
                    Ok(0) => break,
                    Ok(length) => {
                        *seen.lock().unwrap_or_else(PoisonError::into_inner) = Instant::now();
                        output(&buffer[..length]);
                    }
                    Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                    Err(_) => break,
                }
            }
            let _ = done.send(());
        });
        let (input, write_input) = Input::new(move |bytes| to.write_all(bytes).is_ok());
        let threads = threads.and_then(|()| thread("input", write_input));
        let (ended, console) = (process.clone(), held.clone());
        let threads = threads.and_then(|()| {
            thread("exit", move || {
                let mut code = 0;
                // SAFETY: the handle is open.
                unsafe {
                    WaitForSingleObject(raw(&ended), INFINITE);
                    GetExitCodeProcess(raw(&ended), &mut code);
                }
                // The console paints its last frame a little later.
                let end = Instant::now() + LAST_OUTPUT;
                while Instant::now() < end {
                    let quiet = last_output.lock().unwrap_or_else(PoisonError::into_inner).max(end - LAST_OUTPUT).elapsed();
                    let Some(left) = QUIET.checked_sub(quiet).filter(|left| !left.is_zero()) else { break };
                    std::thread::sleep(left);
                }
                let _ = thread("close", move || console.close());
                let _ = all_read.recv_timeout(LAST_FRAME);
                exit(Exit { code: code as i32, signal: None });
            })
        });
        threads.map(|()| Self { pid, input, process, console: held })
    }

    pub fn resize(&self, cols: u16, rows: u16) {
        if let Some(console) = *self.console.handle.lock().unwrap_or_else(PoisonError::into_inner) {
            // SAFETY: the console is open while the lock is held.
            unsafe { ResizePseudoConsole(console, size(cols, rows)) };
        }
    }

    /// See `Killer`.
    pub fn killer(&self) -> Killer {
        Killer(self.console.clone())
    }

    /// Closes the console, which tells its processes to end, and ends those that do not in time.
    /// Returns when they are gone, with what they started meanwhile: it looks for new ones until
    /// all that it knows have ended and there is no other.
    pub fn hang_up(self) {
        let Some(time) = created(&self.process) else { return };
        let root = Held { pid: self.pid, time, process: self.process.clone() };
        let mut programs = Programs { root: self.pid, console: self.console.server.as_ref().map(|(pid, time, _)| (*pid, *time)), held: vec![root], failures: 0 };
        // Counted from here: whoever closes the session waits, and a look takes time too.
        let end = Instant::now() + GRACE;
        programs.look();
        let console = self.console.clone();
        let _ = thread("close", move || console.close());
        while Instant::now() < end + GRACE {
            let left = end.saturating_duration_since(Instant::now());
            programs.wait(left.min(LOOK_AGAIN));
            if left.is_zero() {
                programs.end();
            }
            // Only what still runs can start another.
            let have_ended = programs.have_ended();
            if !programs.look() && have_ended {
                break;
            }
        }
    }
}

/// What can be ended of a program also after its end or a hangup.
pub struct Killer(Arc<Console>);

impl Killer {
    /// Nothing is left for it: a hangup ends everything.
    pub fn kill(&self) {}

    /// Returns when the process that serves the console has ended, which it does by itself once the
    /// console is closed and nobody is in it. It is a process of the session too, made by the host and
    /// with its folder as the current one: the host goes last. One that takes too long is ended.
    pub fn finish(&self) {
        let Some((_, _, server)) = &self.0.server else { return };
        if !ended(server, SERVER_GRACE) {
            // SAFETY: the handle is open.
            unsafe { TerminateProcess(raw(server), 1) };
            ended(server, GRACE);
        }
    }
}

/// A process of the session. Held open, it keeps its number after its end.
struct Held {
    pid: u32,
    time: u64,
    process: Arc<OwnedHandle>,
}

/// The program of a session and what is known to end with it.
struct Programs {
    root: u32,
    /// The process that serves its console and when it was made, if that is known.
    console: Option<(u32, u64)>,
    held: Vec<Held>,
    failures: u32,
}

impl Programs {
    /// Looks for the processes that are not known yet. True when there are some, or may be.
    fn look(&mut self) -> bool {
        let Some(found) = self.ask() else {
            self.failures += 1;
            return self.failures < 3;
        };
        let known = self.held.len();
        for (pid, time) in found {
            if !self.held.iter().any(|held| (held.pid, held.time) == (pid, time)) {
                self.held.extend(open_same(pid, time).map(|process| Held { pid, time, process: Arc::new(process) }));
            }
        }
        self.held.len() > known
    }

    /// The programs that end with this one, as `print_programs` tells them, and when each was made.
    /// Another process asks: to look into a console, one has to leave its own and be in that.
    fn ask(&self) -> Option<Vec<(u32, u64)>> {
        let mut ask = Command::new(std::env::current_exe().ok()?);
        let (console, time) = self.console.unwrap_or_default();
        ask.args(["--programs", &self.root.to_string(), &format!("{console}:{time}")]);
        ask.args(self.held.iter().map(|held| format!("{}:{}", held.pid, held.time)));
        let answer = ask.creation_flags(CREATE_NO_WINDOW).output().ok().filter(|answer| answer.status.success())?;
        let program = |line: &str| Some((line.split('\t').next()?.parse().ok()?, line.rsplit('\t').next()?.parse().ok()?));
        Some(String::from_utf8(answer.stdout).ok()?.lines().filter_map(program).collect())
    }

    /// Waits until all have ended, but not longer than this.
    fn wait(&self, time: Duration) {
        let end = Instant::now() + time;
        for held in &self.held {
            ended(&held.process, end.saturating_duration_since(Instant::now()));
        }
    }

    fn have_ended(&self) -> bool {
        self.held.iter().all(|held| ended(&held.process, Duration::ZERO))
    }

    fn end(&self) {
        for held in self.held.iter().filter(|held| !ended(&held.process, Duration::ZERO)) {
            // SAFETY: the handle is open.
            unsafe { TerminateProcess(raw(&held.process), 1) };
        }
        self.wait(GRACE);
    }
}

/// The process with this number that was made at this time, to end it. It may have ended since, and
/// another have its number: then there is none. Held open, it keeps the number.
fn open_same(pid: u32, time: u64) -> Option<OwnedHandle> {
    let process = open_process(pid, PROCESS_SYNCHRONIZE | PROCESS_TERMINATE).ok()?;
    (created(&process) == Some(time)).then_some(process)
}

fn ended(process: &OwnedHandle, wait: Duration) -> bool {
    // SAFETY: the handle is open.
    unsafe { WaitForSingleObject(raw(process), wait.as_millis() as u32) == WAIT_OBJECT_0 }
}

fn size(cols: u16, rows: u16) -> COORD {
    COORD { X: cols as i16, Y: rows as i16 }
}

/// The two ends of a new pipe: to read from and to write to.
fn pipe() -> io::Result<(OwnedHandle, OwnedHandle)> {
    let (mut read, mut write) = (null_mut(), null_mut());
    // SAFETY: both handles are written and then owned.
    check(unsafe { CreatePipe(&mut read, &mut write, null(), PIPE_BUFFER) })?;
    Ok((own(read), own(write)))
}

/// The program's file: found by the exact name, in the folders of PATH.
fn find(file: &str, env: &BTreeMap<String, String>) -> Option<PathBuf> {
    let path = Path::new(file);
    if path.is_absolute() || path.has_root() {
        return path.is_file().then(|| path.into());
    }
    let folders = env.iter().find(|(name, _)| name.eq_ignore_ascii_case("PATH"))?.1;
    std::env::split_paths(folders).map(|folder| folder.join(path)).find(|path| path.is_file())
}

fn spawn(file: &Path, program: &Program, console: HPCON) -> io::Result<(OwnedHandle, u32)> {
    // SAFETY: zeros are valid for both structures.
    let (mut startup, mut started): (STARTUPINFOEXW, PROCESS_INFORMATION) = unsafe { std::mem::zeroed() };
    startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    // Without this and with no handles, the program could get those of this process.
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;

    let mut length = 0;
    // SAFETY: the first call only tells the length, the second one writes that much.
    unsafe { InitializeProcThreadAttributeList(null_mut(), 1, 0, &mut length) };
    let mut attributes = vec![0u64; length.div_ceil(size_of::<u64>())];
    startup.lpAttributeList = attributes.as_mut_ptr().cast();
    check(unsafe { InitializeProcThreadAttributeList(startup.lpAttributeList, 1, 0, &mut length) })?;

    let file = wide(&file.to_string_lossy());
    let mut line = wide(&command_line(&program.file, &program.args));
    let environment = environment(&program.env);
    let folder = wide(&program.cwd);
    // SAFETY: everything lives during the calls; the value of this attribute is the console itself.
    let result = unsafe {
        let set = UpdateProcThreadAttribute(
            startup.lpAttributeList,
            0,
            PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE as usize,
            console as *const _,
            size_of::<HPCON>(),
            null_mut(),
            null(),
        );
        let result = check(set).and_then(|()| {
            check(CreateProcessW(
                file.as_ptr(),
                line.as_mut_ptr(),
                null(),
                null(),
                0,
                EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT,
                environment.as_ptr().cast(),
                folder.as_ptr(),
                &startup.StartupInfo,
                &mut started,
            ))
        });
        DeleteProcThreadAttributeList(startup.lpAttributeList);
        result
    };
    result.map(|()| {
        drop(own(started.hThread));
        (own(started.hProcess), started.dwProcessId)
    })
}

/// `name=value` texts, each with a 0 at its end, and one more after the last.
fn environment(variables: &BTreeMap<String, String>) -> Vec<u16> {
    let mut block: Vec<u16> = variables.iter().flat_map(|(name, value)| wide(&format!("{name}={value}"))).collect();
    if block.is_empty() {
        block.push(0);
    }
    block.push(0);
    block
}

/// `mindal-host --programs <pid> [<console>:<time> <pid>:<time>...]`: the programs that end with the
/// program `pid` of a session, each on a line with its PID, its parent's, its name and when it was made.
/// They are the others in its console, and what these started in a console without a window (a job of
/// PowerShell). A program with a window of its own or without any console goes on by itself. False
/// when they cannot be told.
///
/// The host that closes the session names the process that serves the console (0 when it does not know
/// it), and what it has found before: the console may be closed by then, and `pid` and others have
/// ended. It holds them all open.
pub fn print_programs(args: &[&str]) -> bool {
    let Some(pid) = args.first().and_then(|pid| pid.parse().ok()) else { return false };
    let mut given = args.iter().skip(1).filter_map(|one| {
        let (pid, time) = one.split_once(':')?;
        Some((pid.parse().ok()?, time.parse().ok()?))
    });
    let (console, earlier): (Option<(u32, u64)>, Vec<(u32, u64)>) = (given.next(), given.collect());
    let end = Instant::now() + STARTING;
    loop {
        let Some((lines, is_starting)) = list_programs(pid, console, &earlier) else { return false };
        // What is starting is asked about again: soon it is in its console, or it has a window or none.
        if is_starting && Instant::now() < end {
            std::thread::sleep(Duration::from_millis(20));
            continue;
        }
        return io::stdout().write_all(lines.as_bytes()).is_ok();
    }
}

/// The lines of `print_programs`, and whether something is still starting; none when they cannot be told.
fn list_programs(pid: u32, console: Option<(u32, u64)>, earlier: &[(u32, u64)]) -> Option<(String, bool)> {
    // All are held open before the system is asked about them: what it says of a number is then
    // said of the process whose time was read. One that starts meanwhile has no time, and may be
    // started by one of these.
    let open = |entry: &PROCESSENTRY32W| {
        let process = open_process(entry.th32ProcessID, 0).ok()?;
        created(&process).map(|time| (entry.th32ProcessID, (process, time)))
    };
    let held: HashMap<u32, (OwnedHandle, u64)> = processes()?.iter().filter_map(open).collect();
    let inside: Vec<u32> = match console {
        // 0 is no process: those without a console are in none together.
        Some((server, time)) if server != 0 => {
            // Those that were found before count anyway, and a console that closes is better not asked.
            let is_new = |(pid, (process, time)): &(&u32, &(OwnedHandle, u64))| !earlier.contains(&(**pid, *time)) && console_of(process) == Some(server);
            let noted: Vec<_> = held.iter().filter(is_new).map(|(pid, (_, time))| (*pid, *time)).collect();
            in_console(time, &noted, || attached(pid))
        }
        _ => attached(pid),
    };
    let now = processes()?;
    if console.is_none() && !inside.contains(&pid) {
        return None;
    }
    let list: Vec<Process> = now
        .iter()
        .map(|entry| {
            let created = held.get(&entry.th32ProcessID).map(|(_, time)| *time);
            Process { pid: entry.th32ProcessID, parent: entry.th32ParentProcessID, name: name(entry), created }
        })
        .collect();
    let place = |process: &Process| held.get(&process.pid).map_or(Place::Apart, |(handle, time)| place(process, handle, *time));
    let (programs, is_starting) = belonging(pid, &inside, earlier, &list, place);
    let line = |Process { pid, parent, name, created }: &Process| format!("{pid}\t{parent}\t{name}\t{}\n", created.unwrap_or_default());
    Some((programs.into_iter().map(line).collect(), is_starting))
}

fn name(entry: &PROCESSENTRY32W) -> String {
    let length = entry.szExeFile.iter().position(|unit| *unit == 0).unwrap_or(entry.szExeFile.len());
    String::from_utf16_lossy(&entry.szExeFile[..length])
}

fn serves_a_console(name: &str) -> bool {
    ["conhost.exe", "openconsole.exe"].iter().any(|server| name.eq_ignore_ascii_case(server))
}

/// The process that serves the pseudo console which this process has just made: its newest child.
fn console_server() -> Option<(u32, u64, OwnedHandle)> {
    // SAFETY: a call without conditions.
    let this = unsafe { GetCurrentProcessId() };
    let start = created(&open_process(this, 0).ok()?)?;
    let servers = processes()?.into_iter().filter(|entry| entry.th32ParentProcessID == this && serves_a_console(&name(entry)));
    let opened = servers.filter_map(|entry| {
        let process = open_process(entry.th32ProcessID, PROCESS_SYNCHRONIZE | PROCESS_TERMINATE).ok()?;
        Some((created(&process).filter(|time| *time >= start)?, entry.th32ProcessID, process))
    });
    opened.max_by_key(|(time, ..)| *time).map(|(time, pid, process)| (pid, time, process))
}

/// The number of the process that serves the console of a process: 0 when it has no console. None
/// when it is in none yet, or has a window and is no program for a console, or it cannot be told.
///
/// The system notes that number when a process enters a console, and keeps it when the console is
/// closed: alone it does not say which of two consoles, one after the other, is meant (`in_console`).
/// Windows describes this only in its own code (`AttachConsole` asks for it); without an answer only
/// what is found through the parents is known here.
fn console_of(process: &OwnedHandle) -> Option<u32> {
    /// `ProcessConsoleHostProcess`.
    const CONSOLE_HOST: PROCESSINFOCLASS = 49;
    /// The low bits are no part of the number. This one: the process has been given its console, or none.
    const IS_SETTLED: usize = 1;
    let mut server = 0usize;
    // SAFETY: the handle is open and the number is written.
    let status = unsafe { NtQueryInformationProcess(raw(process), CONSOLE_HOST, (&raw mut server).cast(), size_of::<usize>() as u32, null_mut()) };
    (status >= 0 && server & IS_SETTLED != 0).then_some((server & !3) as u32)
}

/// Where a process runs that was made at `time`.
fn place(process: &Process, handle: &OwnedHandle, time: u64) -> Place {
    if console_of(handle).is_none() && !serves_a_console(&process.name) {
        let mut now = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
        // SAFETY: the time is written.
        unsafe { GetSystemTimeAsFileTime(&mut now) };
        let now = u64::from(now.dwHighDateTime) << 32 | u64::from(now.dwLowDateTime);
        // In units of 100 ns.
        if now.saturating_sub(time) < STARTING.as_micros() as u64 * 10 {
            return Place::Starting;
        }
    }
    if is_hidden(process.pid) { Place::Hidden } else { Place::Apart }
}

/// Whether a process was there at this time, in milliseconds since 1970. One that was made later, or
/// whose time cannot be read, is another one or may be.
fn was_there(process: &OwnedHandle, there_at: u64) -> bool {
    /// 1970 in the units and from the start of `created`.
    const EPOCH: u64 = 116_444_736_000_000_000;
    created(process).is_some_and(|time| time.saturating_sub(EPOCH) / 10_000 <= there_at)
}

/// `mindal-host --end <pid> <time>`: ends a process that was there at that time (`was_there`), and
/// returns whether it is gone. Another one is let alone.
pub fn end_process(pid: u32, there_at: u64) -> bool {
    let process = match open_process(pid, PROCESS_SYNCHRONIZE | PROCESS_TERMINATE) {
        Ok(process) => process,
        // There is none with this number.
        Err(error) => return error.raw_os_error() == Some(ERROR_INVALID_PARAMETER as i32),
    };
    if !was_there(&process, there_at) {
        return false;
    }
    // SAFETY: the handle is open.
    unsafe { TerminateProcess(raw(&process), 1) };
    ended(&process, GRACE)
}

/// `mindal-host --running <pid>:<time>...`: the PIDs of those that were there at that time (`was_there`)
/// and still run, each on a line. Only tests ask for it. False when an argument makes no sense.
pub fn print_running(args: &[&str]) -> bool {
    let mut lines = String::new();
    for one in args {
        let Some((pid, time)) = one.split_once(':').and_then(|(pid, time)| Some((pid.parse().ok()?, time.parse().ok()?))) else { return false };
        // One that has ended can still be opened while somebody else has it open.
        if open_process(pid, PROCESS_SYNCHRONIZE).is_ok_and(|process| was_there(&process, time) && !ended(&process, Duration::ZERO)) {
            lines += &format!("{pid}\n");
        }
    }
    io::stdout().write_all(lines.as_bytes()).is_ok()
}

/// The processes of the console that `pid` runs in, without this one; none when they cannot be told.
fn attached(pid: u32) -> Vec<u32> {
    let mut pids = vec![0; 1024];
    // SAFETY: the list is written up to its length.
    let count = unsafe {
        FreeConsole();
        if AttachConsole(pid) == 0 {
            return Vec::new();
        }
        let count = GetConsoleProcessList(pids.as_mut_ptr(), pids.len() as u32) as usize;
        FreeConsole();
        count
    };
    // A count over the length says that the list was too short, and nothing is in it.
    pids.truncate(if count > pids.len() { 0 } else { count });
    // SAFETY: the call has no conditions.
    pids.retain(|pid| *pid != unsafe { GetCurrentProcessId() });
    pids
}

/// Whether `pid` runs in a console that has no window.
fn is_hidden(pid: u32) -> bool {
    // SAFETY: the calls have no conditions.
    unsafe {
        FreeConsole();
        let is_hidden = AttachConsole(pid) != 0 && GetConsoleWindow().is_null();
        FreeConsole();
        is_hidden
    }
}

/// All processes of the system.
fn processes() -> Option<Vec<PROCESSENTRY32W>> {
    // SAFETY: the snapshot is checked and then owned; an entry is written up to the size it says.
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return None;
        }
        let snapshot = own(snapshot);
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = size_of::<PROCESSENTRY32W>() as u32;
        let mut found = Vec::new();
        let mut is_there = Process32FirstW(raw(&snapshot), &mut entry);
        while is_there != 0 {
            found.push(entry);
            is_there = Process32NextW(raw(&snapshot), &mut entry);
        }
        Some(found)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opens_a_process_only_with_the_time_that_it_was_made_at() {
        let mut child = Command::new("cmd.exe").arg("/d").stdin(std::process::Stdio::piped()).creation_flags(CREATE_NO_WINDOW).spawn().unwrap();
        let pid = child.id();
        let time = created(&open_process(pid, 0).unwrap()).unwrap();
        assert!(open_same(pid, time).is_some());
        // As if the one that was listed had ended, and this one had got its number.
        assert!(open_same(pid, time - 1).is_none());
        child.kill().unwrap();
        child.wait().unwrap();
    }
}
