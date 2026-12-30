//! What waits to be sent to Mindal.
use crate::protocol::{frame, from_host, HEADER};
use serde::Serialize;
use std::collections::VecDeque;
use std::time::{Duration, Instant};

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

/// Output that keeps coming is collected for this long after the last that was sent: every frame
/// costs the client the same, however small it is.
pub const PAUSE: Duration = Duration::from_millis(16);

/// For this long after an input nothing is collected: the output may be the answer to a key.
const TYPING: Duration = Duration::from_millis(100);

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Output,
    Event,
    Answer,
}

/// The frames that a client did not get yet, in order. An answer is in two pieces.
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
    /// Nothing is sent any more.
    stopped: bool,
    /// When output was last sent, and when the last input came.
    output_at: Option<Instant>,
    input_at: Option<Instant>,
    /// Something came that changes how long the next piece waits.
    news: bool,
}

impl Outgoing {
    pub fn output(&mut self, output: &[u8]) {
        if output.is_empty() || !self.watching || self.lagging || self.stopped {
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
            _ => self.push(Kind::Output, frame(from_host::OUTPUT, output)),
        }
    }

    pub fn event(&mut self, kind: u8, content: &impl Serialize) {
        if self.stopped {
            return;
        }
        let frame = frame(kind, &serde_json::to_vec(content).unwrap_or_default());
        self.events += frame.len() + FRAME_COST;
        self.push(Kind::Event, frame);
    }

    /// `about` comes before the content, which may be large: it is not copied.
    pub fn answer(&mut self, kind: u8, about: &[u8], content: Vec<u8>) {
        if self.stopped {
            return;
        }
        if kind == from_host::SCREEN {
            self.lagging = false;
        }
        let mut head = frame(kind, about);
        let length = (about.len() + content.len()) as u32;
        head[1..HEADER].copy_from_slice(&length.to_le_bytes());
        self.push(Kind::Answer, head);
        self.push(Kind::Answer, content);
    }

    fn push(&mut self, kind: Kind, frame: Vec<u8>) {
        self.frames.push_back((kind, frame));
        self.news = true;
    }

    /// The client sent something for the program.
    pub fn input(&mut self, now: Instant) {
        self.input_at = Some(now);
        self.news = !self.frames.is_empty();
    }

    /// Whether, since the last call, something came for which the sending thread has to be woken.
    /// Output that joined a waiting piece is no reason: that piece goes out in its time.
    pub fn take_news(&mut self) -> bool {
        std::mem::take(&mut self.news)
    }

    /// How long the next piece still waits, when `pause` is the time between two. Only output waits,
    /// and only while more can join it: a frame behind it would have to wait as well.
    pub fn wait(&self, pause: Duration, now: Instant) -> Duration {
        let since = |at: Option<Instant>| at.map_or(Duration::MAX, |at| now.saturating_duration_since(at));
        let grows = self.frames.len() == 1 && self.frames[0].0 == Kind::Output;
        if grows && since(self.input_at) >= TYPING { pause.saturating_sub(since(self.output_at)) } else { Duration::ZERO }
    }

    /// Drops everything that waits, and what comes from now on.
    pub fn stop(&mut self) {
        *self = Self { stopped: true, ..Self::default() };
    }

    /// The next piece, which is sent now.
    pub fn next(&mut self, now: Instant) -> Option<Vec<u8>> {
        let (kind, frame) = self.frames.pop_front()?;
        match kind {
            Kind::Output => {
                self.output -= frame.len() - HEADER;
                self.output_at = Some(now);
            }
            Kind::Event => self.events -= frame.len() + FRAME_COST,
            Kind::Answer => {}
        }
        Some(frame)
    }

