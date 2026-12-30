//! A session's colours as its program sees them: the theme's, changed by the program's own
//! OSC 4/10/11/12 and brought back by OSC 104/110/111/112. Colours a program did not set follow
//! the theme. The same as `TerminalColors` in Mindal's `terminal-queries.ts`.
use std::collections::BTreeMap;

pub type Rgb = [u8; 3];

/// The colours of the active terminal theme.
#[derive(Debug, Clone, PartialEq)]
pub struct Theme {
    pub foreground: Rgb,
    pub background: Rgb,
    pub cursor: Rgb,
    /// The 16 ANSI colours.
    pub ansi: [Rgb; 16],
}

const fn rgb(hex: u32) -> Rgb {
    [(hex >> 16) as u8, (hex >> 8) as u8, hex as u8]
}

/// Mindal's `dark` theme with xterm.js's ANSI colours.
impl Default for Theme {
    fn default() -> Self {
        Self {
            foreground: rgb(0xcccccc),
            background: rgb(0x1e1e1e),
            cursor: rgb(0xcccccc),
            ansi: [
                0x2e3436, 0xcc0000, 0x4e9a06, 0xc4a000, 0x3465a4, 0x75507b, 0x06989a, 0xd3d7cf, 0x555753, 0xef2929,
                0x8ae234, 0xfce94f, 0x729fcf, 0xad7fa8, 0x34e2e2, 0xeeeeec,
            ]
            .map(rgb),
        }
    }
}

impl Theme {
    fn indexed(&self, index: u8) -> Rgb {
        const STEPS: [u8; 6] = [0x00, 0x5f, 0x87, 0xaf, 0xd7, 0xff];
        match index {
            0..=15 => self.ansi[usize::from(index)],
            16..=231 => [36, 6, 1].map(|unit| STEPS[usize::from((index - 16) / unit % 6)]),
            232.. => [8 + (index - 232) * 10; 3],
        }
    }

    /// The colours of OSC 10, 11 and 12, in that order.
    fn special(&self) -> [Rgb; 3] {
        [self.foreground, self.background, self.cursor]
    }
}

#[derive(Debug, Default)]
pub struct Colors {
    pub theme: Theme,
    indexed: BTreeMap<u8, Rgb>,
    special: [Option<Rgb>; 3],
}

impl Colors {
    /// Applies an OSC, if it is one of the colours; returns the replies to its queries.
    pub fn osc(&mut self, ident: u32, data: &str) -> String {
        let mut replies = String::new();
        match ident {
            4 => {
                let mut slots = data.split(';');
                while let (Some(index), Some(spec)) = (slots.next(), slots.next()) {
                    let Some(index) = color_index(index) else { continue };
                    if spec == "?" {
                        let color = self.indexed.get(&index).copied().unwrap_or_else(|| self.theme.indexed(index));
                        replies += &format!("\x1b]4;{index};{}\x1b\\", spec_of(color));
                    } else if let Some(color) = parse(spec) {
                        self.indexed.insert(index, color);
                    }
                }
            }
            10..=12 => {
                for (which, spec) in (ident as usize - 10..3).zip(data.split(';')) {
                    if spec == "?" {
                        let color = self.special[which].unwrap_or(self.theme.special()[which]);
                        replies += &format!("\x1b]{};{}\x1b\\", 10 + which, spec_of(color));
                    } else if let Some(color) = parse(spec) {
                        self.special[which] = Some(color);
                    }
                }
            }
            104 if data.is_empty() => self.indexed.clear(),
            104 => data.split(';').filter_map(color_index).for_each(|index| {
                self.indexed.remove(&index);
            }),
            110..=112 => self.special[ident as usize - 110] = None,
            _ => {}
        }
        replies
    }

    /// Output that gives a terminal with the same theme the colours the program set. It first
    /// brings back the theme's, as the terminal may hold older ones.
    pub fn restore(&self) -> String {
        let mut out = String::from("\x1b]104\x1b\\\x1b]110\x1b\\\x1b]111\x1b\\\x1b]112\x1b\\");
        let changed: String = self
            .indexed
            .iter()
            .filter(|(index, color)| self.theme.indexed(**index) != **color)
            .map(|(index, color)| format!(";{index};{}", spec_of(*color)))
            .collect();
        if !changed.is_empty() {
            out += &format!("\x1b]4{changed}\x1b\\");
        }
        for (which, theirs) in self.theme.special().into_iter().enumerate() {
            if let Some(color) = self.special[which].filter(|color| *color != theirs) {
                out += &format!("\x1b]{};{}\x1b\\", 10 + which, spec_of(color));
            }
        }
        out
    }
}

fn color_index(text: &str) -> Option<u8> {
    // `parse` alone would take a sign.
    text.bytes().all(|b| b.is_ascii_digit()).then(|| text.parse().ok()).flatten()
}

fn spec_of([r, g, b]: Rgb) -> String {
    format!("rgb:{r:02x}{r:02x}/{g:02x}{g:02x}/{b:02x}{b:02x}")
}

/// An X11 colour as xterm.js reads it: `rgb:h/h/h` with 1 to 4 digits each, or `#` with 3, 6, 9 or 12.
fn parse(spec: &str) -> Option<Rgb> {
    let spec = spec.to_ascii_lowercase();
    let hex = |digits: &str| -> Option<u32> {
        digits.bytes().all(|b| b.is_ascii_hexdigit()).then(|| u32::from_str_radix(digits, 16).ok()).flatten()
    };
    let color: Vec<u8> = if let Some(parts) = spec.strip_prefix("rgb:") {
        let parts: Vec<&str> = parts.split('/').collect();
        let digits = parts[0].len();
        if parts.len() != 3 || !(1..=4).contains(&digits) || parts.iter().any(|part| part.len() != digits) {
            return None;
        }
        let max = (1u32 << (4 * digits)) - 1;
        // Rounded to the nearest.
        parts.into_iter().map(|part| Some(((hex(part)? * 255 * 2 + max) / (max * 2)) as u8)).collect::<Option<_>>()?
    } else {
        let digits = spec.strip_prefix('#')?;
        if !matches!(digits.len(), 3 | 6 | 9 | 12) || !digits.is_ascii() {
            return None;
        }
        let width = digits.len() / 3;
        (0..3)
            .map(|i| {
                let part = hex(&digits[width * i..width * (i + 1)])?;
                Some(match width {
                    1 => part << 4,
                    2 => part,
                    3 => part >> 4,
                    _ => part >> 8,
                } as u8)
            })
            .collect::<Option<_>>()?
    };
    color.try_into().ok()
}
