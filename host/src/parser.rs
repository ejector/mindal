//! Splits a program's output into text and escape sequences, with the rules of xterm.js 6 (its
//! `EscapeSequenceParser`): Mindal's window is xterm.js, and the host must see the same sequences.

/// Longest OSC or DCS; a longer one is ignored, as if it was not known.
pub const MAX_STRING: usize = 1 << 20;

/// Longest other sequence; a longer one is ignored too.
pub const MAX_SEQUENCE: usize = 4 << 10;

/// The biggest parameter and the most of them, as in xterm.js.
const MAX_PARAM: u32 = 0x7FFF_FFFF;
const MAX_PARAMS: usize = 32;

const ESC: u8 = 0x1b;
const CAN: u8 = 0x18;
const SUB: u8 = 0x1a;

/// A complete sequence. `id` is the prefix, the intermediates and the final byte (see `id`).
#[derive(Debug, PartialEq)]
pub enum Sequence {
    Csi { id: u32, params: Params },
    Esc { id: u32 },
    Osc { ident: u32, data: Vec<u8> },
    Dcs { id: u32, data: Vec<u8> },
}

/// The `id` of a sequence: `id(b"?$p")` is DECRQM for DEC modes.
pub const fn id(bytes: &[u8]) -> u32 {
    let (mut id, mut i) = (0, 0);
    while i < bytes.len() {
        id = id << 8 | bytes[i] as u32;
        i += 1;
    }
    id
}

pub const DECSET: u32 = id(b"?h");
pub const DECRST: u32 = id(b"?l");
pub const DECSTR: u32 = id(b"!p");

/// The parameters of a CSI: at least one, 0 when left out.
#[derive(Debug, Clone, PartialEq)]
pub struct Params {
    values: Vec<u32>,
    /// Which parameters have sub-parameters (`4:3`), as a bit mask.
    with_subs: u32,
    in_sub: bool,
    full: bool,
}

impl Default for Params {
    fn default() -> Self {
        Self { values: vec![0], with_subs: 0, in_sub: false, full: false }
    }
}

impl Params {
    fn add(&mut self, byte: u8) {
        match byte {
            b';' if self.values.len() == MAX_PARAMS => self.full = true,
            b';' => {
                self.in_sub = false;
                self.values.push(0);
            }
            b':' => {
                self.in_sub = true;
                if !self.full {
                    self.with_subs |= 1 << (self.values.len() - 1);
                }
            }
            _ if self.in_sub || self.full => {}
            digit => {
                let last = self.values.last_mut().expect("never empty");
                *last = last.saturating_mul(10).saturating_add(u32::from(digit - b'0')).min(MAX_PARAM);
            }
        }
    }

    pub fn first(&self) -> u32 {
        self.values[0]
    }

    pub fn get(&self, index: usize) -> Option<u32> {
        self.values.get(index).copied()
    }

    pub fn values(&self) -> &[u32] {
        &self.values
    }

    pub fn has_subs(&self, index: usize) -> bool {
        self.with_subs & 1 << index != 0
    }
}

#[derive(Debug, Default, Clone, Copy, PartialEq)]
enum State {
    #[default]
    Ground,
    Escape,
    EscapeIntermediate,
    CsiEntry,
    CsiParam,
    CsiIntermediate,
    CsiIgnore,
    /// APC, PM or SOS.
    Ignored,
    Osc,
    DcsEntry,
    DcsParam,
    DcsIntermediate,
    DcsIgnore,
    DcsPayload,
}
use State::*;

#[derive(Debug, Default)]
pub struct Parser {
    state: State,
    id: u32,
    params: Params,
    /// The bytes of an ESC or CSI sequence, also after it is complete; the payload of a string.
    raw: Vec<u8>,
    /// The payload passed `MAX_STRING`.
    too_long: bool,
    /// The byte 0xC2 arrived, and with the next one it may be a C1 control (U+0080 to U+009F).
    held: bool,
    /// The first byte of a character ended a sequence; its other bytes are dropped with it.
    dropping: bool,
}

impl Parser {
    /// How many of the next bytes are plain text, which needs no parsing.
    pub fn plain(&self, output: &[u8]) -> usize {
        if self.state != Ground || self.held || self.dropping {
            return 0;
        }
        output.iter().position(|byte| matches!(*byte, ESC | 0xC2)).unwrap_or(output.len())
    }

    /// Takes the next byte: adds characters and C0 controls to `text`, returns the sequence that
    /// the byte completes.
    pub fn next(&mut self, byte: u8, text: &mut Vec<u8>) -> Option<Sequence> {
        if !std::mem::take(&mut self.held) {
            self.held = byte == 0xC2;
            return if self.held { None } else { self.step(byte, text) };
        }
        match byte {
            // A C1 control is what ESC and a letter are, but only ST completes a string: the others
            // cancel it. So one of the two steps at most gives a sequence that does something.
            0x84 | 0x85 | 0x88 | 0x90 | 0x98 | 0x9B..=0x9F => {
                if byte != 0x9C {
                    self.step(CAN, text);
                }
                let ended = self.step(ESC, text);
                let own = self.step(byte - 0x40, text);
                ended.or(own)
            }
            // xterm.js does not know the others: they only end a sequence.
            0x80..=0x9F => self.step(CAN, text),
            _ => {
                self.step(0xC2, text);
                self.step(byte, text)
            }
        }
    }

    /// The bytes of the CSI or ESC sequence that `next` returned.
    pub fn raw(&self) -> &[u8] {
        &self.raw
    }

