//! The frames between `mindal-host` and Mindal, and the request that starts a host; see
//! `PROTOCOL.md`.
use crate::colors::{Rgb, Theme};
use crate::osc::{Facts, Osc};
use crate::window::InputModes;
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use std::collections::BTreeMap;
use std::io::{self, Read};

pub const PROTOCOL: u32 = 1;

/// Frames to the host.
pub mod to_host {
    pub const HELLO: u8 = 1;
    pub const INPUT: u8 = 2;
    pub const RESIZE: u8 = 3;
    pub const THEME: u8 = 4;
    pub const NOTE: u8 = 5;
    pub const WATCH: u8 = 6;
    pub const SCREEN: u8 = 7;
    pub const HISTORY: u8 = 8;
    pub const TEXT: u8 = 9;
    pub const PRINT: u8 = 10;
    pub const SYNC: u8 = 11;
    pub const HANGUP: u8 = 12;
    pub const END: u8 = 13;
}

/// Frames to Mindal.
pub mod from_host {
    pub const HELLO: u8 = 64;
    pub const OUTPUT: u8 = 65;
    pub const OSC: u8 = 66;
    pub const MODES: u8 = 67;
    pub const DIRTY: u8 = 68;
    pub const SCREEN: u8 = 69;
    pub const HISTORY: u8 = 70;
    pub const TEXT: u8 = 71;
    pub const SYNC: u8 = 72;
    pub const RESYNC: u8 = 73;
    pub const EXIT: u8 = 74;
    pub const FAILED: u8 = 75;
    pub const ERROR: u8 = 76;
}

/// The longest payload that the host takes; Mindal sends longer input in parts.
pub const MAX_PAYLOAD: u32 = 64 << 20;
/// The same for the first frame, before the token was checked.
pub const MAX_HELLO: u32 = 4 << 10;

/// The type and the length before a payload.
pub const HEADER: usize = 5;

pub fn frame(kind: u8, payload: &[u8]) -> Vec<u8> {
    let mut frame = Vec::with_capacity(HEADER + payload.len());
    frame.push(kind);
    frame.extend((payload.len() as u32).to_le_bytes());
    frame.extend(payload);
    frame
}

/// Reads the next frame. The payload of an unknown type is thrown away, whatever its length.
pub fn read_frame(from: &mut impl Read, max: u32) -> io::Result<(u8, Vec<u8>)> {
    let mut header = [0; HEADER];
    from.read_exact(&mut header)?;
    let [kind, length @ ..] = header;
    let length = u32::from_le_bytes(length);
    let mut payload = Vec::new();
    // Read as it comes: the length alone must not take memory.
    let mut from = from.take(length.into());
    let read = if !(to_host::HELLO..=to_host::END).contains(&kind) {
        io::copy(&mut from, &mut io::sink())?
    } else if length <= max {
        from.read_to_end(&mut payload)? as u64
    } else {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "the frame is too long"));
    };
    if read == u64::from(length) { Ok((kind, payload)) } else { Err(io::ErrorKind::UnexpectedEof.into()) }
}

/// What starts a host, on its stdin.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    /// The program to run; none for a session that only shows its text.
    pub program: Option<String>,
    #[serde(default)]
    pub args: Args,
    #[serde(default)]
    pub cwd: String,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    pub cols: u32,
    pub rows: u32,
    /// Shown before the program starts.
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub theme: ThemeColors,
    pub note: Option<Box<RawValue>>,
    pub run_id: Option<String>,
    pub nonce: Option<String>,
    /// The token of the host file; without it the host makes one.
    pub token: Option<String>,
}

#[derive(Deserialize, Debug, Clone)]
#[serde(untagged)]
pub enum Args {
    List(Vec<String>),
    /// The rest of the command line as it is (Windows only).
    Line(String),
}

impl Default for Args {
    fn default() -> Self {
        Self::List(Vec::new())
    }
}

/// Colours as `#rrggbb`. One that is missing or wrong is that of the default theme.
#[derive(Deserialize, Default)]
#[serde(default)]
pub struct ThemeColors {
    foreground: String,
    background: String,
    cursor: String,
    ansi: Vec<String>,
}

