//! The session of a host: its program, its screen and the client that is connected.
//!
//! Every thread works on the one `State` under its lock and holds it only for as long as that
//! takes; what may block (the program's input, the connection, the disk) is done without it.
//! Nothing here may end the process by a panic: the program would end with it.
use crate::client::{Outgoing, Progress, PAUSE};
use crate::files::{private_folder, Replacement};
use crate::protocol::{self, from_host, to_host, AnswerError, Exit, Failed, Hello, HostFile, Modes, Now, OscFrame, Request};
use crate::pty::{Killer, Program, Pty};
use crate::screen::{Error, Event, Screen};
use crate::socket::{Incoming, Listener, Stream};
use serde_json::value::RawValue;
use std::io;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

const HISTORY_LINES: usize = 10_000;

/// The largest terminal: a wrong size must not take all the memory.
const MAX_SIDE: u32 = 4096;

/// The longest note that is kept.
const MAX_NOTE: usize = 256 << 10;

/// How long the frames since the start wait for the first client.
const FIRST_CLIENT: Duration = Duration::from_secs(10);

/// How long a new connection has for its HELLO.
const HELLO: Duration = Duration::from_secs(5);

/// A client that has taken nothing for this long, while more waits for it than is kept, is let go.
const STUCK: Duration = Duration::from_secs(5);

/// How often the history is written while no client is connected.
const SAVE_INTERVAL: Duration = Duration::from_secs(30);

/// The version of Mindal that the host was built for.
pub const VERSION: &str = match option_env!("MINDAL_VERSION") {
    Some(version) => version,
    None => env!("CARGO_PKG_VERSION"),
};

struct State {
    screen: Screen,
    program: ProgramState,
    /// The program's terminal, while it runs.
    pty: Option<Pty>,
    /// Ends the program without the terminal too.
    killer: Option<Killer>,
    /// The terminal is being closed: the host must not end before that is done.
    hanging_up: bool,
    client: Option<Client>,
    /// How many clients there were.
    clients: u64,
    /// The open connections in the order in which they came. A client is served when the ones
    /// before it are gone.
    connections: Vec<Arc<Stream>>,
    note: Option<Box<RawValue>>,
    /// Output came since the history was last saved, by Mindal or here.
    unsaved: bool,
    /// The history is being written.
    saving: bool,
    /// The host ends: nothing is written any more.
    ending: bool,
}

enum ProgramState {
    None,
    Running(u32),
    Exited(u32, Exit),
    Failed(String),
}

struct Client {
    /// None until the first client comes, for which the frames since the start are kept.
    stream: Option<Arc<Stream>>,
    outgoing: Outgoing,
    progress: Progress,
    /// It got the history, but maybe did not save it.
    got_history: bool,
}

impl Client {
    fn new(pause: Duration) -> Self {
        Self { stream: None, outgoing: Outgoing::new(pause), progress: Progress::default(), got_history: false }
    }

    /// Sends nothing more, and lets the thread that reads the connection end it. It does first
    /// what the client has sent until now.
    fn let_go(&mut self) {
        self.outgoing.stop();
        if let Some(stream) = &self.stream {
            stream.finish();
        }
    }
}

impl State {
    fn is_connected(&self) -> bool {
        self.client.as_ref().is_some_and(|client| client.stream.is_some())
    }

    /// The client whose connection this is, for as long as it is served.
    fn client_of(&mut self, stream: &Arc<Stream>) -> Option<&mut Client> {
        self.client.as_mut().filter(|client| client.stream.as_ref().is_some_and(|of| Arc::ptr_eq(of, stream)))
    }

    fn send(&mut self, kind: u8, content: &impl serde::Serialize) {
        if let Some(client) = &mut self.client {
            client.outgoing.event(kind, content);
        }
    }

    /// The output from now on may answer what the client sent for the program: a key, a new size.
    fn expect_answer(&mut self) {
        if let Some(client) = &mut self.client {
            client.outgoing.input(Instant::now());
        }
    }

    /// Shows text that did not come from the program: what it asks for is not answered.
    fn show(&mut self, text: &str) {
        let screen = &mut self.screen;
        let _ = guarded(|| screen.write(text.as_bytes()));
    }
}

/// Runs something that must not fail; None when it panicked.
fn guarded<T>(run: impl FnOnce() -> T) -> Option<T> {
    catch_unwind(AssertUnwindSafe(run)).ok()
}

