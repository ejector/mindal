//! A session's screen and history, kept by libghostty-vt.
//!
//! `restore()` gives them back as terminal output: written into an empty xterm.js of the same
//! size it recreates both screens, the styles, the modes and the cursor, and the output that
//! follows continues from there, also when the program was cut off inside an escape sequence.
use crate::ffi::*;
use std::os::raw::{c_int, c_void};
use std::ptr::{null, null_mut};

#[derive(Debug)]
pub struct Error(&'static str, c_int);

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "libghostty-vt: {} failed ({})", self.0, self.1)
    }
}
impl std::error::Error for Error {}

fn check(what: &'static str, result: c_int) -> Result<(), Error> {
    if result == SUCCESS { Ok(()) } else { Err(Error(what, result)) }
}

pub fn library_version() -> String {
    // SAFETY: the library returns a string of its own that is never freed.
    unsafe { std::ffi::CStr::from_ptr(ghostty_version()) }.to_string_lossy().into_owned()
}

/// Bytes allocated by the library, copied out and freed.
fn take(what: &'static str, call: impl FnOnce(*mut *mut u8, *mut usize) -> c_int) -> Result<Vec<u8>, Error> {
    let (mut data, mut len) = (null_mut(), 0usize);
    check(what, call(&mut data, &mut len))?;
    if data.is_null() {
        return Ok(Vec::new());
    }
    // SAFETY: on success the library returns `len` readable bytes, ours until `ghostty_free`.
    let bytes = unsafe { std::slice::from_raw_parts(data, len) }.to_vec();
    unsafe { ghostty_free(null(), data, len) };
    Ok(bytes)
}

/// Owns a terminal handle.
struct Handle(Terminal);

impl Handle {
    fn set<T>(&self, what: &'static str, option: c_int, value: &T) -> Result<(), Error> {
        // SAFETY: the handle is live and every caller passes the type the option documents.
        check(what, unsafe { ghostty_terminal_set(self.0, option, (value as *const T).cast()) })
    }

    fn write(&self, bytes: &[u8]) {
        // SAFETY: the handle is live; the bytes are only read during the call.
        unsafe { ghostty_terminal_vt_write(self.0, bytes.as_ptr(), bytes.len()) }
    }

    fn on_alternate_screen(&self) -> Result<bool, Error> {
        let mut screen: c_int = 0;
        check("reading the active screen", unsafe {
            ghostty_terminal_get(self.0, TERMINAL_DATA_ACTIVE_SCREEN, (&mut screen as *mut c_int).cast())
        })?;
        Ok(screen == SCREEN_ALTERNATE)
    }

    /// The active screen (with its history) as terminal output.
    fn format(&self) -> Result<Vec<u8>, Error> {
        let mut formatter = null_mut();
        check("creating a formatter", unsafe { ghostty_formatter_terminal_new(null(), &mut formatter, self.0) })?;
        let set = |option: c_int, value: *const c_void| unsafe { ghostty_formatter_set(formatter, option, value) };
        // Wrapped lines stay whole, so xterm.js can wrap them again at another width; untrimmed,
        // so the output fills the rows the cursor position counts from; no palette, it is the
        // window's theme.
        let (emit, unwrap, trim) = (FORMATTER_FORMAT_VT, true, false);
        let extras = FORMATTER_EXTRAS_ALL & !FORMATTER_EXTRA_PALETTE;
        let result = check(
            "setting up a formatter",
            [
                set(FORMATTER_OPT_EMIT, (&emit as *const c_int).cast()),
                set(FORMATTER_OPT_UNWRAP, (&unwrap as *const bool).cast()),
                set(FORMATTER_OPT_TRIM, (&trim as *const bool).cast()),
                set(FORMATTER_OPT_EXTRAS, (&extras as *const u32).cast()),
            ]
            .into_iter()
            .find(|r| *r != SUCCESS)
            .unwrap_or(SUCCESS),
        )
        .and_then(|()| {
            take("formatting", |data, len| unsafe { ghostty_formatter_format_alloc(formatter, null(), data, len) })
        });
        unsafe { ghostty_formatter_free(formatter) };
        result
    }

