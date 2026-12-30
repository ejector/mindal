//! The functions and constants of libghostty-vt 1.1.0 (`ghostty/vt/*.h`) that the host uses.
use std::os::raw::{c_char, c_int, c_void};

pub type Terminal = *mut c_void;
pub type Formatter = *mut c_void;
pub type Decoder = *mut c_void;

/// `GhosttyTerminalModeConfig`.
#[repr(C)]
pub struct ModeConfig {
    pub mode: u16,
    pub value: bool,
}

/// `GhosttyPoint`.
#[repr(C)]
pub struct Point {
    pub tag: c_int,
    pub value: PointValue,
}

/// `GhosttyPointValue`: a union of the coordinate and 16 bytes.
#[repr(C, align(8))]
pub struct PointValue {
    pub x: u16,
    pub y: u32,
    pub padding: u64,
}

/// `GhosttyGridRef`.
#[derive(Clone, Copy)]
#[repr(C)]
pub struct GridRef {
    pub node: *mut c_void,
    pub x: u16,
    pub y: u16,
}

/// `GhosttySelection`.
#[repr(C)]
pub struct Selection {
    pub start: GridRef,
    pub end: GridRef,
    pub rectangle: bool,
}

pub const SUCCESS: c_int = 0;
pub const INVALID_VALUE: c_int = -2;
pub const OUT_OF_SPACE: c_int = -3;

pub const TERMINAL_OPT_SCROLLBACK_MAX_BYTES: c_int = 28;
pub const TERMINAL_OPT_SCROLLBACK_MAX_LINES: c_int = 29;
pub const TERMINAL_OPT_CONTINUATION_MAX_BYTES: c_int = 32;
pub const TERMINAL_OPT_MODE_DEFAULT: c_int = 34;
pub const TERMINAL_DATA_COLS: c_int = 1;
pub const TERMINAL_DATA_ROWS: c_int = 2;
pub const TERMINAL_DATA_CURSOR_X: c_int = 3;
pub const TERMINAL_DATA_CURSOR_Y: c_int = 4;
pub const TERMINAL_DATA_CURSOR_PENDING_WRAP: c_int = 5;
pub const TERMINAL_DATA_TOTAL_ROWS: c_int = 14;
/// The mode that keeps the characters of an emoji or a flag in one cell.
pub const MODE_GRAPHEME_CLUSTER: u16 = 2027;
/// The whole screen, from the first row of the history.
pub const POINT_TAG_SCREEN: c_int = 2;
pub const ROW_DATA_WRAP: c_int = 1;
pub const ROW_DATA_WRAP_CONTINUATION: c_int = 2;
pub const CELL_DATA_WIDE: c_int = 3;
pub const CELL_DATA_HAS_TEXT: c_int = 4;
pub const CELL_DATA_PROTECTED: c_int = 8;
/// The first half of a wide character.
pub const CELL_WIDE_WIDE: c_int = 1;
/// The second half of a wide character.
pub const CELL_WIDE_SPACER_TAIL: c_int = 2;
/// The empty last cell of a row when the next character was too wide for it.
pub const CELL_WIDE_SPACER_HEAD: c_int = 3;

pub const FORMATTER_OPT_EMIT: c_int = 1;
pub const FORMATTER_OPT_UNWRAP: c_int = 2;
pub const FORMATTER_OPT_TRIM: c_int = 3;
pub const FORMATTER_OPT_SELECTION: c_int = 4;
pub const FORMATTER_OPT_EXTRAS: c_int = 5;
pub const FORMATTER_FORMAT_PLAIN: c_int = 0;
pub const FORMATTER_FORMAT_VT: c_int = 1;
pub const FORMATTER_EXTRA_SCROLLING_REGION: u32 = 1 << 2;
pub const FORMATTER_EXTRA_TABSTOPS: u32 = 1 << 3;
pub const FORMATTER_EXTRA_CURSOR: u32 = 1 << 6;
pub const FORMATTER_EXTRA_STYLE: u32 = 1 << 7;
pub const FORMATTER_EXTRA_HYPERLINK: u32 = 1 << 8;
pub const FORMATTER_EXTRA_PROTECTION: u32 = 1 << 9;
pub const FORMATTER_EXTRA_CHARSETS: u32 = 1 << 11;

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
    pub fn ghostty_terminal_grid_ref(terminal: Terminal, point: Point, out: *mut GridRef) -> c_int;
    pub fn ghostty_grid_ref_cell(cell: *const GridRef, out: *mut u64) -> c_int;
    pub fn ghostty_grid_ref_graphemes(cell: *const GridRef, out: *mut u32, len: usize, written: *mut usize) -> c_int;
    pub fn ghostty_grid_ref_row(cell: *const GridRef, out: *mut u64) -> c_int;
    pub fn ghostty_cell_get(cell: u64, data: c_int, out: *mut c_void) -> c_int;
    pub fn ghostty_row_get(row: u64, data: c_int, out: *mut c_void) -> c_int;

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

    pub fn ghostty_unicode_codepoint_width(character: u32) -> u8;
    pub fn ghostty_unicode_grapheme_width(characters: *const u32, len: usize, width: *mut u8) -> usize;

    pub fn ghostty_free(allocator: *const c_void, data: *mut u8, len: usize);
}