    pub fn is_stuck(&self) -> bool {
        self.events > MAX_EVENTS
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kinds(outgoing: &mut Outgoing) -> Vec<(u8, usize)> {
        let all: Vec<u8> = std::iter::from_fn(|| outgoing.next(Instant::now())).flatten().collect();
        let (mut rest, mut kinds) = (&all[..], Vec::new());
        while let [kind, a, b, c, d, after @ ..] = rest {
            let length = u32::from_le_bytes([*a, *b, *c, *d]) as usize;
            kinds.push((*kind, length));
            rest = &after[length..];
        }
        assert_eq!(rest, b"");
        kinds
    }

    #[test]
    fn only_output_over_the_limit_is_dropped() {
        let mut outgoing = Outgoing { watching: true, ..Outgoing::default() };
        outgoing.answer(from_host::HISTORY, b"id", vec![0; 3 * MAX_OUTPUT]);
        for _ in 0..MAX_OUTPUT / MAX_PIECE {
            outgoing.output(&[b'x'; MAX_PIECE]);
        }
        outgoing.event(from_host::DIRTY, &serde_json::json!({}));
        outgoing.output(b"over");
        outgoing.output(b"dropped");
        let expected = [(from_host::HISTORY, 2 + 3 * MAX_OUTPUT), (from_host::DIRTY, 2), (from_host::RESYNC, 2)];
        assert_eq!(kinds(&mut outgoing), expected);

        // It goes on after the next screen.
        outgoing.output(b"dropped");
        outgoing.answer(from_host::SCREEN, b"id", b"screen".to_vec());
        outgoing.output(b"on");
        assert_eq!(kinds(&mut outgoing), [(from_host::SCREEN, 8), (from_host::OUTPUT, 2)]);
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
        assert_eq!(outgoing.next(Instant::now()).unwrap(), b"\x41\x06\0\0\0onetwo");
        let expected = [(from_host::OUTPUT, MAX_PIECE), (from_host::OUTPUT, 5), (from_host::DIRTY, 2), (from_host::OUTPUT, 4)];
        assert_eq!(kinds(&mut outgoing), expected);
    }

    #[test]
    fn output_that_keeps_coming_waits_for_more() {
        let mut outgoing = Outgoing { watching: true, ..Outgoing::default() };
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        let wait = |outgoing: &Outgoing, ms| outgoing.wait(Duration::from_millis(100), at(ms)).as_millis();

        outgoing.output(b"first");
        assert!(outgoing.take_news() && wait(&outgoing, 0) == 0);
        outgoing.next(at(0));
        assert_eq!(wait(&outgoing, 1), 0);
        outgoing.output(b"one");
        assert!(outgoing.take_news() && wait(&outgoing, 10) == 90);
        // What joins it changes nothing, so nobody has to look.
        outgoing.output(b"two");
        assert!(!outgoing.take_news() && wait(&outgoing, 99) == 1 && wait(&outgoing, 100) == 0);
        assert_eq!(outgoing.next(at(100)).unwrap(), b"\x41\x06\0\0\0onetwo");

        // Nothing came for a while: the next is a first one again.
        outgoing.output(b"later");
        assert_eq!(wait(&outgoing, 200), 0);
    }

    #[test]
    fn nothing_waits_behind_output() {
        let now = Instant::now();
        let paused = || {
            let mut outgoing = Outgoing { watching: true, output_at: Some(now), ..Outgoing::default() };
            outgoing.output(b"output");
            assert!(outgoing.take_news() && outgoing.wait(PAUSE, now) == PAUSE);
            outgoing
        };
        let mut answered = paused();
        answered.answer(from_host::SYNC, b"id", Vec::new());
        let mut told = paused();
        told.event(from_host::MODES, &serde_json::json!({}));
        let mut full = paused();
        full.output(&[b'x'; MAX_PIECE]);
        let mut lagging = paused();
        lagging.output(&[b'x'; MAX_OUTPUT]);
        for mut outgoing in [answered, told, full, lagging] {
            assert!(outgoing.take_news() && outgoing.wait(PAUSE, now).is_zero());
        }

        // The output after an answer waits again.
        let mut outgoing = paused();
        outgoing.answer(from_host::SYNC, b"id", b"content".to_vec());
        outgoing.output(b"more");
        while outgoing.frames.len() > 1 {
            assert!(outgoing.wait(PAUSE, now).is_zero());
            outgoing.next(now);
        }
        assert_eq!(outgoing.wait(PAUSE, now), PAUSE);
    }

    #[test]
    fn output_does_not_wait_while_somebody_types() {
        let now = Instant::now();
        let mut outgoing = Outgoing { watching: true, output_at: Some(now), ..Outgoing::default() };
        outgoing.input(now);
        assert!(!outgoing.take_news());
        outgoing.output(b"echo");
        assert!(outgoing.take_news() && outgoing.wait(PAUSE, now).is_zero());
        assert_eq!(outgoing.wait(TYPING * 2, now + TYPING), TYPING);
        // An input also lets go what waits.
        outgoing.input(now + TYPING);
        assert!(outgoing.take_news() && outgoing.wait(TYPING * 2, now + TYPING).is_zero());
    }

    #[test]
    fn nothing_waits_for_a_client_that_does_not_watch() {
        let mut outgoing = Outgoing::default();
        outgoing.output(b"one");
        assert!(outgoing.next(Instant::now()).is_none());
    }

    #[test]
    fn a_client_that_stopped_reading_is_stuck() {
        let mut outgoing = Outgoing::default();
        outgoing.answer(from_host::HISTORY, b"id", vec![0; 2 * MAX_EVENTS]);
        assert!(!outgoing.is_stuck());
        for _ in 0..=MAX_EVENTS / FRAME_COST {
            outgoing.event(from_host::DIRTY, &serde_json::json!({}));
        }
        assert!(outgoing.is_stuck());

        // It is let go: nothing waits for it any more, and nothing new comes.
        outgoing.stop();
        outgoing.watching = true;
        outgoing.output(b"output");
        outgoing.event(from_host::DIRTY, &serde_json::json!({}));
        outgoing.answer(from_host::SCREEN, b"id", b"screen".to_vec());
        assert!(outgoing.frames.is_empty() && !outgoing.is_stuck());
    }
}