    fn step(&mut self, byte: u8, text: &mut Vec<u8>) -> Option<Sequence> {
        if std::mem::take(&mut self.dropping) && (0x80..=0xBF).contains(&byte) {
            self.dropping = true;
            return None;
        }
        match (self.state, byte) {
            (_, ESC | CAN | SUB) => {
                let ended = self.end_string(byte == ESC);
                self.state = if byte == ESC { Escape } else { Ground };
                self.id = 0;
                self.raw.clear();
                self.raw.push(ESC);
                return ended;
            }
            (Osc, 0x07) => {
                let ended = self.end_string(true);
                self.state = Ground;
                return ended;
            }
            (Ground, _) => text.push(byte),
            (Osc, 0x20..) | (DcsPayload, 0x00..=0x7E | 0x80..) => self.put(byte),
            (Osc | DcsPayload | DcsIgnore, _) | (CsiIgnore, 0x80..) => {}
            // A character that is not ASCII ends the others, also an APC.
            (_, 0x80..) => {
                self.state = Ground;
                self.dropping = true;
            }
            (Ignored, _) | (DcsEntry | DcsParam | DcsIntermediate, 0x00..=0x1F) | (_, 0x7F) => {}
            // C0 controls work inside a sequence.
            (_, 0x00..=0x1F) => text.push(byte),
            (Escape, b']' | b'P' | b'X' | b'^' | b'_') => {
                self.state = match byte {
                    b']' => Osc,
                    b'P' => DcsEntry,
                    _ => Ignored,
                };
                self.raw = Vec::new();
                self.too_long = false;
            }
            _ => {
                if self.raw.len() < MAX_SEQUENCE {
                    self.raw.push(byte);
                } else if matches!(self.state, CsiEntry | CsiParam | CsiIntermediate) {
                    self.state = CsiIgnore;
                }
                return self.step_sequence(byte);
            }
        }
        None
    }

    /// A byte from 0x20 to 0x7E of an ESC or CSI sequence or of the start of a DCS.
    fn step_sequence(&mut self, byte: u8) -> Option<Sequence> {
        self.state = match (self.state, byte) {
            (Escape, b'[') => {
                self.params = Params::default();
                CsiEntry
            }
            (Escape | EscapeIntermediate, 0x20..=0x2F) => self.collect(byte, EscapeIntermediate),
            (Escape | EscapeIntermediate, _) => {
                self.state = self.collect(byte, Ground);
                return Some(Sequence::Esc { id: self.id });
            }

            (CsiEntry | CsiParam, b'0'..=b';') => {
                self.params.add(byte);
                CsiParam
            }
            (CsiEntry, b'<'..=b'?') => self.collect(byte, CsiParam),
            (CsiEntry | CsiParam | CsiIntermediate, 0x20..=0x2F) => self.collect(byte, CsiIntermediate),
            (CsiEntry | CsiParam | CsiIntermediate, 0x40..) => {
                self.state = self.collect(byte, Ground);
                return Some(Sequence::Csi { id: self.id, params: std::mem::take(&mut self.params) });
            }
            (CsiIgnore, 0x40..) => Ground,
            (CsiParam | CsiIntermediate | CsiIgnore, _) => CsiIgnore,

            (DcsEntry | DcsParam, b'0'..=b';') => DcsParam,
            (DcsEntry, b'<'..=b'?') => self.collect(byte, DcsParam),
            (DcsEntry | DcsParam | DcsIntermediate, 0x20..=0x2F) => self.collect(byte, DcsIntermediate),
            (DcsEntry | DcsParam | DcsIntermediate, 0x40..) => {
                self.raw.clear();
                self.collect(byte, DcsPayload)
            }
            _ => DcsIgnore,
        };
        None
    }

    fn collect(&mut self, byte: u8, next: State) -> State {
        self.id = self.id << 8 | u32::from(byte);
        next
    }

    fn put(&mut self, byte: u8) {
        self.too_long |= self.raw.len() == MAX_STRING;
        if !self.too_long {
            self.raw.push(byte);
        }
    }

    /// The OSC or DCS that ends now; none when it was cancelled.
    fn end_string(&mut self, complete: bool) -> Option<Sequence> {
        if !matches!(self.state, Osc | DcsPayload) {
            return None;
        }
        let payload = std::mem::take(&mut self.raw);
        if !complete || self.too_long {
            return None;
        }
        if self.state == DcsPayload {
            return Some(Sequence::Dcs { id: self.id, data: payload });
        }
        let (ident, data) = osc_parts(&payload)?;
        Some(Sequence::Osc { ident, data: data.to_vec() })
    }

    /// Output that brings a new terminal into the middle of the sequence that the output ended in.
    pub fn unfinished(&self) -> Vec<u8> {
        let mut out = match self.state {
            Ground => Vec::new(),
            // An OSC that is no known one, whatever follows.
            Osc if self.too_long => b"\x1b]?".to_vec(),
            Osc => [b"\x1b]", &self.raw[..]].concat(),
            // The window acts on none of these: it only has to wait for the end, in a DCS that is
            // no known one or in an APC. A character that is not ASCII ends only the latter.
            DcsEntry | DcsParam | DcsIntermediate | DcsIgnore | DcsPayload => b"\x1bPz".to_vec(),
            Ignored => b"\x1b_".to_vec(),
            CsiIgnore => b"\x1b[0?".to_vec(),
            _ => self.raw.clone(),
        };
        if self.held {
            out.push(0xC2);
        }
        out
    }
}

/// The number and the data of an OSC's payload (`0;title`).
fn osc_parts(payload: &[u8]) -> Option<(u32, &[u8])> {
    let end = payload.iter().position(|byte| *byte == b';').unwrap_or(payload.len());
    let ident = std::str::from_utf8(&payload[..end]).ok().filter(|text| text.bytes().all(|b| b.is_ascii_digit()))?.parse().ok()?;
    Some((ident, payload.get(end + 1..).unwrap_or_default()))
}
