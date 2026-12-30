//! What waits to be sent to Mindal.
use crate::protocol::{frame, from_host, HEADER};
use serde::Serialize;
use std::collections::VecDeque;

/// Most output that waits for a client. When more comes, the client is too slow for it: it gets a
/// RESYNC instead and has to ask for the screen.
pub const MAX_OUTPUT: usize = 4 << 20;

/// Most of the frames that are never dropped and that no client asked for. A client that lets so
/// many wait has stopped reading.
const MAX_EVENTS: usize = 16 << 20;
/// What a waiting frame takes besides its bytes.
const FRAME_COST: usize = 64;

/// Output is put together up to this size.
const MAX_PIECE: usize = 64 << 10;

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Output,
    Event,
    Answer,
}

/// The frames that a client did not get yet, in order.
#[derive(Default)]
pub struct Outgoing {
    frames: VecDeque<(Kind, Vec<u8>)>,
    /// The size of the waiting output and of the waiting events.
    output: usize,
    events: usize,
    /// The client wants the output.
    pub watching: bool,
    /// Output was dropped, and the client did not ask for the screen yet.
    lagging: bool,
}

impl Outgoing {
    pub fn output(&mut self, output: &[u8]) {
        if output.is_empty() || !self.watching || self.lagging {
            return;
        }
        if self.output + output.len() > MAX_OUTPUT {
            self.frames.retain(|(kind, _)| *kind != Kind::Output);
            (self.output, self.lagging) = (0, true);
            return self.event(from_host::RESYNC, &serde_json::json!({}));
        }
        self.output += output.len();
        match self.frames.back_mut() {
            Some((Kind::Output, last)) if last.len() + output.len() <= MAX_PIECE => {
                last.extend(output);
                let length = (last.len() - HEADER) as u32;
                last[1..HEADER].copy_from_slice(&length.to_le_bytes());
            }
            _ => self.frames.push_back((Kind::Output, frame(from_host::OUTPUT, output))),
        }
    }

    pub fn event(&mut self, kind: u8, content: &impl Serialize) {
        let frame = frame(kind, &serde_json::to_vec(content).unwrap_or_default());
        self.events += frame.len() + FRAME_COST;
        self.frames.push_back((Kind::Event, frame));
    }

    pub fn answer(&mut self, kind: u8, content: &[&[u8]]) {
        if kind == from_host::SCREEN {
            self.lagging = false;
        }
        self.frames.push_back((Kind::Answer, frame(kind, &content.concat())));
    }

    pub fn next(&mut self) -> Option<Vec<u8>> {
        let (kind, frame) = self.frames.pop_front()?;
        match kind {
            Kind::Output => self.output -= frame.len() - HEADER,
            Kind::Event => self.events -= frame.len() + FRAME_COST,
            Kind::Answer => {}
        }
        Some(frame)
    }

    pub fn is_empty(&self) -> bool {
        self.frames.is_empty()
    }

    pub fn is_stuck(&self) -> bool {
        self.events > MAX_EVENTS
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kinds(outgoing: &mut Outgoing) -> Vec<(u8, usize)> {
        std::iter::from_fn(|| outgoing.next()).map(|frame| (frame[0], frame.len() - HEADER)).collect()
    }

    #[test]
    fn only_output_over_the_limit_is_dropped() {
        let mut outgoing = Outgoing { watching: true, ..Outgoing::default() };
        outgoing.answer(from_host::HISTORY, &[&vec![0; 3 * MAX_OUTPUT]]);
        for _ in 0..MAX_OUTPUT / MAX_PIECE {
            outgoing.output(&[b'x'; MAX_PIECE]);
        }
        outgoing.event(from_host::DIRTY, &serde_json::json!({}));
        outgoing.output(b"over");
        outgoing.output(b"dropped");
        let expected = [(from_host::HISTORY, 3 * MAX_OUTPUT), (from_host::DIRTY, 2), (from_host::RESYNC, 2)];
        assert_eq!(kinds(&mut outgoing), expected);

        // It goes on after the next screen.
        outgoing.output(b"dropped");
        outgoing.answer(from_host::SCREEN, &[b"screen"]);
        outgoing.output(b"on");
        assert_eq!(kinds(&mut outgoing), [(from_host::SCREEN, 6), (from_host::OUTPUT, 2)]);
        assert_eq!((outgoing.output, outgoing.events), (0, 0));
    }

    #[test]
    fn small_pieces_of_output_are_put_together() {
        let mut outgoing = Outgoing { watching: true, ..Outgoing::default() };
        for piece in [&b"one"[..], b"two", &[b'x'; MAX_PIECE], b"three"] {
            outgoing.output(piece);
        }
        outgoing.event(from_host::DIRTY, &serde_json::json!({}));
        outgoing.output(b"four");
        assert_eq!(outgoing.next().unwrap(), b"\x41\x06\0\0\0onetwo");
        let expected = [(from_host::OUTPUT, MAX_PIECE), (from_host::OUTPUT, 5), (from_host::DIRTY, 2), (from_host::OUTPUT, 4)];
        assert_eq!(kinds(&mut outgoing), expected);
    }

    #[test]
    fn nothing_waits_for_a_client_that_does_not_watch() {
        let mut outgoing = Outgoing::default();
        outgoing.output(b"one");
        assert!(outgoing.next().is_none());
    }

    #[test]
    fn a_client_that_stopped_reading_is_stuck() {
        let mut outgoing = Outgoing::default();
        outgoing.answer(from_host::HISTORY, &[&vec![0; 2 * MAX_EVENTS]]);
        assert!(!outgoing.is_stuck());
        for _ in 0..=MAX_EVENTS / FRAME_COST {
            outgoing.event(from_host::DIRTY, &serde_json::json!({}));
        }
        assert!(outgoing.is_stuck());
    }
}
