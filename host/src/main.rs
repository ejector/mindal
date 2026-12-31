//! `mindal-host`: holds one session's program and screen, so that both outlive Mindal.
#![cfg_attr(windows, windows_subsystem = "windows")]
use mindal_host::protocol::Request;
use mindal_host::session::{Session, VERSION};
use mindal_host::screen;
use std::io::{self, Read, Write};
use std::path::Path;

fn main() {
    let mut given = std::env::args_os().skip(1);
    if given.next().is_some_and(|first| first == "keep") {
        std::process::exit(mindal_host::keep::run(given));
    }
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.iter().map(String::as_str).collect::<Vec<_>>()[..] {
        ["--version"] => println!("mindal-host {VERSION} (libghostty-vt {})", screen::library_version()),
        #[cfg(windows)]
        ["--programs", ref program @ ..] => std::process::exit(if mindal_host::pty::print_programs(program) { 0 } else { 1 }),
        #[cfg(windows)]
        ["--created", ref processes @ ..] => std::process::exit(if mindal_host::pty::print_created(processes) { 0 } else { 1 }),
        #[cfg(windows)]
        ["--end", pid, time] => {
            let is_gone = pid.parse().is_ok_and(|pid| time.parse().is_ok_and(|time| mindal_host::pty::end_process(pid, time)));
            std::process::exit(if is_gone { 0 } else { 1 });
        }
        [folder, session] if !folder.starts_with('-') => match start(Path::new(folder), session) {
            Ok(session) => system::serve(&session),
            Err(error) => {
                // Nobody may be there to read it.
                let _ = writeln!(io::stderr(), "mindal-host: {error}");
                std::process::exit(1);
            }
        },
        _ => {
            eprintln!("usage: mindal-host <data folder> <session id>  (the request comes on stdin)\n       mindal-host keep <data folder> <arguments of the CLI>\n       mindal-host --version");
            std::process::exit(2);
        }
    }
}

fn start(folder: &Path, id: &str) -> io::Result<std::sync::Arc<Session>> {
    let invalid = |message: String| io::Error::new(io::ErrorKind::InvalidInput, message);
    // It becomes a part of file names.
    if id.is_empty() || id.len() > 64 || !id.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte)) {
        return Err(invalid(format!("{id:?} is no session ID")));
    }
    system::detach();
    // Relative to where it was started; then it works in the data folder and keeps no other busy.
    let folder = std::path::absolute(folder)?;
    std::env::set_current_dir(&folder)?;
    let mut request = Vec::new();
    io::stdin().read_to_end(&mut request)?;
    let request: Request = serde_json::from_slice(&request).map_err(|error| invalid(format!("wrong request: {error}")))?;
    // A starter that is gone by now looks for this session no more, and the next Mindal may have
    // done so already: without a file yet, nobody would find the program.
    let mut output = io::stdout();
    output.write_all(b" ").and_then(|()| output.flush()).map_err(|error| io::Error::new(error.kind(), "the starter is gone"))?;
    Session::start(&folder, id, request, |host_file| {
        // The starter may be gone already.
        let _ = writeln!(io::stdout(), "{host_file}");
        system::close_stdio();
    })
}

#[cfg(unix)]
mod system {
    use mindal_host::session::Session;
    use std::ptr::null_mut;

    /// The signals that `serve` waits for. Blocked in every thread, they do nothing else.
    fn signals() -> libc::sigset_t {
        // SAFETY: the set is made by `sigemptyset`.
        unsafe {
            let mut set = std::mem::zeroed();
            libc::sigemptyset(&mut set);
            for signal in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP] {
                libc::sigaddset(&mut set, signal);
            }
            set
        }
    }

    /// Lets go of what the starter left to this process: its terminal and its open files, which
    /// may keep a mounted folder busy. Runs before there are other threads.
    pub fn detach() {
        let open: Vec<i32> = std::fs::read_dir("/dev/fd")
            .map(|entries| entries.flatten().filter_map(|entry| entry.file_name().to_str()?.parse().ok()).collect())
            .unwrap_or_default();
        // SAFETY: nothing in this process has opened a file yet, except the folder above, which is
        // closed again.
        unsafe {
            open.into_iter().filter(|fd| *fd > 2).for_each(|fd| {
                libc::close(fd);
            });
            // It fails when the starter did that already.
            libc::setsid();
            libc::pthread_sigmask(libc::SIG_BLOCK, &signals(), null_mut());
        }
    }

    pub fn close_stdio() {
        // SAFETY: plain system calls; the three stay open, so that no other file gets their numbers.
        unsafe {
            let null = libc::open(c"/dev/null".as_ptr(), libc::O_RDWR | libc::O_CLOEXEC);
            if null >= 0 {
                (0..3).for_each(|fd| {
                    libc::dup2(null, fd);
                });
                if null > 2 {
                    libc::close(null);
                }
            }
        }
    }

    /// Waits for the signal to end; a closed terminal of the starter is none.
    pub fn serve(session: &Session) -> ! {
        let signals = signals();
        loop {
            let mut signal = 0;
            // SAFETY: the set is valid, the number is written.
            if unsafe { libc::sigwait(&signals, &mut signal) } == 0 && signal != libc::SIGHUP {
                session.end(true);
            }
        }
    }
}

#[cfg(windows)]
mod system {
    use mindal_host::session::Session;
    use windows_sys::Win32::Foundation::{CloseHandle, GetHandleInformation, HANDLE, HANDLE_FLAG_INHERIT};
    use windows_sys::Win32::System::Console::{GetStdHandle, SetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE};
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, GetProcessHandleCount};

    const STDIO: [u32; 3] = [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE];

    /// Handles are multiples of 4, and the low ones are given out first.
    const LAST_HANDLE: usize = 1 << 18;

    /// Lets go of what the starter left to this process besides the three pipes: Electron's own
    /// output can be inherited, and whoever reads that would wait for its end until the session
    /// ends. Runs before anything is opened; what this process has of its own cannot be inherited.
    pub fn detach() {
        // SAFETY: the calls take any number for a handle; those that are closed came from the
        // starter, and nothing here knows them.
        unsafe {
            let stdio = STDIO.map(|which| GetStdHandle(which));
            let mut left = 0;
            GetProcessHandleCount(GetCurrentProcess(), &mut left);
            for number in (4..LAST_HANDLE).step_by(4) {
                if left == 0 {
                    break;
                }
                let handle = number as HANDLE;
                let mut flags = 0;
                if GetHandleInformation(handle, &mut flags) == 0 {
                    continue;
                }
                left -= 1;
                if flags & HANDLE_FLAG_INHERIT != 0 && !stdio.contains(&handle) {
                    CloseHandle(handle);
                }
            }
        }
    }

    pub fn close_stdio() {
        for which in STDIO {
            // SAFETY: nothing uses these handles any more; the standard library takes none for a
            // closed output.
            unsafe {
                let handle = GetStdHandle(which);
                SetStdHandle(which, std::ptr::null_mut());
                if !handle.is_null() {
                    CloseHandle(handle);
                }
            }
        }
    }

    /// The system ends the process by itself at a sign-out.
    pub fn serve(_session: &Session) -> ! {
        loop {
            std::thread::park();
        }
    }
}
