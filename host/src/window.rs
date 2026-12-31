//! What a program can ask of its terminal, answered as xterm.js 6 does, byte for byte: Mindal's
//! window is xterm.js, and a program must not count on what libghostty-vt could do beyond it.
//!
//! The modes are followed here and not read from libghostty-vt, which knows more of them and
//! resets others; so `restore` brings a new xterm.js to the modes the window has.
use crate::colors::Colors;
use crate::parser::{id, Params, Sequence, DECRST, DECSET, DECSTR};

#[derive(Debug, Clone, Copy, PartialEq)]
struct Buffer {
    /// The scrolling region, first and last row.
    top: u16,
    bottom: u16,
    /// Whether DECSC saved a pen that protects characters.
    saved_protected: bool,
}

#[derive(Debug, Default, Clone, PartialEq)]
struct Modes {
    cursor_keys: bool,
    keypad: bool,
    bracketed_paste: bool,
    insert: bool,
    origin: bool,
    reverse_wrap: bool,
    focus: bool,
    synchronized: bool,
    no_wrap: bool,
    /// The parameter of DECSCUSR, 0 for the user's own cursor.
    cursor_style: u32,
}

/// The modes that Mindal needs for typing into a session.
#[derive(Debug, Default, Clone, Copy, PartialEq)]
pub struct InputModes {
    pub bracketed_paste: bool,
    pub application_cursor: bool,
}

#[derive(Debug)]
pub struct Window {
    pub colors: Colors,
    rows: u16,
    modes: Modes,
    /// These four outlive every reset, as in xterm.js.
    newline: bool,
    cursor_blink: Option<bool>,
    cursor_hidden: bool,
    /// The mode that opened the alternate screen (47, 1047 or 1049), if it is shown.
    alternate: Option<u32>,
    /// The mouse protocol's mode (9, 1000, 1002, 1003) and encoding's (1006, 1016), 0 for none.
    mouse: u32,
    mouse_encoding: u32,
    /// The pen protects what it writes (DECSCA).
    protected: bool,
    /// The normal and the alternate screen.
    buffers: [Buffer; 2],
}

impl Window {
    pub fn new(rows: u16) -> Self {
        Self {
            colors: Colors::default(),
            rows,
            modes: Modes::default(),
            newline: false,
            cursor_blink: None,
            cursor_hidden: false,
            alternate: None,
            mouse: 0,
            mouse_encoding: 0,
            protected: false,
            buffers: [Self::buffer(rows); 2],
        }
    }

    fn buffer(rows: u16) -> Buffer {
        Buffer { top: 0, bottom: rows.saturating_sub(1), saved_protected: false }
    }

    pub fn resize(&mut self, rows: u16) {
        self.rows = rows;
        for buffer in &mut self.buffers {
            (buffer.top, buffer.bottom) = (0, rows.saturating_sub(1));
        }
    }

    pub fn input_modes(&self) -> InputModes {
        InputModes { bracketed_paste: self.modes.bracketed_paste, application_cursor: self.modes.cursor_keys }
    }

    pub fn rows(&self) -> u16 {
        self.rows
    }

    pub fn alternate(&self) -> Option<u32> {
        self.alternate
    }

    pub fn origin(&self) -> bool {
        self.modes.origin
    }

    pub fn protected(&self) -> bool {
        self.protected
    }

    /// Whether a character moves the rest of its row to the right.
    pub fn insert(&self) -> bool {
        self.modes.insert
    }

    /// Whether a line feed also goes to the first column.
    pub fn newline(&self) -> bool {
        self.newline
    }

    /// First and last row of the scrolling region.
    pub fn region(&self) -> (u16, u16) {
        self.region_of(self.alternate.is_some())
    }

    /// The same of the normal or of the alternate screen: each has its own.
    pub fn region_of(&self, alternate: bool) -> (u16, u16) {
        let Buffer { top, bottom, .. } = self.buffers[usize::from(alternate)];
        (top, bottom)
    }

    fn active(&mut self) -> &mut Buffer {
        &mut self.buffers[usize::from(self.alternate.is_some())]
    }

    /// Follows a sequence; returns the reply to a query. `cursor` gives the cursor's column and
    /// row, from 0; the column is the width when the next character wraps.
    pub fn sequence(&mut self, sequence: &Sequence, cursor: impl FnOnce() -> (u16, u16)) -> Option<String> {
        match sequence {
            Sequence::Csi { id, params } => return self.csi(*id, params, cursor),
            Sequence::Esc { id } => self.esc(*id),
            Sequence::Osc { ident, data } => {
                let replies = self.colors.osc(*ident, &String::from_utf8_lossy(data));
                return Some(replies).filter(|replies| !replies.is_empty());
            }
            Sequence::Dcs { id, data } if *id == self::id(b"$q") => return Some(self.setting(data)),
            Sequence::Dcs { .. } => {}
        }
        None
    }

