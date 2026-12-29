//! Drives a `Screen` for `check/compare.mjs`.
//!
//! `screen-check <cols> <rows> <history>` reads frames from stdin: a type byte, a little-endian
//! u32 length, the payload. `W` is output of the program, `Z` a resize (two u16), `S` asks for the
//! screen, `R` for the replies so far; both answer on stdout with a u32 length and the bytes.
use mindal_host::screen::Screen;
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
                replies.extend(screen.write(&data));
                continue;
            }
            b'Z' => {
                screen.resize(u16::from_le_bytes([data[0], data[1]]), u16::from_le_bytes([data[2], data[3]]))?;
                continue;
            }
            b'S' => screen.restore()?,
            b'R' => std::mem::take(&mut replies),
            other => return Err(format!("unknown frame {other}").into()),
        };
        output.write_all(&(answer.len() as u32).to_le_bytes())?;
        output.write_all(&answer)?;
        output.flush()?;
    }
}