pub struct Session {
    state: Mutex<State>,
    /// There may be something to send.
    to_send: Condvar,
    /// The history may have to be saved.
    to_save: Condvar,
    /// The history was written, or could not be.
    saved: Condvar,
    /// A connection ended.
    left: Condvar,
    /// The output that was read is in the screen.
    processed: Condvar,
    /// The terminal was closed.
    hung_up: Condvar,
    /// Output was read and is not in the screen yet.
    processing: AtomicBool,
    listener: Listener,
    token: String,
    host_file: PathBuf,
    history_file: PathBuf,
    hello_time: Duration,
    first_client_time: Duration,
    stuck_time: Duration,
    save_interval: Duration,
    output_pause: Duration,
    run_id: Option<String>,
    nonce: Option<String>,
}

impl Session {
    /// Listens for clients, writes the host file and starts the program. `ready` gets the host
    /// file's content before the program starts: without that file nobody would find it again.
    pub fn start(folder: &Path, id: &str, request: Request, ready: impl FnOnce(&str)) -> io::Result<Arc<Self>> {
        let side = |side: u32| side.clamp(1, MAX_SIDE) as u16;
        let (cols, rows) = (side(request.cols), side(request.rows));
        let mut screen = Screen::new(cols, rows, HISTORY_LINES).map_err(io::Error::other)?;
        screen.set_theme(request.theme.into());

        let hosts = folder.join("hosts");
        private_folder(&hosts)?;
        let token = request.token.map_or_else(random, Ok)?;
        let listener = Listener::new(&hosts, id, &random()?)?;
        let mut state = State {
            screen,
            program: ProgramState::None,
            pty: None,
            killer: None,
            hanging_up: false,
            client: None,
            clients: 0,
            connections: Vec::new(),
            note: request.note,
            unsaved: false,
            saving: false,
            ending: false,
        };
        state.show(&request.text);
        let session = Arc::new(Self {
            state: Mutex::new(state),
            to_send: Condvar::new(),
            to_save: Condvar::new(),
            saved: Condvar::new(),
            left: Condvar::new(),
            processed: Condvar::new(),
            hung_up: Condvar::new(),
            processing: AtomicBool::new(false),
            listener,
            token,
            host_file: hosts.join(format!("{id}.json")),
            history_file: folder.join("history").join(format!("{id}.snap")),
            hello_time: test_time("MINDAL_TEST_HOST_HELLO_MS", HELLO),
            first_client_time: test_time("MINDAL_TEST_HOST_FIRST_CLIENT_MS", FIRST_CLIENT),
            stuck_time: test_time("MINDAL_TEST_HOST_STUCK_MS", STUCK),
            save_interval: test_time("MINDAL_TEST_HOST_SAVE_MS", SAVE_INTERVAL),
            output_pause: test_time("MINDAL_TEST_HOST_PAUSE_MS", PAUSE),
            run_id: request.run_id,
            nonce: request.nonce,
        });

        // A client that connects now waits for this lock until the program was started.
        let mut state = session.lock();
        if let Err(error) = session.announce(ready) {
            session.remove_files();
            return Err(error);
        }
        if let Some(file) = request.program {
            let mut env = request.env;
            // Windows does not tell `Path` from `PATH`.
            env.retain(|name, _| !name.eq_ignore_ascii_case("MINDAL_APP_PID"));
            env.insert("MINDAL_APP_PID".into(), std::process::id().to_string());
            let keep_text = !request.text.is_empty();
            session.run(&mut state, Program { file, args: request.args, cwd: request.cwd, env, cols, rows, keep_text });
        }
        session.expect_first_client(&mut state);
        drop(state);
        Ok(session)
    }

    /// Writes the host file and starts the threads that serve the clients and save the history.
    fn announce(self: &Arc<Self>, ready: impl FnOnce(&str)) -> io::Result<()> {
        let socket = self.listener.address();
        let file = HostFile { protocol: protocol::PROTOCOL, version: VERSION, pid: std::process::id(), socket: &socket, token: &self.token };
        let file = serde_json::to_string(&file)?;
        Replacement::write(&self.host_file, file.as_bytes())?.put()?;
        let session = self.clone();
        thread("clients", move || session.accept())?;
        let session = self.clone();
        thread("history", move || session.keep_history())?;
        ready(&file);
        Ok(())
    }

