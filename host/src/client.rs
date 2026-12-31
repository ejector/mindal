//! What waits to be sent to Mindal.
use crate::protocol::{frame, from_host, HEADER};
use serde::Serialize;
use std::collections::VecDeque;
use std::io::{self, Write};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

/// Most output that waits for a client. When more comes, the client is too slow for it: it gets a
/// RESYNC instead and has to ask for the screen.
pub const MAX_OUTPUT: usize = 4 << 20;

/// Most of the frames that wait for a client and say how things are now (`Kind::State`). When more
/// come, it gets a RESYNC that says it once instead of them.
const MAX_STATES: usize = 16 << 20;
/// What a waiting frame takes besides its bytes.
const FRAME_COST: usize = 64;

/// Frames are sent together up to this size. One by one the sending thread fell behind a program that
/// prints nothing but titles and marks, although its client took everything at once.
const MAX_BATCH: usize = 256 << 10;
/// What is sent at once: with each of these the client shows that it still reads.
const MAX_WRITE: usize = 64 << 10;

/// Output is put together up to this size.
const MAX_PIECE: usize = 64 << 10;

/// Output that keeps coming is collected for this long after the last that was sent: every frame
/// costs the client the same, however small it is.
pub const PAUSE: Duration = Duration::from_millis(16);

/// Nor is it collected for this long after the first one: a program draws in pieces that belong
/// together, and half of them must not be seen alone.
const FIRST: Duration = Duration::from_millis(4);

/// For this long after an input nothing is collected: the output may be the answer to a key.
const TYPING: Duration = Duration::from_millis(100);

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Output,
    /// An OSC, MODES or RESYNC: a later RESYNC says all that is still true of it.
    State,
    /// What happens once.
    Event,
    Answer,
}

/// The frames that a client did not get yet, in order. An answer is in two pieces.
#[derive(Default)]
pub struct Outgoing {
    frames: VecDeque<(Kind, Vec<u8>)>,
    /// The size of the waiting output and of the waiting states.
    output: usize,
    states: usize,
    /// The client wants the output.
    pub watching: bool,
    /// Output was dropped, and the client did not ask for the screen yet.
    lagging: bool,
    /// Nothing is sent any more.
    stopped: bool,
    /// The time between two pieces of output that keeps coming.
    pause: Duration,
    /// When output was last sent, when the first after a quiet moment came, and when the last input did.
    output_at: Option<Instant>,
    first_at: Option<Instant>,
    input_at: Option<Instant>,
    /// Something came that changes how long the next piece waits.
    news: bool,
}

fn is_over(since: Option<Instant>, time: Duration, now: Instant) -> bool {
    since.is_none_or(|since| now.saturating_duration_since(since) >= time)
}

impl Outgoing {
    pub fn new(pause: Duration) -> Self {
        Self { pause, ..Self::default() }
    }