    fn esc(&mut self, sequence: u32) {
        const KEYPAD: u32 = id(b"=");
        const NO_KEYPAD: u32 = id(b">");
        const SAVE: u32 = id(b"7");
        const RESTORE: u32 = id(b"8");
        const RESET: u32 = id(b"c");
        match sequence {
            KEYPAD => self.modes.keypad = true,
            NO_KEYPAD => self.modes.keypad = false,
            SAVE => self.save(),
            RESTORE => self.protected = self.active().saved_protected,
            RESET => {
                self.modes = Modes::default();
                (self.alternate, self.mouse, self.mouse_encoding, self.protected) = (None, 0, 0, false);
                self.buffers = [Self::buffer(self.rows); 2];
            }
            _ => {}
        }
    }

    fn save(&mut self) {
        self.active().saved_protected = self.protected;
    }

    fn csi(&mut self, sequence: u32, params: &Params, cursor: impl FnOnce() -> (u16, u16)) -> Option<String> {
        const DA1: u32 = id(b"c");
        const DA2: u32 = id(b">c");
        const DSR: u32 = id(b"n");
        const DEC_DSR: u32 = id(b"?n");
        const DECRQM: u32 = id(b"$p");
        const DEC_DECRQM: u32 = id(b"?$p");
        const SM: u32 = id(b"h");
        const RM: u32 = id(b"l");
        const SGR: u32 = id(b"m");
        const DECSCUSR: u32 = id(b" q");
        const DECSCA: u32 = id(b"\"q");
        const DECSTBM: u32 = id(b"r");
        const SAVE: u32 = id(b"s");
        const RESTORE: u32 = id(b"u");

        let first = params.first();
        match sequence {
            DA1 if first == 0 => return Some("\x1b[?1;2c".into()),
            DA2 if first == 0 => return Some("\x1b[>0;276;0c".into()),
            DSR if first == 5 => return Some("\x1b[0n".into()),
            DSR | DEC_DSR if first == 6 => {
                let (x, y) = cursor();
                let prefix = if sequence == DSR { "" } else { "?" };
                return Some(format!("\x1b[{prefix}{};{}R", y + 1, x + 1));
            }
            DECRQM => return Some(format!("\x1b[{first};{}$y", self.mode(first))),
            DEC_DECRQM => return Some(format!("\x1b[?{first};{}$y", self.dec_mode(first))),
            SM | RM => {
                for mode in params.values() {
                    match mode {
                        4 => self.modes.insert = sequence == SM,
                        20 => self.newline = sequence == SM,
                        _ => {}
                    }
                }
            }
            DECSET | DECRST => params.values().iter().for_each(|mode| self.set(*mode, sequence == DECSET)),
            SGR if resets_pen(params) => self.protected = false,
            DECSTR => {
                (self.modes, self.cursor_hidden, self.protected) = (Modes::default(), false, false);
                *self.active() = Self::buffer(self.rows);
            }
            DECSCUSR if first <= 6 => self.modes.cursor_style = first,
            DECSCA if first <= 2 => self.protected = first == 1,
            DECSTBM => {
                let rows = u32::from(self.rows);
                let top = first.max(1);
                let bottom = params.get(1).filter(|bottom| (1..=rows).contains(bottom)).unwrap_or(rows);
                if bottom > top {
                    let buffer = self.active();
                    (buffer.top, buffer.bottom) = (top as u16 - 1, bottom as u16 - 1);
                }
            }
            SAVE => self.save(),
            RESTORE => self.protected = self.active().saved_protected,
            _ => {}
        }
        None
    }

    fn set(&mut self, mode: u32, on: bool) {
        match mode {
            1 => self.modes.cursor_keys = on,
            6 => self.modes.origin = on,
            7 => self.modes.no_wrap = !on,
            12 => self.cursor_blink = Some(on),
            25 => self.cursor_hidden = !on,
            45 => self.modes.reverse_wrap = on,
            66 => self.modes.keypad = on,
            9 | 1000 | 1002 | 1003 => self.mouse = if on { mode } else { 0 },
            1004 => self.modes.focus = on,
            1006 | 1016 => self.mouse_encoding = if on { mode } else { 0 },
            1048 if on => self.save(),
            1048 => self.protected = self.active().saved_protected,
            47 | 1047 | 1049 if on => {
                if mode == 1049 {
                    self.save();
                }
                self.alternate.get_or_insert(mode);
            }
            47 | 1047 | 1049 => {
                if self.alternate.take().is_some() {
                    (self.buffers[1].top, self.buffers[1].bottom) = (0, self.rows.saturating_sub(1));
                }
                if mode == 1049 {
                    self.protected = self.active().saved_protected;
                }
            }
            2004 => self.modes.bracketed_paste = on,
            2026 => self.modes.synchronized = on,
            _ => {}
        }
    }