    fn run(self: &Arc<Self>, state: &mut State, program: Program) {
        let (output, exit) = (self.clone(), self.clone());
        let started = Pty::start(&program, move |bytes| output.take_output(bytes), move |how| exit.program_ended(how));
        match started {
            Ok(pty) => {
                state.program = ProgramState::Running(pty.pid());
                state.killer = Some(pty.killer());
                state.pty = Some(pty);
            }
            Err(reason) => state.program = ProgramState::Failed(reason),
        }
    }

    /// Keeps the frames from here on for the first client, as if it was connected already.
    fn expect_first_client(self: &Arc<Self>, state: &mut State) {
        let mut client = Client::new(self.output_pause);
        client.outgoing.watching = true;
        client.outgoing.event(from_host::HELLO, &self.hello(state, true));
        if let ProgramState::Failed(reason) = &state.program {
            client.outgoing.event(from_host::FAILED, &Failed { reason });
        }
        state.client = Some(client);
        let session = self.clone();
        let _ = thread("first client", move || {
            std::thread::sleep(session.first_client_time);
            let mut state = session.lock();
            if state.clients == 0 {
                state.client = None;
                session.to_save.notify_all();
            }
        });
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn hello<'a>(&'a self, state: &'a State, watching: bool) -> Hello<'a> {
        let (cols, rows) = state.screen.size();
        let (program_pid, exit, failed) = match &state.program {
            ProgramState::None => (None, None, None),
            ProgramState::Running(pid) => (Some(*pid), None, None),
            ProgramState::Exited(pid, exit) => (Some(*pid), Some(*exit), None),
            ProgramState::Failed(reason) => (None, None, Some(&reason[..])),
        };
        Hello {
            protocol: protocol::PROTOCOL,
            version: VERSION,
            pid: std::process::id(),
            program_pid,
            cols,
            rows,
            exit,
            failed,
            now: Now::new(state.screen.facts(), state.screen.input_modes()),
            note: state.note.as_deref(),
            run_id: self.run_id.as_deref(),
            nonce: self.nonce.as_deref(),
            watching,
        }
    }

    /// Takes what the program printed.
    fn take_output(&self, output: &[u8]) {
        self.processing.store(true, Ordering::SeqCst);
        let mut guard = self.lock();
        let state = &mut *guard;
        // Something may still come when the program's end was already told.
        if !matches!(state.program, ProgramState::Exited(..)) {
            let screen = &mut state.screen;
            let events = guarded(|| screen.write(output)).unwrap_or_default();
            let (mut sent, now) = (0, Instant::now());
            for (at, event) in events {
                if let Some(client) = &mut state.client {
                    client.outgoing.output(&output[sent..at], now);
                    sent = at;
                }
                match event {
                    Event::Reply(reply) => {
                        if let Some(pty) = &state.pty {
                            pty.reply(&reply);
                        }
                    }
                    Event::Osc(osc) => state.send(from_host::OSC, &OscFrame::from(&osc)),
                    Event::InputModes(modes) => state.send(from_host::MODES, &Modes::from(modes)),
                }
            }
            if let Some(client) = &mut state.client {
                client.outgoing.output(&output[sent..], now);
            }
            self.changed(state);
        }
        self.processing.store(false, Ordering::SeqCst);
        drop(guard);
        self.processed.notify_all();
    }

    /// Something new is on the screen.
    fn changed(&self, state: &mut State) {
        self.mark_unsaved(state);
        self.sent(state);
    }

    /// The history is not saved as it is now: tells the client, once.
    fn mark_unsaved(&self, state: &mut State) {
        if !state.unsaved {
            state.unsaved = true;
            state.send(from_host::DIRTY, &serde_json::json!({}));
            self.to_save.notify_all();
        }
    }

    /// Frames were added: wakes the thread that sends them. When too many wait, a client that still
    /// reads gets how things are now in their place, and one that has stopped is let go.
    fn sent(&self, state: &mut State) {
        let State { client, screen, .. } = &mut *state;
        if let Some(full) = client.as_mut().filter(|client| client.outgoing.is_full()) {
            if full.stream.is_none() {
                // Nobody came yet: the first client gets how things are by then.
                *client = None;
            } else if full.progress.is_stuck(self.stuck_time) {
                full.let_go();
            } else {
                full.outgoing.resync(&Now::new(screen.facts(), screen.input_modes()));
            }
        }
        if state.client.as_mut().is_some_and(|client| client.outgoing.take_news()) {
            self.to_send.notify_all();
        }
    }

    fn program_ended(&self, how: Exit) {
        let mut state = self.lock();
        if let ProgramState::Running(pid) = state.program {
            state.program = ProgramState::Exited(pid, how);
        }
        state.pty = None;
        state.send(from_host::EXIT, &how);
        self.sent(&mut state);
    }

    fn accept(self: Arc<Self>) {
        loop {
            let started = self.listener.accept().and_then(|stream| {
                let stream = Arc::new(stream);
                self.lock().connections.push(stream.clone());
                let (session, served) = (self.clone(), stream.clone());
                thread("client", move || session.serve(&served)).inspect_err(|_| self.leave(&stream))
            });
            if started.is_err() {
                // No descriptors or threads are left: that may pass.
                std::thread::sleep(Duration::from_millis(100));
            }
        }
    }

    /// Reads what a client sends, until it goes.
    fn serve(self: &Arc<Self>, stream: &Arc<Stream>) {
        let mut from = Incoming::new(stream, Instant::now() + self.hello_time);
        let hello = protocol::read_frame(&mut from, protocol::MAX_HELLO);
        from.deadline = None;
        let known = hello.is_ok_and(|(kind, payload)| {
            let hello = serde_json::from_slice::<protocol::ClientHello>(&payload);
            kind == to_host::HELLO && hello.is_ok_and(|hello| hello.token == self.token)
        });
        if known {
            guarded(|| {
                self.connect(stream);
                while let Ok((kind, payload)) = protocol::read_frame(&mut from, protocol::MAX_PAYLOAD) {
                    if !self.handle(kind, &payload) {
                        break;
                    }
                }
            });
        }
        self.leave(stream);
    }

    /// Makes this the client. The connections before it are let go, and what came over them is
    /// done before that: a client may have written its last frames and gone just now.
    fn connect(self: &Arc<Self>, stream: &Arc<Stream>) {
        let mut state = self.lock();
        state.clients += 1;
        let is_this = |other: &Arc<Stream>| Arc::ptr_eq(other, stream);
        state.connections.iter().take_while(|other| !is_this(other)).for_each(|earlier| earlier.finish());
        while !state.connections.first().is_none_or(is_this) {
            state = self.left.wait(state).unwrap_or_else(PoisonError::into_inner);
        }
        let mut client = state.client.take().unwrap_or_else(|| {
            let mut client = Client::new(self.output_pause);
            client.outgoing.event(from_host::HELLO, &self.hello(&state, false));
            if state.unsaved {
                client.outgoing.event(from_host::DIRTY, &serde_json::json!({}));
            }
            client
        });
        client.stream = Some(stream.clone());
        let (session, to) = (self.clone(), stream.clone());
        if thread("frames", move || session.send_frames(&to)).is_err() {
            client.let_go();
        }
        state.client = Some(client);
    }

    /// Ends a connection, which is not read any more.
    fn leave(&self, stream: &Arc<Stream>) {
        stream.close();
        let mut state = self.lock();
        if let Some(client) = state.client_of(stream) {
            let got_history = client.got_history;
            state.client = None;
            state.unsaved |= got_history;
        }
        state.connections.retain(|other| !Arc::ptr_eq(other, stream));
        drop(state);
        self.left.notify_all();
        self.to_send.notify_all();
        self.to_save.notify_all();
    }

    /// Sends the frames to the client with this connection, until it leaves.
    fn send_frames(&self, stream: &Arc<Stream>) {
        let mut state = self.lock();
        while let Some(client) = state.client_of(stream) {
            let now = Instant::now();
            let wait = client.outgoing.wait(now);
            if !wait.is_zero() {
                state = self.to_send.wait_timeout(state, wait).unwrap_or_else(PoisonError::into_inner).0;
                continue;
            }
            let Some(frames) = client.outgoing.next(now) else {
                state = self.to_send.wait(state).unwrap_or_else(PoisonError::into_inner);
                continue;
            };
            let progress = client.progress.clone();
            drop(state);
            let sent = progress.send(&**stream, &frames);
            state = self.lock();
            if sent.is_err() {
                // It went. What it wrote before that is still read.
                state.client_of(stream).into_iter().for_each(Client::let_go);
                return;
            }
        }
    }

    /// Does what a frame of the client asks for. False when it makes no sense.
    fn handle(self: &Arc<Self>, kind: u8, payload: &[u8]) -> bool {
        let mut guard = self.lock();
        if matches!(kind, to_host::SCREEN | to_host::HISTORY | to_host::TEXT | to_host::SYNC) {
            // What was read before is a part of the answer.
            while self.processing.load(Ordering::SeqCst) {
                guard = self.processed.wait_timeout(guard, Duration::from_millis(10)).unwrap_or_else(PoisonError::into_inner).0;
            }
        }
        if kind == to_host::HANGUP {
            // Nothing at all is as good as `{}`.
            let payload = if payload.is_empty() { b"{}" } else { payload };
            let Ok(hangup) = serde_json::from_slice::<protocol::Hangup>(payload) else { return false };
            // Before the terminal closes: it knows what is in the foreground.
            guard.killer.iter().filter(|_| hangup.kill).for_each(Killer::kill);
            drop(guard);
            // On Windows this takes a while.
            let session = self.clone();
            if thread("hangup", move || session.hang_up()).is_err() {
                self.hang_up();
            }
            return true;
        }
        if kind == to_host::END {
            drop(guard);
            self.end(false);
        }
        let done = self.apply(&mut guard, kind, payload);
        self.sent(&mut guard);
        done.is_ok()
    }

    fn apply(&self, state: &mut State, kind: u8, payload: &[u8]) -> serde_json::Result<()> {
        match kind {
            to_host::INPUT => {
                state.expect_answer();
                state.pty.iter().for_each(|pty| pty.write(payload));
            }
            to_host::RESIZE => {
                let size: protocol::Resize = serde_json::from_slice(payload)?;
                let [cols, rows] = [size.cols, size.rows].map(|side| side.clamp(1, MAX_SIDE) as u16);
                if (cols, rows) != state.screen.size() {
                    state.expect_answer();
                    let screen = &mut state.screen;
                    let _ = guarded(|| screen.resize(cols, rows));
                    state.pty.iter().for_each(|pty| pty.resize(cols, rows));
                }
            }
            to_host::THEME => state.screen.set_theme(serde_json::from_slice::<protocol::ThemeColors>(payload)?.into()),
            to_host::NOTE => {
                let note = serde_json::from_slice(payload)?;
                if payload.len() <= MAX_NOTE {
                    state.note = Some(note);
                }
            }
            to_host::WATCH => {
                let watch: protocol::Watch = serde_json::from_slice(payload)?;
                if let Some(client) = &mut state.client {
                    client.outgoing.watching = watch.on;
                }
            }
            to_host::PRINT => {
                let text = serde_json::from_slice::<protocol::Print>(payload)?.text;
                state.show(&text);
                if let Some(client) = &mut state.client {
                    client.outgoing.output(text.as_bytes(), Instant::now());
                }
                self.changed(state);
            }
            to_host::SCREEN | to_host::HISTORY | to_host::TEXT | to_host::SYNC => self.answer(state, kind, serde_json::from_slice(payload)?),
            // Of a later version of the protocol.
            _ => {}
        }
        Ok(())
    }

    fn answer(&self, state: &mut State, kind: u8, ask: protocol::Ask) {
        let screen = &state.screen;
        let content: Option<Result<Vec<u8>, Error>> = guarded(|| match kind {
            to_host::SCREEN => screen.window(),
            to_host::HISTORY => screen.history(),
            to_host::TEXT => screen.text(ask.lines).map(String::into_bytes),
            _ => Ok(Vec::new()),
        });
        let Some(client) = &mut state.client else { return };
        let content = match content {
            Some(Ok(content)) => content,
            error => {
                let reason = error.and_then(Result::err).map_or("the screen could not be read".into(), |error| error.to_string());
                return client.outgoing.event(from_host::ERROR, &AnswerError { id: ask.id, reason: &reason });
            }
        };
        let mut about = ask.id.to_le_bytes().to_vec();
        let kind = match kind {
            to_host::SCREEN => {
                let (cols, rows) = screen.size();
                about.extend([cols.to_le_bytes(), rows.to_le_bytes()].concat());
                from_host::SCREEN
            }
            to_host::HISTORY => {
                (client.got_history, state.unsaved) = (true, false);
                from_host::HISTORY
            }
            to_host::TEXT => from_host::TEXT,
            _ => from_host::SYNC,
        };
        client.outgoing.answer(kind, &about, content);
    }

    /// Saves the history from time to time while no client is there to do it.
    fn keep_history(&self) {
        let mut state = self.lock();
        let mut since = None;
        loop {
            if !state.unsaved || state.is_connected() || state.ending {
                since = None;
                state = self.to_save.wait(state).unwrap_or_else(PoisonError::into_inner);
                continue;
            }
            let left = self.save_interval.saturating_sub(since.get_or_insert_with(Instant::now).elapsed());
            if !left.is_zero() {
                state = self.to_save.wait_timeout(state, left).unwrap_or_else(PoisonError::into_inner).0;
                continue;
            }
            since = None;
            let Some(history) = self.history(&mut state) else { continue };
            state.saving = true;
            let clients = state.clients;
            drop(state);
            let written = self.write_history(&history);
            state = self.lock();
            // A client that came meanwhile may have saved a newer one.
            let saved = if state.ending || state.clients != clients {
                // Before `saving` says that it is over: the process may end then.
                drop(written);
                false
            } else {
                written.and_then(Replacement::put).is_ok()
            };
            state.saving = false;
            self.saved.notify_all();
            // A full disk may pass: the next time it is tried again. A client that got the
            // history takes care of it.
            if !saved && !state.client.as_ref().is_some_and(|client| client.got_history) {
                self.mark_unsaved(&mut state);
                self.sent(&mut state);
            }
        }
    }

    /// The history as `history/<session id>.snap` holds it, which counts as saved from now on.
    fn history(&self, state: &mut State) -> Option<Vec<u8>> {
        state.unsaved = false;
        let screen = &state.screen;
        let history = guarded(|| screen.history()).and_then(Result::ok);
        state.unsaved = history.is_none();
        history
    }

    fn write_history(&self, history: &[u8]) -> io::Result<Replacement> {
        if let Some(folder) = self.history_file.parent() {
            private_folder(folder)?;
        }
        Replacement::write(&self.history_file, history)
    }

    /// Ends the host, and its program when it still runs. `save`: the history is written first if
    /// no client is there to do it.
    pub fn end(&self, save: bool) -> ! {
        let mut state = self.lock();
        if save {
            // A client that went just now may not have been noticed yet.
            while state.client.as_ref().and_then(|client| client.stream.as_ref()).is_some_and(|stream| stream.is_gone()) {
                state = self.left.wait(state).unwrap_or_else(PoisonError::into_inner);
            }
            state = self.when_saved(state);
            if state.unsaved && !state.is_connected() {
                if let Some(history) = self.history(&mut state) {
                    let _ = self.write_history(&history).and_then(Replacement::put);
                }
            }
        }
        state.ending = true;
        drop(state);
        self.hang_up();
        let killer = self.lock().killer.take();
        killer.iter().for_each(Killer::finish);
        // Nothing else may write a file from here on, and nothing is left half written.
        let _state = self.when_saved(self.lock());
        self.remove_files();
        std::process::exit(0)
    }

    /// Waits until a history that is being written is in its place or given up.
    fn when_saved<'a>(&self, mut state: MutexGuard<'a, State>) -> MutexGuard<'a, State> {
        while state.saving {
            state = self.saved.wait(state).unwrap_or_else(PoisonError::into_inner);
        }
        state
    }

    /// Closes the program's terminal and returns when that is done, also by another thread.
    fn hang_up(&self) {
        let mut state = self.lock();
        while state.hanging_up {
            state = self.hung_up.wait(state).unwrap_or_else(PoisonError::into_inner);
        }
        let Some(pty) = state.pty.take() else { return };
        state.hanging_up = true;
        drop(state);
        guarded(|| pty.hang_up());
        self.lock().hanging_up = false;
        self.hung_up.notify_all();
    }

    fn remove_files(&self) {
        self.listener.remove();
        // A later host of the same session may have put its own there.
        if std::fs::read_to_string(&self.host_file).is_ok_and(|file| file.contains(&self.token)) {
            let _ = std::fs::remove_file(&self.host_file);
        }
    }
}

/// A time that tests may change.
fn test_time(variable: &str, time: Duration) -> Duration {
    let changed = std::env::var(variable).ok().and_then(|ms| ms.parse().ok());
    changed.map_or(time, Duration::from_millis)
}

fn thread(name: &str, run: impl FnOnce() + Send + 'static) -> io::Result<()> {
    std::thread::Builder::new().name(name.into()).spawn(run).map(drop)
}

/// 32 random hexadecimal digits.
fn random() -> io::Result<String> {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).map_err(|error| io::Error::other(error.to_string()))?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}
