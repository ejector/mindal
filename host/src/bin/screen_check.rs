//! Drives a `Screen` for the tests that use `tests/screen-check.ts`, and measures characters for
//! `scripts/make-char-width.mjs`.
//!
//! `screen-check <cols> <rows> <history>` reads frames from stdin: a type byte, a little-endian
//! u32 length, the payload. `W` is output of the program, `Z` a resize (two u16), `C` the theme's
//! colours (foreground, background, cursor and 16 ANSI colours, 3 bytes each). `S` asks for what
//! the window shows, `H` for the history, `T` for the text, `R` for the replies so far; they
//! answer on stdout with a u32 length and the bytes. `U` holds sequences of characters (u32 each,
//! a sequence ends with 0xFFFFFFFF); its answer has two bytes for each: how many of its characters
//! share the first one's cell, and the columns that they take.
use mindal_host::screen::{measure, Event, Screen, Theme};
use std::io::{self, Read, Write};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<usize> = std::env::args().skip(1).map(|a| a.parse()).collect::<Result<_, _>>()?;
    let [cols, rows, history] = args[..] else { return Err("usage: screen-check <cols> <rows> <history>".into()) };
    let mut screen = Screen::new(cols as u16, rows as u16, history)?;
    let (mut input, mut output) = (io::stdin().lock(), io::stdout().lock());
    let (mut replies, mut head) = (Vec::new(), [0u8; 5]);
    loop {
        match input.read_exact(&mut head) {
            Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(()),
            other => other?,
        }
        let mut data = vec![0; u32::from_le_bytes([head[1], head[2], head[3], head[4]]) as usize];
        input.read_exact(&mut data)?;
        let answer = match head[0] {
            b'W' => {
                for (_, event) in screen.write(&data) {
                    if let Event::Reply(reply) = event {
                        replies.extend(reply.into_bytes());
                    }
                }
                continue;
            }
            b'Z' => {
                screen.resize(u16::from_le_bytes([data[0], data[1]]), u16::from_le_bytes([data[2], data[3]]))?;
                continue;
            }
            b'C' => {
                let color = |i: usize| [data[3 * i], data[3 * i + 1], data[3 * i + 2]];
                screen.set_theme(Theme {
                    foreground: color(0),
                    background: color(1),
                    cursor: color(2),
                    ansi: std::array::from_fn(|i| color(3 + i)),
                });
                continue;
            }
            b'S' => screen.window()?,
            b'H' => screen.history()?,
            b'T' => screen.text(None)?.into_bytes(),
            b'R' => std::mem::take(&mut replies),
            b'U' => {
                let characters: Vec<u32> = data.chunks_exact(4).map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect();
                let sequences = characters.split(|c| *c == u32::MAX).filter(|sequence| !sequence.is_empty());
                sequences.map(measure).flat_map(|(count, width)| [count as u8, width]).collect()
            }
            other => return Err(format!("unknown frame {other}").into()),
        };
        output.write_all(&(answer.len() as u32).to_le_bytes())?;
        output.write_all(&answer)?;
        output.flush()?;
    }
}
