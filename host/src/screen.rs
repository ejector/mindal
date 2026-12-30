//! A session's screen and history, kept by libghostty-vt as Mindal's window (xterm.js) shows them.
//!
//! The library gets only what xterm.js knows too: beyond that it would act on more (an OSC 133
//! moves the cursor and clears the prompt on a resize, an APC may hold an image) and the two
//! screens would differ. For the same reason it answers no queries; `window` does.
use crate::ffi::*;
use crate::osc::{Facts, Osc};
use crate::parser::{id, Params, Parser, Sequence, DECRST, DECSET, DECSTR};
use crate::window::{color_length, InputModes, Window};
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

/// How many of the characters share one cell with the first one, and how many columns it takes.
/// At least one character must be given.
pub fn measure(characters: &[u32]) -> (usize, u8) {
    if let [character] = characters {
        // SAFETY: the function takes any number.
        return (1, unsafe { ghostty_unicode_codepoint_width(*character) });
    }
    let mut width = 0;
    // SAFETY: the characters are only read during the call, and `width` is written.
    let count = unsafe { ghostty_unicode_grapheme_width(characters.as_ptr(), characters.len(), &mut width) };
    (count, width)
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

/// Whether the terminal puts `next` into the cell with these characters, when it comes after it.
fn joins(cell: &[u32], next: u32) -> bool {
    // The library's function joins some of the first 256 characters, its terminal none of them.
    !cell.is_empty() && next > 0xFF && measure(&[cell, &[next]].concat()).0 > cell.len()
}

/// Whether two neighbouring characters of this output may be in cells of their own and still join
/// when they are written one after the other.
fn may_join(output: &[u8]) -> bool {
    if output.is_ascii() {
        return false;
    }
    let (mut parser, mut text) = (Parser::default(), Vec::with_capacity(output.len()));
    for byte in output {
        parser.next(*byte, &mut text);
    }
    let characters: Vec<u32> = String::from_utf8_lossy(&text).chars().map(u32::from).collect();
    let mut rest = &characters[..];
    while !rest.is_empty() {
        let (joined, next) = rest.split_at(measure(rest).0.max(1));
        if joined[1..].iter().any(|character| measure(&[*character]).1 > 0) {
            return true;
        }
        rest = next;
    }
    false
}

/// Output that keeps the next character out of the cell before it. Only `src/core/char-width.ts`
/// follows it: for one character, as if the grapheme mode was off.
const APART: &[u8] = b"\x1b[?2027l";

const VS16: u32 = 0xFE0F;

/// A character on the screen.
struct Written {
    column: u16,
    protected: bool,
    /// Output that writes it, with its look, and goes back to the pen.
    output: Vec<u8>,
}

/// Owns a terminal handle.
struct Handle(Terminal);

// SAFETY: the library keeps nothing per thread; only one thread at a time uses a handle, as it is
// not `Sync`.
unsafe impl Send for Handle {}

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
                    out.extend(self.format_line(start, row, trim, before)?);
                    out.extend(b"\r\n");
                    (start, before) = (row, 0);
                }
            }
        }
        let after = extras & !FORMATTER_EXTRA_TABSTOPS;
        out.extend(if format == FORMATTER_FORMAT_VT {
            self.format_line(start, end, trim, before | after)?
        } else {
            self.format_rows(start, end, format, trim, before | after)?
        });
        Ok(out)
    }

    /// The rows of one line as output for a window, whose neighbouring characters stay apart where
    /// they are so here: a program may have written the right one first.
    fn format_line(&self, start: usize, end: usize, trim: bool, mut extras: u32) -> Result<Vec<u8>, Error> {
        let line = self.format_rows(start, end, FORMATTER_FORMAT_VT, trim, extras)?;
        if !may_join(&line) {
            return Ok(line);
        }
        let (mut out, mut from, mut before) = (Vec::new(), self.cell(0, start)?, Vec::new());
        let mut to = from;
        for row in start..end {
            let mut cell = self.cell(0, row)?;
            for x in 0..self.cols() {
                cell.x = x;
                let (empty, part) = self.look(&cell)?;
                if part == CELL_WIDE_SPACER_HEAD {
                    continue;
                }
                if part != CELL_WIDE_SPACER_TAIL {
                    let characters = if empty { Vec::new() } else { self.characters(&cell)? };
                    if characters.first().is_some_and(|first| joins(&before, *first)) {
                        out.extend(self.format_cells(from, to, FORMATTER_FORMAT_VT, trim, extras & FORMATTER_EXTRA_TABSTOPS)?);
                        out.extend(APART);
                        (from, extras) = (cell, extras & !FORMATTER_EXTRA_TABSTOPS);
                    }
                    before = characters;
                }
                to = cell;
            }
        }
        out.extend(self.format_cells(from, self.last_cell(end - 1)?, FORMATTER_FORMAT_VT, trim, extras)?);
        Ok(out)
    }

    /// Whether the line that wraps into `row` must be given as two, because a program changed a
    /// part of it. Where it is empty around the wrap, the formatter steps over the empty cells,
    /// and a terminal does not wrap at that: what follows would land in the row above. The same
    /// happens when only one of the two rows still belongs to the line, and when a wide character
    /// wrapped but the row does not begin with it any more.
    fn breaks(&self, row: usize) -> Result<bool, Error> {
        let (wraps, continues) = (self.row_flag(row - 1, ROW_DATA_WRAP)?, self.row_flag(row, ROW_DATA_WRAP_CONTINUATION)?);
        if !wraps || !continues {
            return Ok(wraps != continues);
        }
        let (first_is_empty, first) = self.look(&self.cell(0, row)?)?;
        let (last_is_empty, _) = self.look(&self.last_cell(row - 1)?)?;
        if first_is_empty || last_is_empty {
            return Ok(true);
        }
        // The row above has room for a narrow character if it was left for a wide one. One that
        // U+FE0E made narrow is wide when it is printed, and wraps again.
        let (_, end) = self.look(&self.cell(self.cols() - 1, row - 1)?)?;
        if end != CELL_WIDE_SPACER_HEAD || first == CELL_WIDE_WIDE {
            return Ok(false);
        }
        let characters = self.characters(&self.cell(0, row)?)?;
        // SAFETY: the call has no conditions.
        Ok(characters.first().is_none_or(|character| unsafe { ghostty_unicode_codepoint_width(*character) } != 2))
    }

    fn row_flag(&self, row: usize, data: c_int) -> Result<bool, Error> {
        let (cell, mut value, mut flag) = (self.cell(0, row)?, 0u64, false);
        // SAFETY: the cell was just found and the terminal has not changed; each value is read as
        // the type that its data documents.
        check("reading a row", unsafe { ghostty_grid_ref_row(&cell, &mut value) })?;
        check("reading a row", unsafe { ghostty_row_get(value, data, (&mut flag as *mut bool).cast()) })?;
        Ok(flag)
    }

    /// Whether the line in a row of the active screen goes on in the next one.
    fn wraps(&self, row: u16) -> Result<bool, Error> {
        self.row_flag(self.history()? + usize::from(row), ROW_DATA_WRAP)
    }

    /// Whether a cell is empty (a half of a wide character is not), and what part it is
    /// (`CELL_WIDE_…`).
    fn look(&self, cell: &GridRef) -> Result<(bool, c_int), Error> {
        let (has_text, wide): (bool, c_int) = (self.cell_data(cell, CELL_DATA_HAS_TEXT)?, self.cell_data(cell, CELL_DATA_WIDE)?);
        Ok((!has_text && wide != CELL_WIDE_SPACER_TAIL, wide))
    }

    /// The characters in a cell; none when it is empty.
    fn characters(&self, cell: &GridRef) -> Result<Vec<u32>, Error> {
        let (mut characters, mut count) = (vec![0; 16], 0);
        loop {
            // SAFETY: as in `row_flag`; the library writes at most as many as there is room for.
            match unsafe { ghostty_grid_ref_graphemes(cell, characters.as_mut_ptr(), characters.len(), &mut count) } {
                OUT_OF_SPACE if count > characters.len() => characters.resize(count, 0),
                result => {
                    check("reading a cell", result)?;
                    characters.truncate(count);
                    return Ok(characters);
                }
            }
        }
    }

    fn cell_data<T: Default>(&self, cell: &GridRef, data: c_int) -> Result<T, Error> {
        let (mut value, mut out) = (0u64, T::default());
        // SAFETY: as in `row_flag`.
        check("reading a cell", unsafe { ghostty_grid_ref_cell(cell, &mut value) })?;
        check("reading a cell", unsafe { ghostty_cell_get(value, data, (&mut out as *mut T).cast()) })?;
        Ok(out)
    }

    /// The last cell of a row, or the one before it when the next character was too wide for the
    /// last: a selection that ends there would go on to that character, in the next row.
    fn last_cell(&self, row: usize) -> Result<GridRef, Error> {
        let last = self.cols() - 1;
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
        self.format_cells(self.cell(0, start)?, self.last_cell(end - 1)?, format, trim, extras)
    }

    fn format_cells(&self, start: GridRef, end: GridRef, format: c_int, trim: bool, extras: u32) -> Result<Vec<u8>, Error> {
        let selection = Selection { start, end, rectangle: false };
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

    /// The first bytes of a character whose rest has not come yet; CAN makes the library forget it.
    fn unfinished(&self) -> Result<Vec<u8>, Error> {
        take("reading an unfinished character", |data, len| unsafe {
            ghostty_terminal_continuation_alloc(self.0, null(), data, len)
        })
    }

    fn cols(&self) -> u16 {
        self.get(TERMINAL_DATA_COLS).unwrap_or(1)
    }

    /// How many rows are above the active screen.
    fn history(&self) -> Result<usize, Error> {
        Ok(self.get::<usize>(TERMINAL_DATA_TOTAL_ROWS)? - usize::from(self.get::<u16>(TERMINAL_DATA_ROWS)?))
    }

    /// Output that sets the look of new text.
    fn pen(&self) -> Result<Vec<u8>, Error> {
        let format = |extras| self.format_cells(self.cell(0, 0)?, self.cell(0, 0)?, FORMATTER_FORMAT_VT, false, extras);
        // The formatter gives it only after a cell.
        Ok(format(FORMATTER_EXTRA_STYLE)?.split_off(format(0)?.len()))
    }

    /// The character in a cell of the active screen.
    fn written(&self, mut column: u16, row: u16) -> Result<Written, Error> {
        const PEN: u32 = FORMATTER_EXTRA_STYLE | FORMATTER_EXTRA_HYPERLINK | FORMATTER_EXTRA_CHARSETS;
        let row = self.history()? + usize::from(row);
        let end = self.cell(column, row)?;
        let (empty, part) = self.look(&end)?;
        column -= u16::from(part == CELL_WIDE_SPACER_TAIL);
        let protected = self.cell_data(&end, CELL_DATA_PROTECTED)?;
        let mut output = self.format_cells(self.cell(column, row)?, end, FORMATTER_FORMAT_VT, false, PEN)?;
        if empty {
            // The formatter steps over an empty cell, or leaves it out when it has no background.
            let step = b"\x1b[1X\x1b[1C";
            let place = output.windows(step.len()).position(|bytes| bytes == step);
            output.splice(place.map_or(0..0, |at| at..at + step.len()), *b" ");
        }
        Ok(Written { column, protected, output })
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

/// What `pass` needs to know from before a sequence.
struct Before {
    /// The alternate screen was shown.
    alternate: bool,
    region: (u16, u16),
    protected: bool,
    /// A character came right before the sequence.
    printed: bool,
}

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
    /// The last byte of text since the last sequence, 0 for none.
    last: u8,
    /// The output may have had a U+FE0F, which only then costs time (`keep_half`).
    selectors: bool,
    /// The first bytes of a character that `keep_half` waits for; the library has not got them.
    pending: Vec<u8>,
    /// Where the cursor came by steps back, until the next character.
    stepped_back: Option<(u16, u16)>,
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
        Ok(Self {
            terminal,
            history_lines,
            parser: Parser::default(),
            last: 0,
            selectors: false,
            pending: Vec::new(),
            stepped_back: None,
            window: Window::new(rows),
            facts: Facts::default(),
        })
    }

    pub fn set_theme(&mut self, theme: Theme) {
        self.window.colors.theme = theme;
    }

    pub fn size(&self) -> (u16, u16) {
        (self.terminal.cols(), self.window.rows())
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
        if output.is_empty() {
            return Vec::new();
        }
        let (mut events, mut text, mut at) = (Vec::new(), std::mem::take(&mut self.pending), 0);
        text.reserve(output.len());
        self.selectors |= output.contains(&0xEF);
        let mut decided = true;
        while at < output.len() {
            let (plain, start) = (self.parser.plain(&output[at..]), if at == 0 { 0 } else { text.len() });
            text.extend_from_slice(&output[at..at + plain]);
            at += plain + 1;
            let sequence = output.get(at - 1).and_then(|byte| self.parser.next(*byte, &mut text));
            if let Some(last) = text[start..].last().copied() {
                decided = !self.selectors || self.keep_halves(&mut text, start);
                self.last = if decided { last } else { 0 };
            }
            let Some(sequence) = sequence else { continue };
            decided = true;
            let before = Before {
                alternate: self.window.alternate().is_some(),
                region: self.window.region(),
                protected: self.window.protected(),
                printed: std::mem::take(&mut self.last) >= b' ',
            };
            let modes = self.window.input_modes();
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
            if self.selectors && matches!(sequence, Sequence::Csi { id, .. } if ERASES.contains(&id)) {
                self.flush(&mut text);
                self.keep_half();
            }
            self.pass(&sequence, &before, &mut text);
            if self.selectors && matches!(sequence, Sequence::Csi { id: CUB, .. }) {
                self.flush(&mut text);
                self.stepped_back = self.terminal.cursor().ok();
            }
            if self.window.protected() != before.protected {
                // In xterm.js more than DECSCA changes this, SGR 0 for one.
                text.extend(protection(self.window.protected()));
            }
        }
        if !decided {
            let cut = std::str::from_utf8(&text).err().filter(|error| error.error_len().is_none());
            self.pending = cut.map_or(Vec::new(), |error| text.split_off(error.valid_up_to()));
        }
        self.terminal.write(&text);
        events
    }

    /// Gives the library the text from `start` on, with `keep_half` before a character that is
    /// written over the second half of another. False when it is still to come: the text ends in a
    /// part of a character, or in some that join that other one.
    fn keep_halves(&mut self, text: &mut Vec<u8>, start: usize) -> bool {
        let new = text.split_off(start);
        let (mut begins, mut decided) = (self.last < b' ', true);
        for run in new.split_inclusive(|byte| *byte < b' ') {
            let mut given = 0;
            if begins && run[0] >= b' ' {
                self.flush(text);
                (given, decided) = self.begin(run);
                self.stepped_back = None;
            }
            text.extend(&run[given..]);
            let last = run[run.len() - 1];
            begins = last < b' ';
            if last == 0x08 {
                self.flush(text);
                self.stepped_back = self.terminal.cursor().ok();
            }
        }
        decided
    }

    /// `keep_halves` for text that begins here. Returns how much of it the library has got already.
    fn begin(&self, run: &[u8]) -> (usize, bool) {
        let Some(mut cell) = self.half() else { return (0, true) };
        let characters = run.utf8_chunks().next().map_or("", |chunk| chunk.valid());
        for (at, character) in characters.char_indices() {
            if character < ' ' {
                return (0, true);
            }
            if joins(&cell, character.into()) {
                cell.push(character.into());
            } else if measure(&[character.into()]).1 > 0 {
                self.terminal.write(&run[..at]);
                self.keep_half();
                return (at, true);
            }
        }
        (0, false)
    }

    /// The characters whose second half is under the cursor, if they take two columns only because
    /// of a U+FE0F and the cursor did not come by steps back.
    fn half(&self) -> Option<Vec<u32>> {
        let (x, y) = self.terminal.cursor().ok()?;
        if x == 0 || x == self.terminal.cols() || self.stepped_back == Some((x, y)) {
            return None;
        }
        let mut cell = self.terminal.cell(x, self.terminal.history().ok()? + usize::from(y)).ok()?;
        if self.terminal.look(&cell).ok()?.1 != CELL_WIDE_SPACER_TAIL {
            return None;
        }
        cell.x -= 1;
        let characters = self.terminal.characters(&cell).ok()?;
        let others: Vec<u32> = characters.iter().copied().filter(|character| *character != VS16).collect();
        (measure(&others).1 == 1).then_some(characters)
    }

    /// Puts the character that `half` finds into its first column, before something is written or
    /// erased at the second one, which would erase it whole. A program that takes such an emoji for
    /// one column (vim does) does not mean it. After steps back it does: these are as many as the
    /// program thinks there are, and lead to the emoji itself.
    fn keep_half(&self) {
        let (Some(_), Ok((x, y))) = (self.half(), self.terminal.cursor()) else { return };
        let Ok(Written { protected, output, .. }) = self.terminal.written(x, y) else { return };
        let output = String::from_utf8_lossy(&output).replace('\u{fe0f}', "");
        let (replace, insert): (&[u8], &[u8]) = if self.window.insert() { (b"\x1b[4l", b"\x1b[4h") } else { (b"", b"") };
        self.terminal.write(&[b"\x08", replace, &self.again(protected, output.as_bytes()), insert].concat());
    }

    /// Adds a sequence to the library's input if xterm.js knows it, in the form that makes the
    /// library do what xterm.js does.
    fn pass(&self, sequence: &Sequence, before: &Before, text: &mut Vec<u8>) {
        let Before { alternate, region, printed, .. } = *before;
        let raw = self.parser.raw();
        match sequence {
            Sequence::Csi { id: DECSET | DECRST, params } => {
                let changed = self.window.alternate().is_some() != alternate;
                if changed && region != self.window.region() {
                    // Each screen of xterm.js has its own scrolling region, the library has one.
                    self.flush(text);
                    text.extend(self.region(self.window.region()));
                }
                let on = matches!(sequence, Sequence::Csi { id: DECSET, .. });
                for mode in params.values().iter().filter(|mode| DEC_MODES.contains(mode)) {
                    let mode = match mode {
                        // On the alternate screen the library would clear it once more.
                        1049 if on && alternate => &1048,
                        47 | 1047 if on && alternate => continue,
                        // This would clear the screen it leaves, and forget a pending wrap with it.
                        1047 if !on => &47,
                        _ => mode,
                    };
                    text.extend(format!("\x1b[?{mode}{}", char::from(raw[raw.len() - 1])).as_bytes());
                    if !on && matches!(mode, 1048 | 1049) {
                        self.restored(text);
                    }
                }
                if changed && !alternate {
                    // The alternate screen always begins empty, in the background of the pen.
                    self.flush(text);
                    let cursor = self.terminal.cursor().unwrap_or_default();
                    self.terminal.write(b"\x1b[2J");
                    text.extend(self.place(cursor, self.window.region().0));
                }
            }
            Sequence::Csi { id: DECSTR, .. } => text.extend(b"\x1b[!p\x1b]8;;\x1b\\"),
            Sequence::Csi { id: ED | DECSED, params } if params.first() > 3 => {}
            Sequence::Csi { id: ED | EL | DECSED | DECSEL, params } => {
                self.flush(text);
                let cursor = self.terminal.cursor().unwrap_or_default();
                if cursor.0 < self.terminal.cols() {
                    return text.extend(raw);
                }
                // With a wrap pending, the cursor of xterm.js is beyond the last column and stays
                // there. The library would erase that column and forget the wrap.
                let whole = self.place(cursor, region.0);
                self.terminal.write(raw);
                text.extend(if params.first() == 0 { whole } else { self.place(cursor, region.0) });
            }
            Sequence::Csi { id: SU, params } => {
                // xterm.js drops the rows, the library would move them to the history.
                self.flush(text);
                let cursor = self.terminal.cursor().unwrap_or_default();
                let top = if self.window.origin() { 0 } else { region.0 };
                self.terminal.write(format!("\x1b[{}H\x1b[{}M", top + 1, params.first().max(1)).as_bytes());
                text.extend(self.place(cursor, region.0));
            }
            // xterm.js repeats only what was printed right before.
            Sequence::Csi { id: REP, .. } if !printed => {}
            Sequence::Csi { id: REP, params } => text.extend(format!("\x1b[{}b", params.first().max(1)).as_bytes()),
            Sequence::Csi { id: SGR, params } => text.extend(sgr(raw, params)),
            Sequence::Csi { id: SCOSC, .. } => text.extend(b"\x1b7"),
            Sequence::Csi { id: SCORC, .. } | Sequence::Esc { id: DECRC } => {
                text.extend(b"\x1b8");
                self.restored(text);
            }
            Sequence::Csi { id, params } if COUNTED_CSI.contains(id) && params.first() == 0 => {
                text.extend(b"\x1b[1");
                text.extend(raw[2..].iter().filter(|byte| !(b'0'..=b';').contains(*byte)));
            }
            Sequence::Csi { id, .. } if CSI.contains(id) || COUNTED_CSI.contains(id) => text.extend(raw),
            Sequence::Esc { id: RIS } => {
                text.extend(raw);
                if self.window.newline() {
                    // This mode outlives the reset in xterm.js.
                    text.extend(b"\x1b[20h");
                }
            }
            // For xterm.js these choose the character set of all text, for the library only of
            // text in 8 bits.
            Sequence::Esc { id: LS1R } => text.push(0x0E),
            Sequence::Esc { id: LS2R } => text.extend(b"\x1bn"),
            Sequence::Esc { id: LS3R } => text.extend(b"\x1bo"),
            Sequence::Esc { id: RI } => {
                // The library would keep a pending wrap.
                self.flush(text);
                let (x, y) = self.terminal.cursor().unwrap_or_default();
                text.extend(self.place((x.min(self.terminal.cols() - 1), y), region.0));
                text.extend(raw);
            }
            Sequence::Esc { id } if ESC.contains(id) => text.extend(raw),
            Sequence::Esc { id: 0x100..=0xFFFF } if b"()*+-.".contains(&raw[1]) => text.extend(raw),
            Sequence::Osc { ident: 8, data } => text.extend([b"\x1b]8;", &data[..], b"\x1b\\"].concat()),
            _ => {}
        }
    }

    fn flush(&self, text: &mut Vec<u8>) {
        self.terminal.write(&std::mem::take(text));
    }

    /// Output that puts the cursor back where `Handle::cursor` found it. `top` is the first row of
    /// the scrolling region. When the next character wraps there, that comes back by writing the
    /// last character of the row again, with the look it has now.
    fn place(&self, (x, y): (u16, u16), top: u16) -> Vec<u8> {
        let above = if self.window.origin() { top } else { 0 };
        let to = |column| format!("\x1b[{};{}H", y.saturating_sub(above) + 1, column + 1).into_bytes();
        if x < self.terminal.cols() {
            return to(x);
        }
        let Ok(Written { column, protected, output }) = self.terminal.written(x - 1, y) else { return to(x) };
        [&to(column)[..], &self.again(protected, &output)].concat()
    }

    /// Output that writes a character (`Written`) again, with the look it has now.
    fn again(&self, protected: bool, output: &[u8]) -> Vec<u8> {
        let plain = b"\x1b[0m\x1b]8;;\x1b\\\x1b(B\x0f";
        [&plain[..], &protection(protected), output, &protection(self.window.protected())].concat()
    }

    /// Completes the restoring of a saved cursor: the library brings a pending wrap and the origin
    /// mode back with it, xterm.js does not.
    fn restored(&self, text: &mut Vec<u8>) {
        self.flush(text);
        let (x, y) = self.terminal.cursor().unwrap_or_default();
        text.extend(format!("\x1b[?6{}", if self.window.origin() { 'h' } else { 'l' }).as_bytes());
        text.extend(self.place((x.min(self.terminal.cols() - 1), y), self.window.region().0));
    }

    /// Output that gives the library a scrolling region and leaves the cursor where it is.
    fn region(&self, (top, bottom): (u16, u16)) -> Vec<u8> {
        let mut out = format!("\x1b[{};{}r", top + 1, bottom + 1).into_bytes();
        out.extend(self.place(self.terminal.cursor().unwrap_or_default(), top));
        out
    }

    pub fn resize(&mut self, cols: u16, rows: u16) -> Result<(), Error> {
        if cols == 0 || rows == 0 {
            return Err(Error("resizing", INVALID_VALUE));
        }
        let (terminal, height, (x, y)) = (&self.terminal, self.window.rows(), self.terminal.cursor()?);
        let resize = |cols, rows| check("resizing", unsafe { ghostty_terminal_resize(terminal.0, cols, rows, 0, 0) });
        let place = |y: u16| terminal.write(format!("\x1b[{};{}H", y + 1, x.min(cols - 1) + 1).as_bytes());
        let (unfinished, pen) = (terminal.unfinished()?, terminal.pen()?);
        terminal.write(b"\x18\x1b[?6l");
        if rows < height && y + 1 < height {
            // xterm.js drops the rows below the cursor first. The library does so with empty ones.
            terminal.write(format!("\x1b[{}H\x1b[0m\x1b[J", rows.max(y + 1) + 1).as_bytes());
        }
        if cols != terminal.cols() && self.window.alternate().is_none() {
            self.cut_line(y, cols)?;
        }
        terminal.write(&pen);
        place(y);
        // xterm.js changes the rows first.
        resize(terminal.cols(), rows)?;
        self.window.resize(rows);
        resize(cols, rows)?;
        let y = terminal.cursor()?.1;
        if self.window.origin() {
            terminal.write(b"\x1b[?6h");
        }
        place(y);
        terminal.write(&unfinished);
        Ok(())
    }

    /// Makes each row of the line at row `y`, where the cursor is, a line of its own that fits into
    /// `cols`. When the width changes, xterm.js does not wrap this line again but cuts its rows
    /// off, and a shell counts on it: it goes up as many rows as the line had and writes it anew.
    fn cut_line(&self, y: u16, cols: u16) -> Result<(), Error> {
        let (terminal, width) = (&self.terminal, self.terminal.cols());
        let (mut first, mut last) = (y, y);
        while first > 0 && terminal.wraps(first - 1)? {
            first -= 1;
        }
        while last + 1 < self.window.rows() && terminal.wraps(last)? {
            last += 1;
        }
        // Erasing the end of a row also ends its wrap.
        let erase = |row: u16, column: u16| terminal.write(format!("\x1b[{};{}H\x1b[0m\x1b[K", row + 1, column + 1).as_bytes());
        if cols < width {
            let history = terminal.history()?;
            for row in first..=last {
                let (_, part) = terminal.look(&terminal.cell(cols, history + usize::from(row))?)?;
                erase(row, cols - u16::from(part == CELL_WIDE_SPACER_TAIL));
            }
            return Ok(());
        }
        for row in first..last {
            let Written { column, output, .. } = terminal.written(width - 1, row)?;
            erase(row, column);
            terminal.write(&output);
        }
        Ok(())
    }

    /// The normal screen, when the program shows the alternate one.
    fn normal(&self) -> Result<Option<Handle>, Error> {
        // Only the active screen can be formatted. In a copy, leaving the alternate screen brings
        // back the normal one with its own cursor.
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
        let cursor = self.terminal.cursor()?;
        if self.window.origin() {
            // This mode moves the cursor, and its position counts from the scrolling region then.
            out.extend(b"\x1b[?6h");
        }
        if self.window.origin() || cursor.0 == self.terminal.cols() {
            out.extend(self.place(cursor, self.window.region().0));
        }
        // The library may wait for the rest of a character, the parser for that of a sequence.
        out.extend(self.terminal.unfinished()?);
        out.extend(&self.pending);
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

/// Output for DECSCA.
fn protection(on: bool) -> [u8; 5] {
    [0x1b, b'[', b'0' + u8::from(on), b'"', b'q']
}

/// The longest SGR, in parameters, that the library is given whole: it drops one of 25.
const MAX_SGR: usize = 16;

/// An SGR (`ESC [ … m`) for the library: a long one as several.
fn sgr(raw: &[u8], params: &Params) -> Vec<u8> {
    if raw.iter().filter(|byte| matches!(byte, b';' | b':')).count() < MAX_SGR {
        return raw.to_vec();
    }
    let all: Vec<&[u8]> = raw[2..raw.len() - 1].split(|byte| *byte == b';').take(params.values().len()).collect();
    let (mut out, mut at) = (Vec::new(), 0);
    while at < all.len() {
        // A colour stays whole.
        let length = if matches!(params.values()[at], 38 | 48 | 58) { color_length(params, at) } else { 0 };
        let end = (at + length + 1).min(all.len());
        out.extend([b"\x1b[", &all[at..end].join(&b';')[..], b"m"].concat());
        at = end;
    }
    out
}

const ED: u32 = id(b"J");
const EL: u32 = id(b"K");
const DECSED: u32 = id(b"?J");
const DECSEL: u32 = id(b"?K");
const SU: u32 = id(b"S");
const REP: u32 = id(b"b");
const SGR: u32 = id(b"m");
const SCOSC: u32 = id(b"s");
const SCORC: u32 = id(b"u");
const DECRC: u32 = id(b"8");
const RI: u32 = id(b"M");
const CUB: u32 = id(b"D");
const RIS: u32 = id(b"c");
const LS1R: u32 = id(b"~");
const LS2R: u32 = id(b"}");
const LS3R: u32 = id(b"|");

/// These erase or move the cell under the cursor.
const ERASES: [u32; 7] = [ED, EL, DECSED, DECSEL, id(b"X"), id(b"P"), id(b"@")];

/// The DEC modes of xterm.js that change its screen or how it is written to. Not among them is
/// 2027: a program must not turn off the grapheme mode, which the window always has.
const DEC_MODES: [u32; 9] = [1, 6, 7, 25, 45, 47, 1047, 1048, 1049];

/// The CSI sequences of xterm.js, without queries and cursor shapes, that `pass` does not name.
/// These have a count, which is 1 when it is 0 or left out. The library does not know SL, SR,
/// DECIC and DECDC, which move columns.
const COUNTED_CSI: [u32; 19] = [
    id(b"@"), id(b"A"), id(b"B"), id(b"C"), id(b"D"), id(b"E"), id(b"F"), id(b"G"), id(b"I"), id(b"L"), id(b"M"),
    id(b"P"), id(b"T"), id(b"X"), id(b"Z"), id(b"a"), id(b"d"), id(b"e"),
    id(b"`"),
];
const CSI: [u32; 6] = [id(b"H"), id(b"f"), id(b"g"), id(b"h"), id(b"l"), id(b"r")];

/// The ESC sequences of xterm.js besides the character sets (`ESC ( 0`).
const ESC: [u32; 9] =
    [id(b"7"), id(b"D"), id(b"E"), id(b"H"), id(b"n"), id(b"o"), id(b"%@"), id(b"%G"), id(b"#8")];
