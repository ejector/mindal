//! A session's screen and history, kept by libghostty-vt as Mindal's window (xterm.js) shows them.
//!
//! The library gets only what xterm.js knows too: beyond that it would act on more (an OSC 133
//! moves the cursor and clears the prompt on a resize, an APC may hold an image) and the two
//! screens would differ. For the same reason it answers no queries; `window` does.
use crate::ffi::*;
use crate::osc::{Facts, Osc};
use crate::parser::{id, Parser, Sequence};
use crate::window::{InputModes, Window};
use std::os::raw::{c_int, c_void};
use std::ptr::{null, null_mut};

pub use crate::colors::Theme;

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

    fn get<T: Default>(&self, data: c_int) -> Result<T, Error> {
        let mut value = T::default();
        // SAFETY: the handle is live and every caller asks for the type the data documents.
        check("reading the terminal", unsafe { ghostty_terminal_get(self.0, data, (&mut value as *mut T).cast()) })?;
        Ok(value)
    }

    fn write(&self, bytes: &[u8]) {
        // SAFETY: the handle is live; the bytes are only read during the call.
        unsafe { ghostty_terminal_vt_write(self.0, bytes.as_ptr(), bytes.len()) }
    }

    /// The cursor's column and row, from 0; the column is the width when the next character wraps.
    fn cursor(&self) -> Result<(u16, u16), Error> {
        let wraps: bool = self.get(TERMINAL_DATA_CURSOR_PENDING_WRAP)?;
        Ok((self.get::<u16>(TERMINAL_DATA_CURSOR_X)? + u16::from(wraps), self.get(TERMINAL_DATA_CURSOR_Y)?))
    }

    /// The active screen with at most `history` lines above it. Wrapped lines stay whole, so
    /// xterm.js can wrap them again at another width.
    fn format(&self, history: usize, format: c_int, trim: bool, extras: u32) -> Result<Vec<u8>, Error> {
        let rows: u16 = self.get(TERMINAL_DATA_ROWS)?;
        let end: usize = self.get(TERMINAL_DATA_TOTAL_ROWS)?;
        let mut start = end.saturating_sub(history + usize::from(rows));
        let mut out = Vec::new();
        // The tab stops come before the text, and setting them moves the cursor.
        let mut before = extras & FORMATTER_EXTRA_TABSTOPS;
        if format == FORMATTER_FORMAT_VT {
            for row in start + 1..end {
                if self.breaks(row)? {
                    out.extend(self.format_rows(start, row, format, trim, before)?);
                    out.extend(b"\r\n");
                    (start, before) = (row, 0);
                }
            }
        }
        let after = extras & !FORMATTER_EXTRA_TABSTOPS;
        out.extend(self.format_rows(start, end, format, trim, before | after)?);
        Ok(out)
    }

    /// Whether the line that wraps into `row` must be given as two, because a program changed a
    /// part of it. Where it is empty around the wrap, the formatter steps over the empty cells,
    /// and a terminal does not wrap at that: what follows would land in the row above. The same
    /// happens when only one of the two rows still belongs to the line.
    fn breaks(&self, row: usize) -> Result<bool, Error> {
        let flag = |row: usize, data: c_int| {
            let (cell, mut value, mut flag) = (self.cell(0, row)?, 0u64, false);
            // SAFETY: the cell was just found and the terminal has not changed; each value is
            // read as the type that its data documents.
            check("reading a row", unsafe { ghostty_grid_ref_row(&cell, &mut value) })?;
            check("reading a row", unsafe { ghostty_row_get(value, data, (&mut flag as *mut bool).cast()) })?;
            Ok(flag)
        };
        let (wraps, continues) = (flag(row - 1, ROW_DATA_WRAP)?, flag(row, ROW_DATA_WRAP_CONTINUATION)?);
        if !wraps || !continues {
            return Ok(wraps != continues);
        }
        let (first_is_empty, _) = self.look(&self.cell(0, row)?)?;
        let (last_is_empty, _) = self.look(&self.last_cell(row - 1)?)?;
        Ok(first_is_empty || last_is_empty)
    }

    /// Whether a cell is empty (a half of a wide character is not), and what part it is
    /// (`CELL_WIDE_…`).
    fn look(&self, cell: &GridRef) -> Result<(bool, c_int), Error> {
        let (mut value, mut has_text, mut wide) = (0u64, false, 0 as c_int);
        // SAFETY: as in `breaks`.
        check("reading a cell", unsafe { ghostty_grid_ref_cell(cell, &mut value) })?;
        check("reading a cell", unsafe { ghostty_cell_get(value, CELL_DATA_HAS_TEXT, (&mut has_text as *mut bool).cast()) })?;
        check("reading a cell", unsafe { ghostty_cell_get(value, CELL_DATA_WIDE, (&mut wide as *mut c_int).cast()) })?;
        Ok((!has_text && wide != CELL_WIDE_SPACER_TAIL, wide))
    }

    /// The last cell of a row, or the one before it when the next character was too wide for the
    /// last: a selection that ends there would go on to that character, in the next row.
    fn last_cell(&self, row: usize) -> Result<GridRef, Error> {
        let last = self.get::<u16>(TERMINAL_DATA_COLS)? - 1;
        let cell = self.cell(last, row)?;
        if self.look(&cell)?.1 == CELL_WIDE_SPACER_HEAD { self.cell(last.saturating_sub(1), row) } else { Ok(cell) }
    }

    fn cell(&self, x: u16, y: usize) -> Result<GridRef, Error> {
        let mut cell = GridRef { node: null_mut(), x: 0, y: 0 };
        let point = Point { tag: POINT_TAG_SCREEN, value: PointValue { x, y: y as u32, padding: 0 } };
        // SAFETY: the handle is live; the reference is used before the terminal changes.
        check("finding a cell", unsafe { ghostty_terminal_grid_ref(self.0, point, &mut cell) })?;
        Ok(cell)
    }

    /// The rows from `start` up to `end`.
    fn format_rows(&self, start: usize, end: usize, format: c_int, trim: bool, extras: u32) -> Result<Vec<u8>, Error> {
        let selection = Selection {
            start: self.cell(0, start)?,
            end: self.last_cell(end - 1)?,
            rectangle: false,
        };
        let mut formatter = null_mut();
        check("creating a formatter", unsafe { ghostty_formatter_terminal_new(null(), &mut formatter, self.0) })?;
        let set = |option: c_int, value: *const c_void| unsafe { ghostty_formatter_set(formatter, option, value) };
        let unwrap = true;
        let result = check(
            "setting up a formatter",
            [
                set(FORMATTER_OPT_EMIT, (&format as *const c_int).cast()),
                set(FORMATTER_OPT_UNWRAP, (&unwrap as *const bool).cast()),
                set(FORMATTER_OPT_TRIM, (&trim as *const bool).cast()),
                set(FORMATTER_OPT_SELECTION, (&selection as *const Selection).cast()),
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

    /// The active screen as output for an empty one: untrimmed, so the output fills the rows the
    /// cursor's position counts from.
    fn screen(&self, history: usize) -> Result<Vec<u8>, Error> {
        const EXTRAS: u32 = FORMATTER_EXTRA_SCROLLING_REGION
            | FORMATTER_EXTRA_TABSTOPS
            | FORMATTER_EXTRA_CURSOR
            | FORMATTER_EXTRA_STYLE
            | FORMATTER_EXTRA_HYPERLINK
            | FORMATTER_EXTRA_PROTECTION
            | FORMATTER_EXTRA_CHARSETS;
        self.format(history, FORMATTER_FORMAT_VT, false, EXTRAS)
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

/// The library drops history a page at a time, so it may keep fewer lines than its limit (207
/// fewer were seen at 10 000): ask for more, `format` gives no more than wanted.
const HISTORY_MARGIN: usize = 1_000;

/// What the output of a program calls for, besides being shown.
#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    /// The answer to a query, to be written to the PTY.
    Reply(String),
    Osc(Osc),
    InputModes(InputModes),
}

pub struct Screen {
    terminal: Handle,
    history_lines: usize,
    parser: Parser,
    window: Window,
    facts: Facts,
}

impl Screen {
    pub fn new(cols: u16, rows: u16, history_lines: usize) -> Result<Self, Error> {
        let mut raw = null_mut();
        check("creating a terminal", unsafe { ghostty_terminal_new(null(), &mut raw, cols, rows) })?;
        let terminal = Handle(raw);
        // The default limit is 10 000 bytes: lift it, the line limit is the one that counts.
        terminal.set("setting the history size", TERMINAL_OPT_SCROLLBACK_MAX_BYTES, &usize::MAX)?;
        terminal.set("setting the history size", TERMINAL_OPT_SCROLLBACK_MAX_LINES, &(history_lines + HISTORY_MARGIN))?;
        terminal.set("tracking unfinished characters", TERMINAL_OPT_CONTINUATION_MAX_BYTES, &64usize)?;
        let grapheme = ModeConfig { mode: MODE_GRAPHEME_CLUSTER, value: true };
        terminal.set("setting the grapheme mode", TERMINAL_OPT_MODE_DEFAULT, &grapheme)?;
        Ok(Self { terminal, history_lines, parser: Parser::default(), window: Window::new(rows), facts: Facts::default() })
    }

    pub fn set_theme(&mut self, theme: Theme) {
        self.window.colors.theme = theme;
    }

    pub fn facts(&self) -> &Facts {
        &self.facts
    }

    pub fn input_modes(&self) -> InputModes {
        self.window.input_modes()
    }

    /// Takes the program's output; returns what it calls for, each with the number of bytes of
    /// `output` up to its cause.
    pub fn write(&mut self, output: &[u8]) -> Vec<(usize, Event)> {
        let (mut events, mut text, mut at) = (Vec::new(), Vec::with_capacity(output.len()), 0);
        while at < output.len() {
            let plain = self.parser.plain(&output[at..]);
            text.extend_from_slice(&output[at..at + plain]);
            at += plain;
            let Some(byte) = output.get(at) else { break };
            at += 1;
            let Some(sequence) = self.parser.next(*byte, &mut text) else { continue };

            let (modes, alternate) = (self.window.input_modes(), self.window.alternate().is_some());
            let region = self.window.region();
            let terminal = &self.terminal;
            let reply = self.window.sequence(&sequence, || {
                terminal.write(&std::mem::take(&mut text));
                terminal.cursor().unwrap_or_default()
            });
            events.extend(reply.map(|reply| (at, Event::Reply(reply))));
            if self.window.input_modes() != modes {
                events.push((at, Event::InputModes(self.window.input_modes())));
            }
            if let Some(osc) = Osc::from(&sequence) {
                self.facts.add(osc.clone());
                events.push((at, Event::Osc(osc)));
            }
            self.pass(&sequence, alternate, region, &mut text);
        }
        self.terminal.write(&text);
        events
    }

    /// Adds a sequence to the library's input if xterm.js knows it, in the form that makes the
    /// library do what xterm.js does.
    ///
    /// `alternate` and `region` are the screen shown before the sequence and its scrolling region.
    fn pass(&self, sequence: &Sequence, alternate: bool, region: (u16, u16), text: &mut Vec<u8>) {
        let raw = self.parser.raw();
        match sequence {
            Sequence::Csi { id: DECSET | DECRST, params } => {
                let changed = self.window.alternate().is_some() != alternate;
                if changed && region != self.window.region() {
                    // Each screen of xterm.js has its own scrolling region, the library has one.
                    self.terminal.write(&std::mem::take(text));
                    text.extend(self.region(self.window.region()));
                }
                let on = matches!(sequence, Sequence::Csi { id: DECSET, .. });
                for mode in params.values().iter().filter(|mode| DEC_MODES.contains(mode)) {
                    // On the alternate screen the library would clear it once more.
                    let mode = match mode {
                        1049 if on && alternate => &1048,
                        47 | 1047 if on && alternate => continue,
                        _ => mode,
                    };
                    text.extend(format!("\x1b[?{mode}{}", char::from(raw[raw.len() - 1])).as_bytes());
                }
                if changed && !alternate {
                    // The alternate screen always begins empty, in the background of the pen.
                    text.extend(b"\x1b[2J");
                }
            }
            Sequence::Csi { id: DECSTR, .. } => text.extend(b"\x1b[!p\x1b]8;;\x1b\\"),
            Sequence::Csi { id: ED | EL, params } => {
                // With a wrap pending, the cursor of xterm.js is beyond the last column and stays
                // there. The library would erase that column and forget the wrap. Coming back to it
                // takes the place where a program saves its cursor, in this rare case.
                self.terminal.write(&std::mem::take(text));
                let wraps = self.terminal.get(TERMINAL_DATA_CURSOR_PENDING_WRAP).unwrap_or(false);
                let below = self.terminal.cursor().unwrap_or_default().1 + 2;
                match (sequence, params.first()) {
                    _ if !wraps => text.extend(raw),
                    (Sequence::Csi { id: ED, .. }, 0) if below <= self.window.rows() => {
                        text.extend(format!("\x1b7\x1b[{below}H\x1b[J\x1b8").as_bytes());
                    }
                    (_, 0) => {}
                    _ => text.extend([b"\x1b7", raw, b"\x1b8"].concat()),
                }
            }
            Sequence::Csi { id: SU, params } => {
                // xterm.js drops the rows, the library would move them to the history.
                self.terminal.write(&std::mem::take(text));
                let (x, y) = self.terminal.cursor().unwrap_or_default();
                let above = if self.window.origin() { region.0 } else { 0 };
                let (top, y) = (region.0 - above, y.saturating_sub(above));
                text.extend(format!("\x1b[{}H\x1b[{}M\x1b[{};{}H", top + 1, params.first().max(1), y + 1, x + 1).as_bytes());
            }
            Sequence::Csi { id, params } if COUNTED_CSI.contains(id) && params.first() == 0 => {
                text.extend(b"\x1b[1");
                text.extend(raw[2..].iter().filter(|byte| !(b'0'..=b';').contains(*byte)));
            }
            Sequence::Csi { id, .. } if CSI.contains(id) || COUNTED_CSI.contains(id) => text.extend(raw),
            Sequence::Esc { id } if ESC.contains(id) || (*id > 0xFF && b"()*+-.".contains(&((*id >> 8) as u8))) => text.extend(raw),
            Sequence::Osc { ident: 8, data } => text.extend([b"\x1b]8;", &data[..], b"\x1b\\"].concat()),
            _ => {}
        }
    }

    /// Output that gives the library a scrolling region and leaves the cursor where it is.
    fn region(&self, (top, bottom): (u16, u16)) -> Vec<u8> {
        let (x, y) = self.terminal.cursor().unwrap_or_default();
        let above = if self.window.origin() { top } else { 0 };
        format!("\x1b[{};{}r\x1b[{};{}H", top + 1, bottom + 1, y.saturating_sub(above) + 1, x + 1).into_bytes()
    }

    pub fn resize(&mut self, cols: u16, rows: u16) -> Result<(), Error> {
        self.window.resize(rows);
        check("resizing", unsafe { ghostty_terminal_resize(self.terminal.0, cols, rows, 0, 0) })
    }

    /// The normal screen, when the program shows the alternate one.
    fn normal(&self) -> Result<Option<Handle>, Error> {
        // Only the active screen can be formatted. In a copy, CAN ends an unfinished character and
        // leaving the alternate screen brings back the normal one with its own cursor.
        self.window
            .alternate()
            .map(|mode| {
                let copy = self.terminal.copy()?;
                copy.write(b"\x18");
                copy.write(&self.region(self.window.region_of(false)));
                copy.write(format!("\x1b[?{mode}l").as_bytes());
                Ok(copy)
            })
            .transpose()
    }

    /// Everything the window shows, as output for an empty xterm.js of the same size: the colours
    /// the program set, both screens with the history, the cursor and the modes. The output that
    /// follows goes on from there, also when the program was cut off inside an escape sequence.
    pub fn window(&self) -> Result<Vec<u8>, Error> {
        let mut out = self.window.colors.restore().into_bytes();
        if let (Some(normal), Some(mode)) = (self.normal()?, self.window.alternate()) {
            out.extend(normal.screen(self.history_lines)?);
            // The alternate screen begins without the pen and the character sets of the normal one.
            out.extend(format!("\x1b[?{mode}h\x1b[!p\x1b[2J\x1b[H").as_bytes());
        }
        out.extend(self.terminal.screen(self.history_lines)?);
        out.extend(self.window.restore().as_bytes());
        if self.window.origin() {
            // This mode moves the cursor, and its position counts from the scrolling region then.
            let (x, y) = self.terminal.cursor()?;
            out.extend(format!("\x1b[?6h\x1b[{};{}H", y.saturating_sub(self.window.region().0) + 1, x + 1).as_bytes());
        }
        // The library may wait for the rest of a character, the parser for that of a sequence.
        out.extend(take("reading an unfinished character", |data, len| unsafe {
            ghostty_terminal_continuation_alloc(self.terminal.0, null(), data, len)
        })?);
        out.extend(self.parser.unfinished());
        Ok(out)
    }

    /// The normal screen with its history as output for a new session: no modes, and the cursor
    /// below the last text, so that what is written next does not land on it.
    pub fn history(&self) -> Result<Vec<u8>, Error> {
        let normal = self.normal()?;
        let terminal = normal.as_ref().unwrap_or(&self.terminal);
        let mut out = terminal.format(self.history_lines, FORMATTER_FORMAT_VT, false, 0)?;
        let mut empty_rows = 0;
        while out.ends_with(b"\r\n") {
            out.truncate(out.len() - 2);
            empty_rows += 1;
        }
        let below_cursor = terminal.get::<u16>(TERMINAL_DATA_ROWS)? - 1 - terminal.cursor()?.1;
        out.extend(b"\r\n".repeat(empty_rows - usize::from(below_cursor).min(empty_rows)));
        Ok(out)
    }

    /// The text of the active screen with its history, wrapped rows joined, without spaces at the
    /// ends of lines and empty lines at the end; only the last `lines` lines when given.
    pub fn text(&self, lines: Option<usize>) -> Result<String, Error> {
        let text = self.terminal.format(self.history_lines, FORMATTER_FORMAT_PLAIN, true, 0)?;
        let text = String::from_utf8_lossy(&text);
        let mut all: Vec<&str> = text.split('\n').map(str::trim_end).collect();
        while all.last().is_some_and(|line| line.is_empty()) {
            all.pop();
        }
        let first = all.len().saturating_sub(lines.unwrap_or(usize::MAX));
        Ok(all[first..].join("\n"))
    }
}

const DECSET: u32 = id(b"?h");
const DECRST: u32 = id(b"?l");
const DECSTR: u32 = id(b"!p");
const ED: u32 = id(b"J");
const EL: u32 = id(b"K");
const SU: u32 = id(b"S");

/// The DEC modes of xterm.js that change its screen or how it is written to. Not among them is
/// 2027: a program must not turn off the grapheme mode, which the window always has.
const DEC_MODES: [u32; 9] = [1, 6, 7, 25, 45, 47, 1047, 1048, 1049];

/// The CSI sequences of xterm.js, without queries and cursor shapes, that `pass` does not name.
/// These have a count, which is 1 when it is 0 or left out.
const COUNTED_CSI: [u32; 24] = [
    id(b"@"), id(b" @"), id(b"A"), id(b" A"), id(b"B"), id(b"C"), id(b"D"), id(b"E"), id(b"F"), id(b"I"), id(b"L"),
    id(b"M"), id(b"P"), id(b"T"), id(b"X"), id(b"Z"), id(b"a"), id(b"b"), id(b"e"), id(b"'}"), id(b"'~"), id(b"G"),
    id(b"`"), id(b"d"),
];
const CSI: [u32; 11] = [
    id(b"H"), id(b"?J"), id(b"?K"), id(b"f"), id(b"g"), id(b"h"), id(b"l"), id(b"m"), id(b"r"), id(b"s"),
    id(b"u"),
];

/// The ESC sequences of xterm.js besides the character sets (`ESC ( 0`).
const ESC: [u32; 15] = [
    id(b"7"), id(b"8"), id(b"D"), id(b"E"), id(b"H"), id(b"M"), id(b"c"), id(b"n"), id(b"o"), id(b"|"), id(b"}"),
    id(b"~"), id(b"%@"), id(b"%G"), id(b"#8"),
];
