//! A pseudo console (ConPTY) of Windows.
use super::{command_line, thread, Input, Program, LAST_OUTPUT, QUIET};
use crate::protocol::Exit;
use crate::win::{check, own, raw, wide};
use std::collections::BTreeMap;
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::windows::io::OwnedHandle;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::ptr::{null, null_mut};
use std::sync::{mpsc, Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::{INVALID_HANDLE_VALUE, WAIT_OBJECT_0};
use windows_sys::Win32::System::Console::{
    AttachConsole, ClosePseudoConsole, CreatePseudoConsole, FreeConsole, GetConsoleProcessList, GetConsoleWindow, ResizePseudoConsole,
    SetConsoleCtrlHandler, COORD, HPCON, PSEUDOCONSOLE_INHERIT_CURSOR,
};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows_sys::Win32::System::Pipes::CreatePipe;
use windows_sys::Win32::System::Threading::{
    CreateProcessW, DeleteProcThreadAttributeList, GetCurrentProcessId, GetExitCodeProcess, InitializeProcThreadAttributeList,
    OpenProcess, TerminateProcess, UpdateProcThreadAttribute, WaitForSingleObject, CREATE_NO_WINDOW, CREATE_UNICODE_ENVIRONMENT,
    EXTENDED_STARTUPINFO_PRESENT, INFINITE, PROCESS_INFORMATION, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
    PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, STARTF_USESTDHANDLES, STARTUPINFOEXW,
};

const PIPE_BUFFER: u32 = 128 << 10;

/// How long the processes of a session may take to end by themselves when it is closed.
const GRACE: Duration = Duration::from_secs(2);

/// How long the output may take to end once the console is closed.
const LAST_FRAME: Duration = Duration::from_secs(5);

pub struct Pty {
    pub(super) pid: u32,
    pub(super) input: Input,
    process: Arc<OwnedHandle>,
    console: Arc<Console>,
}

/// The pseudo console, until it is closed.
struct Console(Mutex<Option<HPCON>>);

impl Console {
    fn close(&self) {
        let console = self.0.lock().unwrap_or_else(PoisonError::into_inner).take();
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
        let held = Arc::new(Console(Mutex::new(Some(console))));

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
        if let Some(console) = *self.console.0.lock().unwrap_or_else(PoisonError::into_inner) {
            // SAFETY: the console is open while the lock is held.
            unsafe { ResizePseudoConsole(console, size(cols, rows)) };
        }
    }

    /// Closes the console, which tells its processes to end, and ends those that do not in time.
    /// Returns when they are gone.
    pub fn hang_up(self) {
        if ended(&self.process, Duration::ZERO) {
            return;
        }
        // Held open, a process cannot give its number to another one.
        let processes: Vec<OwnedHandle> = programs(self.pid)
            .into_iter()
            .filter_map(|pid| {
                // SAFETY: a call without conditions; the handle is owned.
                let process = unsafe { OpenProcess(PROCESS_SYNCHRONIZE | PROCESS_TERMINATE, 0, pid) };
                (!process.is_null()).then(|| own(process))
            })
            .collect();
        let console = self.console.clone();
        let _ = thread("close", move || console.close());
        let end = Instant::now() + GRACE;
        for process in processes.iter().chain([self.process.as_ref()]) {
            if !ended(process, end.saturating_duration_since(Instant::now())) {
                // SAFETY: the handle is open.
                unsafe { TerminateProcess(raw(process), 1) };
                ended(process, GRACE);
            }
        }
    }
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

/// The PIDs of the programs that end with the program `pid`, as `print_programs` tells them. Only a
/// process inside a console can ask for them, and one that is inside is ended with it.
fn programs(pid: u32) -> Vec<u32> {
    let ask = || {
        let this = std::env::current_exe().ok()?;
        let answer = Command::new(this).args(["--programs", &pid.to_string()]).creation_flags(CREATE_NO_WINDOW).output().ok()?;
        let lines = String::from_utf8(answer.stdout).ok()?;
        Some(lines.lines().filter_map(|line| line.split('\t').next()?.parse().ok()).collect())
    };
    ask().unwrap_or_default()
}

/// `mindal-host --programs <pid>`: the programs that end with the program `pid` of a session, each
/// on a line with its PID, its parent's and its name. They are the others in its console, and what
/// these started in a console without a window (a job of PowerShell). A program with a window of
/// its own or without any console goes on by itself. False when they cannot be told.
pub fn print_programs(pid: u32) -> bool {
    let mut found = attached(pid);
    let Some(processes) = processes().filter(|_| found.contains(&pid)) else { return false };
    let mut next = 0;
    while let Some(&parent) = found.get(next) {
        next += 1;
        for child in processes.iter().filter(|process| process.th32ParentProcessID == parent).map(|process| process.th32ProcessID) {
            if !found.contains(&child) && is_hidden(child) {
                found.push(child);
            }
        }
    }
    let mut lines = String::new();
    for process in processes.iter().filter(|process| process.th32ProcessID != pid && found.contains(&process.th32ProcessID)) {
        let length = process.szExeFile.iter().position(|unit| *unit == 0).unwrap_or(process.szExeFile.len());
        let name = String::from_utf16_lossy(&process.szExeFile[..length]);
        lines += &format!("{}\t{}\t{name}\n", process.th32ProcessID, process.th32ParentProcessID);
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