    /// An independent copy of the terminal.
    fn copy(&self) -> Result<Handle, Error> {
        let bytes = take("copying the terminal", |data, len| unsafe {
            ghostty_snapshot_encode_alloc(self.0, null(), data, len)
        })?;
        let (mut decoder, mut terminal) = (null_mut(), null_mut());
        check("reading a copy", unsafe {
            ghostty_snapshot_decoder_new_buf(null(), &mut decoder, bytes.as_ptr(), bytes.len())
        })?;
        let result = check("reading a copy", unsafe { ghostty_snapshot_decoder_decode(decoder, &mut terminal) });
        unsafe { ghostty_snapshot_decoder_free(decoder) };
        result.map(|()| Handle(terminal))
    }
}

impl Drop for Handle {
    fn drop(&mut self) {
        // SAFETY: the handle is owned and freed once.
        unsafe { ghostty_terminal_free(self.0) }
    }
}

/// Collects the terminal's replies to the program's queries.
extern "C" fn on_reply(_: Terminal, replies: *mut c_void, data: *const u8, len: usize) {
    // SAFETY: `replies` is the box `Screen` owns; the library calls back only inside `write`
    // and `resize`, while no other reference to it exists.
    unsafe { (*replies.cast::<Vec<u8>>()).extend_from_slice(std::slice::from_raw_parts(data, len)) }
}

/// The library drops history a page at a time, so it may keep fewer lines than its limit (207
/// fewer were seen at 10 000): ask for more, xterm.js cuts the restored history to its own limit.
const HISTORY_MARGIN: usize = 1_000;

pub struct Screen {
    terminal: Handle,
    replies: *mut Vec<u8>,
}

impl Screen {
    pub fn new(cols: u16, rows: u16, history_lines: usize) -> Result<Self, Error> {
        let mut raw = null_mut();
        check("creating a terminal", unsafe { ghostty_terminal_new(null(), &mut raw, cols, rows) })?;
        let screen = Self { terminal: Handle(raw), replies: Box::into_raw(Box::default()) };
        let terminal = &screen.terminal;
        // The default limit is 10 000 bytes: lift it, the line limit is the one that counts.
        terminal.set("setting the history size", TERMINAL_OPT_SCROLLBACK_MAX_BYTES, &usize::MAX)?;
        terminal.set("setting the history size", TERMINAL_OPT_SCROLLBACK_MAX_LINES, &(history_lines + HISTORY_MARGIN))?;
        terminal.set("tracking unfinished sequences", TERMINAL_OPT_CONTINUATION_MAX_BYTES, &(1usize << 20))?;
        check("setting the reply target", unsafe {
            ghostty_terminal_set(raw, TERMINAL_OPT_USERDATA, screen.replies.cast())
        })?;
        check("setting the reply callback", unsafe {
            ghostty_terminal_set(raw, TERMINAL_OPT_WRITE_PTY, on_reply as WritePtyFn as *const c_void)
        })?;
        Ok(screen)
    }

    /// Takes the program's output; returns the replies to its queries, to be written to the PTY.
    pub fn write(&mut self, output: &[u8]) -> Vec<u8> {
        self.terminal.write(output);
        // SAFETY: the box is ours and no callback runs now.
        unsafe { std::mem::take(&mut *self.replies) }
    }

    pub fn resize(&mut self, cols: u16, rows: u16) -> Result<(), Error> {
        check("resizing", unsafe { ghostty_terminal_resize(self.terminal.0, cols, rows, 0, 0) })
    }

    /// Both screens, the history, the modes and the cursor as output for an empty terminal.
    pub fn restore(&self) -> Result<Vec<u8>, Error> {
        let mut out = Vec::new();
        if self.terminal.on_alternate_screen()? {
            // Only the active screen can be formatted. In a copy, CAN ends an unfinished sequence
            // and leaving the alternate screen brings back the normal one with its own cursor.
            let copy = self.terminal.copy()?;
            copy.write(b"\x18\x1b[?1049l");
            out = copy.format()?;
        }
        out.extend(self.terminal.format()?);
        out.extend(take("reading an unfinished sequence", |data, len| unsafe {
            ghostty_terminal_continuation_alloc(self.terminal.0, null(), data, len)
        })?);
        Ok(out)
    }
}

impl Drop for Screen {
    fn drop(&mut self) {
        // SAFETY: made by `Box::into_raw` in `new`, freed once; the terminal does not call back
        // while it is freed.
        drop(unsafe { Box::from_raw(self.replies) });
    }
}
