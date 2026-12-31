//! Temporary: what Windows tells of the processes of a console.
#[cfg(not(windows))]
fn main() {}

#[cfg(windows)]
fn main() {
    use std::os::windows::process::CommandExt;
    use std::ptr::null_mut;
    use std::time::Instant;
    use windows_sys::Win32::Foundation::*;
    use windows_sys::Win32::System::Console::*;
    use windows_sys::Win32::System::Diagnostics::ToolHelp::*;
    use windows_sys::Win32::System::Threading::*;
    #[link(name = "ntdll")]
    extern "system" {
        fn NtQueryInformationProcess(process: HANDLE, class: u32, info: *mut core::ffi::c_void, length: u32, returned: *mut u32) -> i32;
    }
    unsafe fn console_host(process: HANDLE) -> (i32, usize) {
        let mut host = 0usize;
        let status = NtQueryInformationProcess(process, 49, (&mut host as *mut usize).cast(), 8, null_mut());
        (status, host)
    }
    let first = std::env::args().nth(1).unwrap_or_default();
    unsafe {
        if first == "time" {
            // How long until a new process is in its console, and in ours when it inherits it.
            for flags in [CREATE_NO_WINDOW, DETACHED_PROCESS, 0] {
                let began = Instant::now();
                let mut child = std::process::Command::new("cmd.exe").args(["/d", "/c", "ping -n 3 127.0.0.1"]).creation_flags(flags).stdout(std::process::Stdio::null()).spawn().unwrap();
                let made = began.elapsed();
                use std::os::windows::io::AsRawHandle;
                let handle = child.as_raw_handle();
                let mut seen = Vec::new();
                let mut last = (1, 1);
                while began.elapsed().as_millis() < 500 {
                    let now = console_host(handle);
                    if now != last {
                        seen.push((began.elapsed().as_micros(), now.0, now.1));
                        last = now;
                    }
                }
                println!("TIME flags {flags:#x}: spawn returned after {made:?}; (µs, status, host): {seen:?}; own host {:?}", console_host(GetCurrentProcess()));
                let _ = child.wait();
            }
            return;
        }
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = size_of::<PROCESSENTRY32W>() as u32;
        let mut more = Process32FirstW(snapshot, &mut entry);
        while more != 0 {
            let pid = entry.th32ProcessID;
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if !handle.is_null() {
                let mut times = [FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 }; 4];
                let [a, b, c, d] = &mut times;
                GetProcessTimes(handle, a, b, c, d);
                let created = u64::from(times[0].dwHighDateTime) << 32 | u64::from(times[0].dwLowDateTime);
                let ms = created.saturating_sub(116_444_736_000_000_000) / 10_000;
                let (status, host) = console_host(handle);
                let mut exit = 0;
                GetExitCodeProcess(handle, &mut exit);
                FreeConsole();
                let attached = AttachConsole(pid);
                let error = if attached == 0 { GetLastError() } else { 0 };
                let window = attached != 0 && !GetConsoleWindow().is_null();
                FreeConsole();
                let length = entry.szExeFile.iter().position(|unit| *unit == 0).unwrap_or(260);
                let name = String::from_utf16_lossy(&entry.szExeFile[..length]);
                println!("{pid}\t{}\t{name}\t{ms}\thost={status:x}:{host}\tattach={attached}:{error}\twindow={window}\texit={exit}", entry.th32ParentProcessID);
                CloseHandle(handle);
            }
            more = Process32NextW(snapshot, &mut entry);
        }
        CloseHandle(snapshot);
    }
}