impl From<ThemeColors> for Theme {
    fn from(colors: ThemeColors) -> Self {
        let set = |color: &mut Rgb, text: &String| {
            let digits = text.strip_prefix('#').filter(|digits| digits.len() == 6 && digits.bytes().all(|b| b.is_ascii_hexdigit()));
            if let Some(value) = digits.and_then(|digits| u32::from_str_radix(digits, 16).ok()) {
                let [_, rgb @ ..] = value.to_be_bytes();
                *color = rgb;
            }
        };
        let mut theme = Self::default();
        set(&mut theme.foreground, &colors.foreground);
        set(&mut theme.background, &colors.background);
        set(&mut theme.cursor, &colors.cursor);
        theme.ansi.iter_mut().zip(&colors.ansi).for_each(|(color, text)| set(color, text));
        theme
    }
}

#[derive(Deserialize)]
pub struct ClientHello {
    pub token: String,
}

#[derive(Deserialize)]
pub struct Resize {
    pub cols: u32,
    pub rows: u32,
}

#[derive(Deserialize)]
pub struct Hangup {
    /// End the program with SIGKILL too (macOS, Linux).
    #[serde(default)]
    pub kill: bool,
}

#[derive(Deserialize)]
pub struct Watch {
    pub on: bool,
}

#[derive(Deserialize)]
pub struct Ask {
    pub id: u32,
    /// Of TEXT: only the last lines.
    pub lines: Option<usize>,
}

#[derive(Deserialize)]
pub struct Print {
    pub text: String,
}

/// How a program ended: 0 and the signal when one killed it.
#[derive(Serialize, Debug, Clone, Copy, PartialEq)]
pub struct Exit {
    pub code: i32,
    pub signal: Option<i32>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Hello<'a> {
    pub protocol: u32,
    pub version: &'a str,
    pub pid: u32,
    pub program_pid: Option<u32>,
    pub cols: u16,
    pub rows: u16,
    pub exit: Option<Exit>,
    pub failed: Option<&'a str>,
    #[serde(flatten)]
    pub now: Now<'a>,
    pub note: Option<&'a RawValue>,
    pub run_id: Option<&'a str>,
    pub nonce: Option<&'a str>,
    pub watching: bool,
}

/// How things are: what the OSC and MODES frames until now come to. In HELLO and RESYNC.
#[derive(Serialize)]
pub struct Now<'a> {
    pub title: Option<OscFrame<'a>>,
    pub folder: Option<&'a str>,
    pub marks: Vec<OscFrame<'a>>,
    pub modes: Modes,
}

impl<'a> Now<'a> {
    pub fn new(facts: &'a Facts, modes: InputModes) -> Self {
        Self {
            title: facts.title.as_ref().map(OscFrame::from),
            folder: facts.folder.as_ref().map(|osc| &osc.data[..]),
            marks: facts.marks.iter().map(OscFrame::from).collect(),
            modes: modes.into(),
        }
    }
}

#[derive(Serialize)]
pub struct OscFrame<'a> {
    pub osc: u32,
    pub data: &'a str,
}

impl<'a> From<&'a Osc> for OscFrame<'a> {
    fn from(osc: &'a Osc) -> Self {
        Self { osc: osc.ident, data: &osc.data }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Modes {
    pub bracketed_paste: bool,
    pub application_cursor: bool,
}

impl From<InputModes> for Modes {
    fn from(modes: InputModes) -> Self {
        Self { bracketed_paste: modes.bracketed_paste, application_cursor: modes.application_cursor }
    }
}

#[derive(Serialize)]
pub struct Failed<'a> {
    pub reason: &'a str,
}

#[derive(Serialize)]
pub struct AnswerError<'a> {
    pub id: u32,
    pub reason: &'a str,
}

/// `<data folder>/hosts/<session id>.json`.
#[derive(Serialize)]
pub struct HostFile<'a> {
    pub protocol: u32,
    pub version: &'a str,
    pub pid: u32,
    pub socket: &'a str,
    pub token: &'a str,
}