    /// The state of an ANSI mode in DECRPM: 0 not known, 1 set, 2 reset, 3 and 4 always so.
    fn mode(&self, mode: u32) -> u8 {
        match mode {
            2 => 4,
            4 => report(self.modes.insert),
            12 => 3,
            20 => report(self.newline),
            _ => 0,
        }
    }

    fn dec_mode(&self, mode: u32) -> u8 {
        match mode {
            1 => report(self.modes.cursor_keys),
            6 => report(self.modes.origin),
            7 => report(!self.modes.no_wrap),
            8 => 3,
            9 | 1000 | 1002 | 1003 => report(self.mouse == mode),
            12 => report(self.cursor_blink == Some(true)),
            25 => report(!self.cursor_hidden),
            45 => report(self.modes.reverse_wrap),
            66 => report(self.modes.keypad),
            67 | 1005 | 1015 => 4,
            1004 => report(self.modes.focus),
            1006 | 1016 => report(self.mouse_encoding == mode),
            1048 => 1,
            47 | 1047 | 1049 => report(self.alternate.is_some()),
            2004 => report(self.modes.bracketed_paste),
            2026 => report(self.modes.synchronized),
            _ => 0,
        }
    }

    /// The reply to DECRQSS.
    fn setting(&mut self, name: &[u8]) -> String {
        let value = match name {
            b"\"q" => format!("{}\"q", u8::from(self.protected)),
            b"\"p" => "61;1\"p".into(),
            b"r" => {
                let Buffer { top, bottom, .. } = *self.active();
                format!("{};{}r", top + 1, bottom + 1)
            }
            b"m" => "0m".into(),
            b" q" => format!("{} q", if self.cursor_blink == Some(true) { 1 } else { 2 }),
            _ => return "\x1bP0$r\x1b\\".into(),
        };
        format!("\x1bP1$r{value}\x1b\\")
    }

    /// Output that sets the modes in a new terminal, except origin mode, which moves the cursor.
    pub fn restore(&self) -> String {
        let modes = &self.modes;
        // A reset does not bring these two back in xterm.js.
        let mut out = format!("\x1b[?25{}\x1b[20{}", if self.cursor_hidden { 'l' } else { 'h' }, if self.newline { 'h' } else { 'l' });
        for (on, sequence) in [
            (modes.cursor_keys, "\x1b[?1h"),
            (modes.no_wrap, "\x1b[?7l"),
            (self.cursor_blink == Some(true), "\x1b[?12h"),
            (self.cursor_blink == Some(false), "\x1b[?12l"),
            (modes.reverse_wrap, "\x1b[?45h"),
            (modes.keypad, "\x1b[?66h"),
            (modes.focus, "\x1b[?1004h"),
            (modes.bracketed_paste, "\x1b[?2004h"),
            (modes.synchronized, "\x1b[?2026h"),
            (modes.insert, "\x1b[4h"),
        ] {
            if on {
                out += sequence;
            }
        }
        for mode in [self.mouse, self.mouse_encoding].into_iter().filter(|mode| *mode != 0) {
            out += &format!("\x1b[?{mode}h");
        }
        if modes.cursor_style != 0 {
            out += &format!("\x1b[{} q", modes.cursor_style);
        }
        out
    }
}

fn report(on: bool) -> u8 {
    if on { 1 } else { 2 }
}

/// Whether an SGR has a 0 that is not a part of a colour (`38;5;0`).
fn resets_pen(params: &Params) -> bool {
    let mut index = 0;
    while let Some(value) = params.get(index) {
        match value {
            0 => return true,
            38 | 48 | 58 => index += color_length(params, index),
            _ => {}
        }
        index += 1;
    }
    false
}

/// How many parameters after the one at `start` belong to its colour, as xterm.js counts them.
pub fn color_length(params: &Params, start: usize) -> usize {
    let (mut length, mut kind, mut shift) = (0, 0, 0);
    while let Some(value) = params.get(start + length).filter(|_| length + shift < 6) {
        if length == 1 {
            kind = value;
        }
        if params.has_subs(start + length) || (kind == 5 && length + shift >= 2) || (kind == 2 && length + shift >= 5) {
            break;
        }
        if kind != 0 {
            shift = 1;
        }
        length += 1;
    }
    length
}
