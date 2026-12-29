//! host <pipe or socket path> <program> [args…]
#![windows_subsystem = "windows"]
use interprocess::local_socket::{prelude::*, GenericFilePath, ListenerOptions, SendHalf};
use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use std::io::{Read, Write};
use std::sync::{Arc, Mutex};

#[derive(Default)]
struct Shared {
    history: Vec<u8>,
    client: Option<SendHalf>,
}

/// A process started detached begins with Ctrl+C ignored (CREATE_NEW_PROCESS_GROUP), and the
/// programs it starts inherit that: turn it back on before starting any.
#[cfg(windows)]
fn allow_ctrl_c() {
    #[link(name = "kernel32")]
    extern "system" {
        fn SetConsoleCtrlHandler(handler: *const std::ffi::c_void, add: i32) -> i32;
    }
    // SAFETY: a null handler with FALSE only restores the default handling of Ctrl+C.
    unsafe { SetConsoleCtrlHandler(std::ptr::null(), 0) };
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    #[cfg(windows)]
    allow_ctrl_c();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let listener = ListenerOptions::new().name(args[0].as_str().to_fs_name::<GenericFilePath>()?).create_sync()?;

    let pair = native_pty_system().openpty(PtySize { rows: 30, cols: 100, pixel_width: 0, pixel_height: 0 })?;
    let mut command = CommandBuilder::new(&args[1]);
    command.args(&args[2..]);
    let mut child = pair.slave.spawn_command(command)?;
    drop(pair.slave);
    let mut output = pair.master.try_clone_reader()?;
    let input = Arc::new(Mutex::new(pair.master.take_writer()?));
    let shared = Arc::new(Mutex::new(Shared::default()));

    let (from_program, replies) = (shared.clone(), input.clone());
    std::thread::spawn(move || {
        let mut buffer = [0u8; 4096];
        while let Ok(n @ 1..) = output.read(&mut buffer) {
            let data = &buffer[..n];
            // ConPTY asks for the cursor position at the start and waits for the answer.
            if data.windows(4).any(|w| w == b"\x1b[6n") {
                let _ = replies.lock().unwrap().write_all(b"\x1b[1;1R");
            }
            let mut shared = from_program.lock().unwrap();
            shared.history.extend_from_slice(data);
            if shared.client.as_mut().is_some_and(|c| c.write_all(data).is_err()) {
                shared.client = None;
            }
        }
    });

    std::thread::spawn(move || {
        for connection in listener.incoming().flatten() {
            let (mut receive, mut send) = connection.split();
            {
                let mut shared = shared.lock().unwrap();
                if send.write_all(&shared.history).is_ok() {
                    shared.client = Some(send);
                }
            }
            let input = input.clone();
            std::thread::spawn(move || {
                let mut buffer = [0u8; 4096];
                while let Ok(n @ 1..) = receive.read(&mut buffer) {
                    let _ = input.lock().unwrap().write_all(&buffer[..n]);
                }
            });
        }
    });

    child.wait()?;
    std::thread::sleep(std::time::Duration::from_millis(300)); // the last output
    std::process::exit(0)
}