    /// `now` is when the output came.
    pub fn output(&mut self, output: &[u8], now: Instant) {
        if output.is_empty() || !self.watching || self.lagging || self.stopped {
            return;
        }
        if self.output + output.len() > MAX_OUTPUT {
            self.drop_output();
            return self.event(from_host::RESYNC, &serde_json::json!({}));
        }
        if self.output == 0 && is_over(self.output_at, self.pause, now) {
            self.first_at = Some(now);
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
        if matches!(kind, from_host::OSC | from_host::MODES | from_host::RESYNC) {
            self.states += frame.len() + FRAME_COST;
            self.push(Kind::State, frame);
        } else {
            self.push(Kind::Event, frame);
        }
    }

    fn drop_output(&mut self) {
        self.frames.retain(|(kind, _)| *kind != Kind::Output);
        (self.output, self.lagging) = (0, true);
    }

    /// Whether so many states wait that `resync` has to take their place.
    pub fn is_full(&self) -> bool {
        self.states > MAX_STATES
    }

    /// Drops the output and the states that wait: `now` says how things are after all of them.
    pub fn resync(&mut self, now: &impl Serialize) {
        self.drop_output();
        self.frames.retain(|(kind, _)| *kind != Kind::State);
        self.states = 0;
        self.event(from_host::RESYNC, now);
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

    /// The client sent something that the program may answer.
    pub fn input(&mut self, now: Instant) {
        self.input_at = Some(now);
        self.news = !self.frames.is_empty();
    }

    /// Whether, since the last call, something came for which the sending thread has to be woken.
    /// Output that joined a waiting piece is no reason: that piece goes out in its time.
    pub fn take_news(&mut self) -> bool {
        std::mem::take(&mut self.news)
    }

    /// How long the next piece still waits. Only output waits, and only while more can join it: a
    /// frame behind it would have to wait as well.
    pub fn wait(&self, now: Instant) -> Duration {
        let grows = self.frames.len() == 1 && self.frames[0].0 == Kind::Output;
        let Some(output_at) = self.output_at.filter(|_| grows) else { return Duration::ZERO };
        if is_over(self.first_at, FIRST, now) && is_over(self.input_at, TYPING, now) {
            self.pause.saturating_sub(now.saturating_duration_since(output_at))
        } else {
            Duration::ZERO
        }
    }

    /// Drops everything that waits, and what comes from now on.
    pub fn stop(&mut self) {
        *self = Self { stopped: true, ..Self::default() };
    }

    /// The next frames, which are sent now.
    pub fn next(&mut self, now: Instant) -> Option<Vec<u8>> {
        let mut batch = self.pop(now)?;
        // Output at the end may have to wait for more.
        while self.frames.front().is_some_and(|(_, frame)| batch.len() + frame.len() <= MAX_BATCH) && self.wait(now).is_zero() {
            batch.extend(self.pop(now)?);
        }
        Some(batch)
    }

    fn pop(&mut self, now: Instant) -> Option<Vec<u8>> {
        let (kind, frame) = self.frames.pop_front()?;
        match kind {
            Kind::Output => {
                self.output -= frame.len() - HEADER;
                self.output_at = Some(now);
            }
            Kind::State => self.states -= frame.len() + FRAME_COST,
            Kind::Event | Kind::Answer => {}
        }
        Some(frame)
    }
}

/// Tells whether a client still takes what is sent to it.
#[derive(Clone, Default)]
pub struct Progress(Arc<Mutex<Option<Instant>>>);

impl Progress {
    /// Sends the frames to the client, however long it takes.
    pub fn send(&self, mut to: impl Write, frames: &[u8]) -> io::Result<()> {
        let sent = frames.chunks(MAX_WRITE).try_for_each(|piece| {
            self.waits_since(Some(Instant::now()));
            to.write_all(piece)
        });
        self.waits_since(None);
        sent
    }

    fn waits_since(&self, since: Option<Instant>) {
        *self.0.lock().unwrap_or_else(PoisonError::into_inner) = since;
    }

    /// Whether something is being sent and the client has taken nothing of it for this long.
    pub fn is_stuck(&self, time: Duration) -> bool {
        self.0.lock().unwrap_or_else(PoisonError::into_inner).is_some_and(|since| since.elapsed() >= time)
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
            outgoing.output(&[b'x'; MAX_PIECE], Instant::now());
        }
        outgoing.event(from_host::DIRTY, &serde_json::json!({}));
        outgoing.output(b"over", Instant::now());
        outgoing.output(b"dropped", Instant::now());
        let expected = [(from_host::HISTORY, 2 + 3 * MAX_OUTPUT), (from_host::DIRTY, 2), (from_host::RESYNC, 2)];
        assert_eq!(kinds(&mut outgoing), expected);

        // It goes on after the next screen.
        outgoing.output(b"dropped", Instant::now());
        outgoing.answer(from_host::SCREEN, b"id", b"screen".to_vec());
        outgoing.output(b"on", Instant::now());
        assert_eq!(kinds(&mut outgoing), [(from_host::SCREEN, 8), (from_host::OUTPUT, 2)]);
        assert_eq!((outgoing.output, outgoing.states), (0, 0));
    }

    #[test]
    fn small_pieces_of_output_are_put_together() {
        let mut outgoing = Outgoing { watching: true, ..Outgoing::default() };
        for piece in [&b"one"[..], b"two", &[b'x'; MAX_PIECE], b"three"] {
            outgoing.output(piece, Instant::now());
        }
        outgoing.event(from_host::DIRTY, &serde_json::json!({}));
        outgoing.output(b"four", Instant::now());
        assert_eq!(outgoing.frames[0].1, b"\x41\x06\0\0\0onetwo");
        let expected = [(from_host::OUTPUT, 6), (from_host::OUTPUT, MAX_PIECE), (from_host::OUTPUT, 5), (from_host::DIRTY, 2), (from_host::OUTPUT, 4)];
        assert_eq!(kinds(&mut outgoing), expected);
    }

    /// Output waits in it that goes out in `PAUSE`.
    fn paused(now: Instant) -> Outgoing {
        let mut outgoing = Outgoing { watching: true, output_at: Some(now), ..Outgoing::new(PAUSE) };
        outgoing.output(b"output", now);
        assert!(outgoing.take_news() && outgoing.wait(now) == PAUSE);
        outgoing
    }

    #[test]
    fn output_that_keeps_coming_waits_for_more() {
        let mut outgoing = Outgoing { watching: true, ..Outgoing::new(Duration::from_millis(100)) };
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        let wait = |outgoing: &Outgoing, ms| outgoing.wait(at(ms)).as_millis();

        // The first pieces are not torn apart.
        for ms in [0, 1, 3] {
            outgoing.output(b"first", at(ms));
            assert!(outgoing.take_news() && wait(&outgoing, ms) == 0);
            outgoing.next(at(ms));
        }
        // What goes on after them is collected, however long it lasts.
        for ms in [103, 203, 303] {
            outgoing.output(b"one", at(ms - 90));
            assert!(outgoing.take_news() && wait(&outgoing, ms - 90) == 90);
            // What joins it changes nothing, so nobody has to look.
            outgoing.output(b"two", at(ms));
            assert!(!outgoing.take_news() && wait(&outgoing, ms - 1) == 1 && wait(&outgoing, ms) == 0);
            assert_eq!(outgoing.next(at(ms)).unwrap(), b"\x41\x06\0\0\0onetwo");
        }

        // Nothing came for a while: the next is a first one again.
        for ms in [403, 406] {
            outgoing.output(b"later", at(ms));
            assert_eq!(wait(&outgoing, ms), 0);
            outgoing.next(at(ms));
        }
    }

    #[test]
    fn nothing_waits_behind_output() {
        let now = Instant::now();
        let [mut answered, mut told, mut full, mut lagging] = [0; 4].map(|_| paused(now));
        answered.answer(from_host::SYNC, b"id", Vec::new());
        told.event(from_host::MODES, &serde_json::json!({}));
        full.output(&[b'x'; MAX_PIECE], now);
        lagging.output(&[b'x'; MAX_OUTPUT], now);
        for mut outgoing in [answered, told, full, lagging] {
            assert!(outgoing.take_news() && outgoing.wait(now).is_zero());
        }

        // The output after an answer waits again.
        let mut outgoing = paused(now);
        outgoing.answer(from_host::SYNC, b"id", b"content".to_vec());
        outgoing.output(b"more", now);
        assert!(outgoing.wait(now).is_zero());
        outgoing.next(now);
        assert_eq!((outgoing.frames.len(), outgoing.wait(now)), (1, PAUSE));
    }

    #[test]
    fn output_does_not_wait_while_somebody_types() {
        let now = Instant::now();
        // An input also lets go what waits.
        let mut outgoing = paused(now);
        outgoing.input(now);
        assert!(outgoing.take_news() && outgoing.wait(now).is_zero());
        outgoing.next(now);
        outgoing.input(now);
        assert!(!outgoing.take_news());
        outgoing.output(b"echo", now);
        assert!(outgoing.take_news() && outgoing.wait(now).is_zero());

        let mut outgoing = paused(now + TYPING);
        outgoing.input(now);
        assert_eq!(outgoing.wait(now + TYPING), PAUSE);
    }

    #[test]
    fn nothing_waits_for_a_client_that_does_not_watch() {
        let mut outgoing = Outgoing::default();
        outgoing.output(b"one", Instant::now());
        assert!(outgoing.next(Instant::now()).is_none());
    }

    #[test]
    fn frames_that_wait_are_sent_together() {
        let mut outgoing = Outgoing { watching: true, ..Outgoing::default() };
        let osc = serde_json::json!({ "osc": 0, "data": "x".repeat(1000) });
        for _ in 0..2 * MAX_BATCH / 1000 {
            outgoing.event(from_host::OSC, &osc);
            outgoing.output(b"output", Instant::now());
        }
        let sizes: Vec<usize> = std::iter::from_fn(|| outgoing.next(Instant::now())).map(|batch| batch.len()).collect();
        assert_eq!(sizes.len(), 3);
        assert!(sizes[..2].iter().all(|size| (MAX_BATCH - 1100..=MAX_BATCH).contains(size)), "{sizes:?}");
        // What is larger goes alone.
        outgoing.event(from_host::DIRTY, &serde_json::json!({}));
        outgoing.answer(from_host::HISTORY, b"id", vec![0; 2 * MAX_BATCH]);
        let sizes: Vec<usize> = std::iter::from_fn(|| outgoing.next(Instant::now())).map(|batch| batch.len()).collect();
        assert_eq!(sizes, [2 * HEADER + 4, 2 * MAX_BATCH]);
    }

    #[test]
    fn a_resync_takes_the_place_of_too_many_states() {
        let mut outgoing = Outgoing { watching: true, ..Outgoing::default() };
        outgoing.event(from_host::DIRTY, &serde_json::json!({}));
        for _ in 0..2 {
            outgoing.answer(from_host::HISTORY, b"id", vec![0; 2 * MAX_STATES]);
            assert!(!outgoing.is_full());
            while !outgoing.is_full() {
                outgoing.event(from_host::OSC, &serde_json::json!({ "osc": 0, "data": "title" }));
                outgoing.output(b"x", Instant::now());
            }
            outgoing.resync(&serde_json::json!({ "now": 1 }));
            assert!(!outgoing.is_full());
            outgoing.output(b"dropped", Instant::now());
        }
        outgoing.event(from_host::EXIT, &serde_json::json!({}));
        let history = (from_host::HISTORY, 2 + 2 * MAX_STATES);
        assert_eq!(kinds(&mut outgoing), [(from_host::DIRTY, 2), history, history, (from_host::RESYNC, 9), (from_host::EXIT, 2)]);
        assert_eq!((outgoing.output, outgoing.states), (0, 0));
    }

    #[test]
    fn a_client_is_stuck_when_it_takes_nothing_for_a_while() {
        struct Client<'a>(&'a Progress, Vec<bool>);
        impl Write for Client<'_> {
            fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
                std::thread::sleep(Duration::from_millis(60));
                self.1.push(self.0.is_stuck(Duration::from_millis(50)));
                self.1.push(self.0.is_stuck(Duration::from_secs(60)));
                Ok(bytes.len())
            }
            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }
        let progress = Progress::default();
        assert!(!progress.is_stuck(Duration::ZERO));
        let mut client = Client(&progress, Vec::new());
        progress.send(&mut client, &vec![0; 2 * MAX_WRITE]).unwrap();
        assert_eq!(client.1, [true, false, true, false]);
        assert!(!progress.is_stuck(Duration::ZERO));
        // Each piece that it takes counts.
        struct Slow<'a>(&'a Progress, bool);
        impl Write for Slow<'_> {
            fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
                std::thread::sleep(Duration::from_millis(30));
                self.1 |= self.0.is_stuck(Duration::from_secs(1));
                Ok(bytes.len())
            }
            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }
        let mut slow = Slow(&progress, false);
        progress.send(&mut slow, &vec![0; 40 * MAX_WRITE]).unwrap();
        assert!(!slow.1);
    }

    #[test]
    fn a_client_that_is_let_go_gets_nothing_more() {
        let mut outgoing = Outgoing::default();
        outgoing.event(from_host::DIRTY, &serde_json::json!({}));
        outgoing.stop();
        outgoing.watching = true;
        outgoing.output(b"output", Instant::now());
        outgoing.event(from_host::DIRTY, &serde_json::json!({}));
        outgoing.answer(from_host::SCREEN, b"id", b"screen".to_vec());
        assert!(outgoing.frames.is_empty() && !outgoing.is_full());
    }
}
