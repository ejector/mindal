//! The functions and constants of libghostty-vt 1.1.0 (`ghostty/vt/*.h`) that the host uses.
use std::os::raw::{c_char, c_int, c_void};

pub type Terminal = *mut c_void;
pub type Formatter = *mut c_void;
pub type Decoder = *mut c_void;
pub type WritePtyFn = extern "C" fn(Terminal, *mut c_void, *const u8, usize);

pub const SUCCESS: c_int = 0;

pub const TERMINAL_OPT_USERDATA: c_int = 1;
pub const TERMINAL_OPT_WRITE_PTY: c_int = 2;
pub const TERMINAL_OPT_SCROLLBACK_MAX_BYTES: c_int = 28;
pub const TERMINAL_OPT_SCROLLBACK_MAX_LINES: c_int = 29;
pub const TERMINAL_OPT_CONTINUATION_MAX_BYTES: c_int = 32;
pub const TERMINAL_DATA_ACTIVE_SCREEN: c_int = 6;
pub const SCREEN_ALTERNATE: c_int = 1;

pub const FORMATTER_OPT_EMIT: c_int = 1;
pub const FORMATTER_OPT_UNWRAP: c_int = 2;
pub const FORMATTER_OPT_TRIM: c_int = 3;
pub const FORMATTER_OPT_EXTRAS: c_int = 5;
pub const FORMATTER_FORMAT_VT: c_int = 1;
pub const FORMATTER_EXTRA_PALETTE: u32 = 1;
pub const FORMATTER_EXTRAS_ALL: u32 = 0xFFF;

extern "C" {
    pub fn ghostty_version() -> *const c_char;

    pub fn ghostty_terminal_new(allocator: *const c_void, out: *mut Terminal, cols: u16, rows: u16) -> c_int;
    pub fn ghostty_terminal_free(terminal: Terminal);
    pub fn ghostty_terminal_set(terminal: Terminal, option: c_int, value: *const c_void) -> c_int;
    pub fn ghostty_terminal_get(terminal: Terminal, data: c_int, out: *mut c_void) -> c_int;
    pub fn ghostty_terminal_resize(terminal: Terminal, cols: u16, rows: u16, cell_w: u32, cell_h: u32) -> c_int;
    pub fn ghostty_terminal_vt_write(terminal: Terminal, data: *const u8, len: usize);
    pub fn ghostty_terminal_continuation_alloc(
        terminal: Terminal,
        allocator: *const c_void,
        out: *mut *mut u8,
        len: *mut usize,
    ) -> c_int;

    pub fn ghostty_formatter_terminal_new(allocator: *const c_void, out: *mut Formatter, terminal: Terminal) -> c_int;
    pub fn ghostty_formatter_set(formatter: Formatter, option: c_int, value: *const c_void) -> c_int;
    pub fn ghostty_formatter_format_alloc(
        formatter: Formatter,
        allocator: *const c_void,
        out: *mut *mut u8,
        len: *mut usize,
    ) -> c_int;
    pub fn ghostty_formatter_free(formatter: Formatter);

    pub fn ghostty_snapshot_encode_alloc(
        terminal: Terminal,
        allocator: *const c_void,
        out: *mut *mut u8,
        len: *mut usize,
    ) -> c_int;
    pub fn ghostty_snapshot_decoder_new_buf(
        allocator: *const c_void,
        out: *mut Decoder,
        data: *const u8,
        len: usize,
    ) -> c_int;
    pub fn ghostty_snapshot_decoder_decode(decoder: Decoder, out: *mut Terminal) -> c_int;
    pub fn ghostty_snapshot_decoder_free(decoder: Decoder);

    pub fn ghostty_free(allocator: *const c_void, data: *mut u8, len: usize);
}
