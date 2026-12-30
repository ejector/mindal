//! What the shell and the program said about themselves in OSC sequences. The host passes it on
//! as it is; Mindal knows what it means.
use crate::parser::Sequence;
use std::collections::VecDeque;

/// OSC 0 and 2 (title), 7 (folder), 133 (prompt and command marks) and 633 (the command line).
const REPORTED: [u32; 5] = [0, 2, 7, 133, 633];

/// Most marks kept since the last prompt, and most bytes in them: the oldest go first.
const MAX_MARKS: usize = 64;
const MAX_MARK_BYTES: usize = 1 << 20;

/// One reported OSC: `0;title` is `ident` 0 and `data` "title".
#[derive(Debug, Clone, PartialEq)]
pub struct Osc {
    pub ident: u32,
    pub data: String,
}

impl Osc {
    pub fn from(sequence: &Sequence) -> Option<Self> {
        match sequence {
            Sequence::Osc { ident, data } if REPORTED.contains(ident) => {
                Some(Self { ident: *ident, data: String::from_utf8_lossy(data).into_owned() })
            }
            _ => None,
        }
    }

    /// Whether it is the prompt mark `kind` (OSC 133).
    fn is_mark(&self, kind: &str) -> bool {
        self.ident == 133 && self.data.split(';').next() == Some(kind)
    }
}

/// What a Mindal that connects later needs to know of the earlier ones.
#[derive(Debug, Default, Clone, PartialEq)]
pub struct Facts {
    /// The last OSC 0 or 2.
    pub title: Option<Osc>,
    /// The last OSC 7.
    pub folder: Option<Osc>,
    /// The OSC 133 and 633 since the last prompt began, in order. Before them the ends (D) that
    /// came since the last command line began (C): the shell's own holds its exit code, and a second
    /// prompt, or an end that somebody else's shell integration adds, must not hide it.
    pub marks: VecDeque<Osc>,
}

impl Facts {
    pub fn add(&mut self, osc: Osc) {
        match osc.ident {
            0 | 2 => self.title = Some(osc),
            7 => self.folder = Some(osc),
            _ => {
                if osc.is_mark("A") {
                    let ended = self.marks.iter().rposition(|mark| mark.is_mark("C")).map_or(0, |at| at + 1);
                    self.marks.drain(..ended);
                    self.marks.retain(|mark| mark.is_mark("D"));
                }
                self.marks.push_back(osc);
                while self.marks.len() > MAX_MARKS || self.marks.iter().map(|mark| mark.data.len()).sum::<usize>() > MAX_MARK_BYTES {
                    self.marks.pop_front();
                }
            }
        }
    }
}
