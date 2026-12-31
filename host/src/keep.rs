//! `mindal-host keep <data folder> <arguments of the CLI>`: makes a status or bar report of a
//! session's program: with the CLI while Mindal is open, else it keeps the report. The `mindal` shims
//! run it in place of the CLI; PROTOCOL.md says what the exit codes and the files mean.
//!
//! The CLI may be ended together with Mindal, by an installer for example, after it has read the JSON
//! of a hook from stdin. So this process reads stdin, passes it on, and holds what a kept report needs.
//!
//! It must never keep a hook from ending: everything of its own that can block runs in a thread, for
//! which `run` waits only so long.
use crate::files::{private_folder, Replacement};
use serde::de::{Deserialize, Deserializer as _, Error, IgnoredAny, MapAccess, Visitor};
use serde_json::value::RawValue;
use serde_json::{json, Deserializer, Map, Value};
use std::ffi::OsString;
use std::fmt;
use std::io::{self, BufRead, BufReader, IsTerminal, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// The CLI has made the report, or it is kept.
pub const DONE: i32 = 0;
/// This is nothing to keep: the CLI is to run as if there were no `keep`.
pub const GO_ON: i32 = 1;
/// Mindal is closed and the report cannot be kept. The CLI's own code for that as well.
pub const NOT_RUNNING: i32 = 4;
/// Added to the code of a CLI that ran and refused the report: it must not run again.
pub const REFUSED: i32 = 100;

/// How long finding out whether Mindal is open may take, and then keeping the report.
const OPEN_LIMIT: Duration = Duration::from_secs(2);
const KEEP_LIMIT: Duration = Duration::from_secs(5);
/// How long a Mindal that was opened meanwhile gets to take the report.
const TAKE_LIMIT: Duration = Duration::from_secs(1);
/// How long stdin may stay open: a hook reports without its JSON then, as the CLI does it.
const HOOK_INPUT_LIMIT: Duration = Duration::from_millis(500);
const BAR_INPUT_LIMIT: Duration = Duration::from_secs(2);

const MAX_INPUT: u64 = 64 << 20;
/// The longest text of a report, in characters: a message, and a field of the agent's JSON.
const MAX_MESSAGE: usize = 16 << 10;
const MAX_FIELD: usize = 200;
/// The longest variable or path that is kept, in bytes.
const MAX_VALUE: usize = 4 << 10;
/// Most reports in one folder; the oldest go.
const MAX_STATUSES: usize = 200;
const MAX_BARS: usize = 20;
/// The folder of the reports that name no session of Mindal: those of background Claude sessions.
const BACKGROUND: &str = "background";
const STATES: [&str; 5] = ["working", "blocked", "done", "error", "idle"];

/// What the CLI uses of the environment, by name; nothing else is written.
const VARIABLES: [&str; 10] = [
    "MINDAL_SESSION_ID",
    "MINDAL_RUN_ID",
    "MINDAL_APP_PID",
    "CLAUDE_JOB_DIR",
    "CLAUDE_CONFIG_DIR",
    "HOME",
    "USERPROFILE",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
];
/// Secrets: only that they are set is written, never their value.
const SECRETS: [&str; 2] = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"];

/// What the CLI uses of a hook's JSON, which may hold prompts and a tool's whole output. Of the
/// transcript's path it uses only that it is null.
const HOOK_FIELDS: &[&[&str]] = &[&["session_id"], &["hook_event_name"], &["reason"], &[TRANSCRIPT]];
const TRANSCRIPT: &str = "transcript_path";
/// The same for the JSON of Claude Code's status line.
const BAR_FIELDS: &[&[&str]] = &[
    &["session_id"],
    &["rate_limits", "five_hour", "used_percentage"],
    &["rate_limits", "five_hour", "resets_at"],
    &["rate_limits", "seven_day", "used_percentage"],
    &["rate_limits", "seven_day", "resets_at"],
    &["cost", "total_cost_usd"],
    &["model", "display_name"],
    &["model", "id"],
    &["effort", "level"],
    &["context_window", "remaining_percentage"],
    &["context_window", "used_percentage"],
];

#[derive(Debug, PartialEq)]
enum Report {
    Status { state: String, message: Option<String>, is_hook: bool },
    Bar,
}

enum Step {
    /// The report is kept; a Mindal that is open is told.
    Kept,
    End(i32),
}

/// Runs the command and returns its exit code. `args`: the data folder and the CLI's arguments.
pub fn run(mut args: impl Iterator<Item = OsString>) -> i32 {
    let at = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |time| time.as_millis() as u64);
    let mut errors = system::errors();
    let (Some(folder), args) = (args.next().filter(|folder| !folder.is_empty()).map(PathBuf::from), args.collect::<Vec<_>>()) else {
        return GO_ON;
    };
    let texts: Vec<String> = args.iter().map(|arg| arg.to_string_lossy().into_owned()).collect();
    let Some(report) = report_of(&texts, &variable("MINDAL_SESSION_ID").unwrap_or_default()) else {
        return GO_ON;
    };
    // Whether Mindal is open, and whether the program of the CLI is there.
    let look = || {
        let folder = folder.clone();
        within(OPEN_LIMIT, move || (open_address(&folder).is_some(), has_cli()))
    };
    let (mut cli_input, mut answer) = (None, Answer::default());
    match look() {
        // When that cannot be told in time, the CLI finds out: an installer may hold its program, and Mindal be closed.
        None | Some((true, true)) => {
            let Some(script) = std::env::var_os("MINDAL_SCRIPT") else { return GO_ON };
            if let Ok(mut cli) = start_cli(&script, &args) {
                cli_input = Some(Input::read(&report, cli.stdin.take()));
                answer = Answer::of(cli);
            }
            if answer.code == Some(0) {
                answer.pass_on(&mut errors);
                return DONE;
            }
            // Of a CLI that was ended nobody knows whether it had made the report: twice does no harm.
            if answer.is_refusal() && look().is_none_or(|found| found == (true, true)) {
                return answer.pass_on(&mut errors);
            }
        }
        Some(_) => {}
    }
    let has_run = cli_input.is_some();
    let input = cli_input.unwrap_or_else(|| Input::read(&report, None));
    let end = keep_in_time(folder.clone(), report, at, input);
    if end == DONE || !has_run {
        return end;
    }
    // Stdin is used up: the CLI must not run once more.
    let is_open = || look().is_none_or(|(is_open, _)| is_open);
    if answer.is_refusal() || answer.code != Some(NOT_RUNNING) && is_open() { answer.pass_on(&mut errors) } else { NOT_RUNNING }
}

/// What a step comes to that may block; none when it takes too long.
fn within<T: Send + 'static>(limit: Duration, step: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    let (say, hear) = mpsc::channel();
    std::thread::Builder::new().spawn(move || say.send(step())).ok()?;
    hear.recv_timeout(limit).ok()
}

/// The CLI for the same report. What it prints is held: when the report is kept in the end, nobody
/// is to read why the CLI could not make it.
fn start_cli(script: &OsString, args: &[OsString]) -> io::Result<Child> {
    let runtime = std::env::var_os("MINDAL_RUNTIME").ok_or(io::ErrorKind::NotFound)?;
    let mut cli = Command::new(runtime);
    cli.arg(script).args(args).env("MINDAL_UNDER_KEEP", "1");
    cli.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    // Without it `node.exe` opens a window: this process has no console.
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut cli, windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
    cli.spawn()
}

/// How the CLI ended: no code when it did not start or a signal ended it.
#[derive(Default)]
struct Answer {
    code: Option<i32>,
    output: Vec<u8>,
    errors: Vec<u8>,
}

impl Answer {
    fn of(cli: Child) -> Self {
        cli.wait_with_output().map_or_else(|_| Self::default(), |end| Self { code: end.status.code(), output: end.stdout, errors: end.stderr })
    }

    /// Whether the CLI itself says that Mindal does not take the report, and not that it is gone.
    fn is_refusal(&self) -> bool {
        self.code.is_some_and(|code| code != 0 && code != NOT_RUNNING) && !self.errors.is_empty()
    }

    /// Prints what the CLI printed, and gives the exit code that stands for its own.
    fn pass_on(&self, errors: &mut impl Write) -> i32 {
        let _ = io::stdout().write_all(&self.output);
        let _ = errors.write_all(&self.errors);
        REFUSED + self.code.filter(|code| (1..10).contains(code)).unwrap_or(1)
    }
}

/// Keeps a report, made at `at` (ms since 1970).
fn keep_in_time(folder: PathBuf, report: Report, at: u64, input: Input) -> i32 {
    let (say, hear) = mpsc::channel();
    let worker = std::thread::Builder::new().spawn(move || {
        let end = keep(&folder, report, at, input, &say);
        let _ = say.send(Step::End(end));
    });
    if worker.is_err() {
        return NOT_RUNNING;
    }
    // What a step that takes too long, or a panic, comes to.
    let (mut limit, mut otherwise) = (KEEP_LIMIT, NOT_RUNNING);
    loop {
        match hear.recv_timeout(limit) {
            Ok(Step::Kept) => (limit, otherwise) = (TAKE_LIMIT, DONE),
            Ok(Step::End(code)) => return code,
            Err(RecvTimeoutError::Timeout | RecvTimeoutError::Disconnected) => return otherwise,
        }
    }
}

/// The report that these arguments of the CLI make for the session itself; none for everything else,
/// also for what the CLI would refuse: it says so itself.
fn report_of(args: &[String], own: &str) -> Option<Report> {
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    if own.is_empty() || own.len() > 64 || !own.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte)) {
        return None;
    }
    let mut rest = match &args[..] {
        ["bar", "report"] => return Some(Report::Bar),
        ["status", "set", rest @ ..] => rest,
        _ => return None,
    };
    let (mut words, mut message, mut is_hook) = (Vec::new(), None, false);
    while let [arg, after @ ..] = rest {
        rest = after;
        if *arg == "--hook" && !is_hook {
            is_hook = true;
        } else if *arg == "--msg" && message.is_none() {
            let [value, after @ ..] = rest else { return None };
            (message, rest) = (Some(*value), after);
        } else if let (Some(value), None) = (arg.strip_prefix("--msg="), message) {
            message = Some(value);
        } else if arg.starts_with('-') {
            return None;
        } else {
            words.push(*arg);
        }
    }
    match words[..] {
        [session, state] if session == own && STATES.contains(&state) => {
            Some(Report::Status { state: state.into(), message: message.map(|text| cut(text, MAX_MESSAGE)), is_hook })
        }
        _ => None,
    }
}

fn keep(folder: &Path, report: Report, at: u64, input: Input, say: &Sender<Step>) -> i32 {
    let session = variable("MINDAL_SESSION_ID").unwrap_or_default();
    let is_plain = matches!(report, Report::Status { is_hook: false, .. });
    // Such a report carries the variables of whatever started Claude's supervisor.
    let is_background = !is_plain && variable("CLAUDE_JOB_DIR").is_some();
    let hosts = folder.join("hosts");
    if !(host_lives(&hosts.join(format!("{session}.json"))) || is_background && any_host_lives(&hosts)) {
        return NOT_RUNNING;
    }
    let parents = std::thread::spawn(move || if is_plain { None } else { parents() });
    let (kind, mut kept) = match record(report, is_background, input) {
        Ok(record) => record,
        Err(code) => return code,
    };
    kept["session"] = json!(session);
    kept["at"] = json!(at);
    kept["env"] = environment(|name| std::env::var_os(name).map(|value| value.to_string_lossy().into_owned()));
    kept["cwd"] = json!(std::env::current_dir().ok().map(|path| path.to_string_lossy().into_owned()).filter(|path| path.len() <= MAX_VALUE));
    kept["parents"] = json!(parents.join().ok().flatten());
    let name = if is_background { BACKGROUND } else { &session };
    if store(&hosts.join(format!("{name}.reports")), kind, &kept).is_err() {
        return NOT_RUNNING;
    }
    let _ = say.send(Step::Kept);
    // One that was opened meanwhile, or whose CLI could not report, may have read the folder already.
    if let Some(address) = open_address(folder) {
        let _ = tell(&address, name);
    }
    DONE
}

/// The kind of a report and what is written of its arguments and its stdin, or the exit code when
/// there is nothing to write.
fn record(report: Report, is_background: bool, input: Input) -> Result<(&'static str, Value), i32> {
    match report {
        Report::Status { state, message, is_hook } => {
            let mut input = if is_hook { input.fields(HOOK_INPUT_LIMIT).ok() } else { None };
            // Only its JSON says which session it is about.
            if is_background && input.is_none() {
                return Err(NOT_RUNNING);
            }
            if let Some(Value::Object(fields)) = &mut input {
                fields.retain(|name, value| name != TRANSCRIPT || value.is_null());
            }
            Ok(("status", json!({ "kind": "status", "state": state, "msg": message, "hook": is_hook, "input": input })))
        }
        Report::Bar => match input.fields(BAR_INPUT_LIMIT) {
            Ok(input) => Ok(("bar", json!({ "kind": "bar", "input": input }))),
            // The CLI says what is wrong; it would wait for the rest of a half one, though.
            Err(has_ended) => Err(if has_ended { GO_ON } else { NOT_RUNNING }),
        },
    }
}

/// The fields of a JSON object at these paths, if they are simple values. The others are passed over
/// without being held or checked: they may be long, deep, or hold what `JSON.parse` takes and this
/// parser does not (half a surrogate pair, a number that is too big).
fn reduced<'de>(json: &mut Deserializer<impl serde_json::de::Read<'de>>, paths: &[&[&str]]) -> serde_json::Result<Value> {
    json.deserialize_map(Fields(paths))
}

struct Fields<'a>(&'a [&'a [&'a str]]);

impl<'de> Visitor<'de> for Fields<'_> {
    type Value = Value;

    fn expecting(&self, to: &mut fmt::Formatter) -> fmt::Result {
        to.write_str("an object")
    }

    fn visit_map<A: MapAccess<'de>>(self, mut object: A) -> Result<Value, A::Error> {
        let mut kept = Map::new();
        while let Some(Text(name)) = object.next_key()? {
            let below: Vec<&[&str]> = self.0.iter().filter(|path| path.first() == Some(&name.as_str())).map(|path| &path[1..]).collect();
            if below.is_empty() {
                object.next_value::<IgnoredAny>()?;
                continue;
            }
            // Of two with one name the last counts.
            match simple(object.next_value::<Box<RawValue>>()?.get(), &below) {
                Some(value) => kept.insert(name, value),
                None => kept.remove(&name),
            };
        }
        Ok(Value::Object(kept))
    }
}

/// What is kept of the value of a field: `below` are the paths from there on, an empty one is the field itself.
fn simple(json: &str, below: &[&[&str]]) -> Option<Value> {
    let is_field = below.iter().any(|path| path.is_empty());
    match json.as_bytes().first()? {
        b'{' if below.iter().any(|path| !path.is_empty()) => reduced(&mut Deserializer::from_str(json), below).ok(),
        b'{' | b'[' => None,
        b'"' if is_field => serde_json::from_str(json).ok().map(|Text(text)| json!(cut(&text, MAX_FIELD))),
        _ if is_field => serde_json::from_str(json).ok(),
        _ => None,
    }
}

/// A string in which half a surrogate pair becomes U+FFFD, in place of being refused.
struct Text(String);

impl<'de> Deserialize<'de> for Text {
    fn deserialize<D: serde::Deserializer<'de>>(json: D) -> Result<Self, D::Error> {
        struct Bytes;
        impl Visitor<'_> for Bytes {
            type Value = Text;

            fn expecting(&self, to: &mut fmt::Formatter) -> fmt::Result {
                to.write_str("a string")
            }

            fn visit_bytes<E: Error>(self, bytes: &[u8]) -> Result<Text, E> {
                Ok(Text(String::from_utf8_lossy(bytes).into_owned()))
            }
        }
        json.deserialize_bytes(Bytes)
    }
}

fn environment(read: impl Fn(&str) -> Option<String>) -> Value {
    let kept = VARIABLES.iter().filter_map(|name| Some((*name, read(name)?))).filter(|(_, value)| value.len() <= MAX_VALUE);
    let secrets = SECRETS.iter().filter(|name| read(name).is_some_and(|value| !value.trim().is_empty()));
    let secrets = secrets.map(|name| (*name, "set".to_owned()));
    Value::Object(kept.chain(secrets).map(|(name, value)| (name.to_owned(), json!(value))).collect())
}

fn cut(text: &str, length: usize) -> String {
    text.chars().take(length).collect()
}

fn variable(name: &str) -> Option<String> {
    std::env::var_os(name).map(|value| value.to_string_lossy().into_owned()).filter(|value| !value.is_empty())
}

/// The JSON object of a report on stdin, which is read as it comes. A CLI gets every byte of it, and
/// may stop reading or end.
struct Input(Receiver<Option<Value>>);

impl Input {
    /// Reads nothing for a plain status, which has no input: stdin is the business of others.
    fn read(report: &Report, cli: Option<ChildStdin>) -> Self {
        let (say, hear) = mpsc::channel();
        let paths = match report {
            Report::Status { is_hook: true, .. } => HOOK_FIELDS,
            Report::Bar => BAR_FIELDS,
            Report::Status { .. } => return Self(hear),
        };
        std::thread::spawn(move || {
            if io::stdin().is_terminal() {
                return;
            }
            let mut stdin = Passing(cli);
            let mut json = Deserializer::from_reader(BufReader::with_capacity(64 << 10, (&mut stdin).take(MAX_INPUT)));
            let is_whole = match reduced(&mut json, paths) {
                Ok(fields) => say.send(Some(fields)).is_ok() && json.end().is_ok(),
                Err(_) => false,
            };
            drop(json);
            let _ = io::copy(&mut stdin, &mut io::sink());
            if !is_whole {
                let _ = say.send(None);
            }
        });
        Self(hear)
    }

    /// The fields of the object, which need not end stdin, once it is there, for at most this time. When there is none: whether
    /// stdin has ended.
    fn fields(self, limit: Duration) -> Result<Value, bool> {
        let end = Instant::now() + limit;
        let mut found = None;
        loop {
            match self.0.recv_timeout(end.saturating_duration_since(Instant::now())) {
                Ok(Some(fields)) => found = Some(fields),
                Ok(None) => return Err(true),
                Err(error) => return found.ok_or(error == RecvTimeoutError::Disconnected),
            }
        }
    }
}

/// Stdin, of which the CLI gets what is read.
struct Passing(Option<ChildStdin>);

impl Read for Passing {
    fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
        let count = io::stdin().read(bytes)?;
        if count == 0 || self.0.as_mut().is_some_and(|cli| cli.write_all(&bytes[..count]).is_err()) {
            self.0 = None;
        }
        Ok(count)
    }
}

/// Writes a report into its folder, one file for each: two that come at once never meet, and one that
/// was not finished is never read. The names give the order.
fn store(folder: &Path, kind: &str, report: &Value) -> io::Result<()> {
    let content = serde_json::to_vec(report)?;
    // Mindal, when it is opened meanwhile, removes the folder.
    for _ in 0..3 {
        private_folder(folder)?;
        let kept = kept_files(folder)?;
        let number = kept.last().map_or(0, |last| last.number) + 1;
        let target = folder.join(format!("{number:08}-{kind}-{}.json", std::process::id()));
        match Replacement::write(&target, &content).and_then(Replacement::put) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            result => result?,
        }
        for old in superseded(&kept, kind, report) {
            let _ = std::fs::remove_file(old);
        }
        return Ok(());
    }
    Err(io::ErrorKind::NotFound.into())
}

struct Kept {
    number: u64,
    kind: String,
    path: PathBuf,
}

/// The reports in a folder, in order. What an interrupted one left long ago is removed.
fn kept_files(folder: &Path) -> io::Result<Vec<Kept>> {
    let mut kept = Vec::new();
    for entry in std::fs::read_dir(folder)?.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.ends_with(".tmp") {
            let age = entry.metadata().and_then(|found| found.modified()).ok().and_then(|time| time.elapsed().ok());
            if age.is_some_and(|age| age > Duration::from_secs(60)) {
                let _ = std::fs::remove_file(entry.path());
            }
        }
        let mut parts = name.splitn(3, '-');
        if let (Some(Ok(number)), Some(kind @ ("status" | "bar"))) = (parts.next().map(str::parse), parts.next()) {
            // An unfinished one counts for the number only.
            let kind = if name.ends_with(".json") { kind } else { "" };
            kept.push(Kept { number, kind: kind.into(), path: entry.path() });
        }
    }
    kept.sort_by(|one, other| (one.number, &one.path).cmp(&(other.number, &other.path)));
    Ok(kept)
}

/// The files that a new report makes needless: the same status right before it (an agent reports
/// `working` after every step), older bars of the same Claude session, and the oldest ones when
/// there are too many.
fn superseded<'a>(kept: &'a [Kept], kind: &str, report: &Value) -> Vec<&'a Path> {
    let same: Vec<&Path> = kept.iter().filter(|one| one.kind == kind).map(|one| one.path.as_path()).collect();
    let read = |path: &Path| std::fs::read(path).ok().and_then(|text| serde_json::from_slice::<Value>(&text).ok());
    let mut needless: Vec<&Path> = if kind == "bar" {
        let session = report["input"].get("session_id");
        same.iter().copied().filter(|path| read(path).is_some_and(|old| old["input"].get("session_id") == session)).collect()
    } else {
        same.last().copied().into_iter().filter(|path| read(path).is_some_and(|old| essence(&old) == essence(report))).collect()
    };
    let most = if kind == "bar" { MAX_BARS } else { MAX_STATUSES };
    let left: Vec<&Path> = same.into_iter().filter(|path| !needless.contains(path)).collect();
    needless.extend(&left[..(left.len() + 1).saturating_sub(most)]);
    needless
}

/// What two equal reports have in common: not their time, nor the PIDs of the programs above them.
/// Which programs those are counts: a report of an agent inside another one is dropped later.
fn essence(report: &Value) -> Value {
    let mut essence = report.clone();
    essence["at"] = Value::Null;
    if let Some(parents) = essence.get_mut("parents").and_then(Value::as_object_mut) {
        parents.remove("start");
        for parent in parents.get_mut("processes").and_then(Value::as_array_mut).into_iter().flatten() {
            parent["pid"] = Value::Null;
            parent["ppid"] = Value::Null;
        }
    }
    essence
}

/// Whether the program that runs the CLI is there, which the shim names (`MINDAL_RUNTIME`). While a new version starts,
/// the shim is still the one before, whose program may be gone: the mounted image of an AppImage.
fn has_cli() -> bool {
    variable("MINDAL_RUNTIME").is_none_or(|path| Path::new(&path).exists())
}

/// The address at which Mindal answers, looked for as the CLI does it.
fn open_address(folder: &Path) -> Option<String> {
    let from_file = || Some(std::fs::read_to_string(folder.join("socket-path")).ok()?.trim().to_owned());
    variable("MINDAL_SOCKET").into_iter().chain(from_file()).find(|address| !address.is_empty() && system::is_open(address))
}

fn host_lives(file: &Path) -> bool {
    let read = || serde_json::from_slice::<Value>(&std::fs::read(file).ok()?).ok();
    read().is_some_and(|host| host["socket"].as_str().is_some_and(system::is_open))
}

fn any_host_lives(hosts: &Path) -> bool {
    let files = std::fs::read_dir(hosts).into_iter().flatten().flatten().map(|entry| entry.path());
    files.filter(|path| path.extension().is_some_and(|end| end == "json")).any(|path| host_lives(&path))
}

/// Asks Mindal to read a folder of reports, and waits until it has.
fn tell(address: &str, name: &str) -> io::Result<()> {
    let mut stream = system::connect(address)?;
    writeln!(stream, "{}", json!({ "id": 1, "method": "app.takeReports", "params": { "name": name } }))?;
    BufReader::new(stream).read_line(&mut String::new()).map(|_| ())
}

#[cfg(unix)]
mod system {
    use std::fs::File;
    use std::io;
    use std::os::fd::FromRawFd;
    use std::os::unix::net::UnixStream;

    /// Where the shim wants the CLI's errors: descriptor 3, as stderr also gets what the shell and a
    /// broken `mindal-host` say. To be called before anything is opened, which would get that number.
    pub fn errors() -> Box<dyn io::Write> {
        // SAFETY: a plain system call; when the descriptor is there, nothing else in this process uses it.
        if unsafe { libc::fcntl(3, libc::F_SETFD, libc::FD_CLOEXEC) } == 0 {
            return Box::new(unsafe { File::from_raw_fd(3) });
        }
        Box::new(io::stderr())
    }

    pub fn connect(address: &str) -> io::Result<UnixStream> {
        UnixStream::connect(address)
    }

    /// Whether anybody listens there. An error that says something else counts as yes: the CLI finds out.
    pub fn is_open(address: &str) -> bool {
        connect(address).map_or_else(
            |error| ![libc::ENOENT, libc::ECONNREFUSED, libc::ENOTSOCK, libc::ENOTDIR].map(Some).contains(&error.raw_os_error()),
            |_| true,
        )
    }
}

#[cfg(windows)]
mod system {
    use crate::win::{check, wide};
    use std::fs::{File, OpenOptions};
    use std::io::{self, Write};
    use std::os::windows::io::IntoRawHandle;
    use windows_sys::Win32::Foundation::{ERROR_BAD_PATHNAME, ERROR_FILE_NOT_FOUND, ERROR_INVALID_NAME, ERROR_PATH_NOT_FOUND};
    use windows_sys::Win32::Storage::FileSystem::{GetFileType, FILE_TYPE_UNKNOWN};
    use windows_sys::Win32::System::Console::{AttachConsole, GetStdHandle, SetStdHandle, ATTACH_PARENT_PROCESS, STD_ERROR_HANDLE};
    use windows_sys::Win32::System::Pipes::WaitNamedPipeW;

    pub fn errors() -> Box<dyn Write> {
        Box::new(Errors)
    }

    /// Stderr. This program has no console of its own, and where nothing else was given for stderr, it is
    /// that of the shim.
    struct Errors;

    impl Write for Errors {
        fn write(&mut self, text: &[u8]) -> io::Result<usize> {
            if text.is_empty() {
                return Ok(0);
            }
            // SAFETY: calls without conditions; the new handle stays open.
            unsafe {
                // `AttachConsole` puts the console in the place of what cmd.exe has given.
                let given = GetStdHandle(STD_ERROR_HANDLE);
                let is_there = GetFileType(given) != FILE_TYPE_UNKNOWN;
                AttachConsole(ATTACH_PARENT_PROCESS);
                if is_there {
                    SetStdHandle(STD_ERROR_HANDLE, given);
                } else {
                    let console = OpenOptions::new().read(true).write(true).open("CONOUT$")?;
                    SetStdHandle(STD_ERROR_HANDLE, console.into_raw_handle());
                }
            }
            io::stderr().write(text)
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    pub fn connect(address: &str) -> io::Result<File> {
        OpenOptions::new().read(true).write(true).open(address)
    }

    /// Whether the pipe is there, without connecting to it.
    pub fn is_open(address: &str) -> bool {
        const GONE: [u32; 4] = [ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND, ERROR_INVALID_NAME, ERROR_BAD_PATHNAME];
        // SAFETY: the name ends with a zero.
        let found = check(unsafe { WaitNamedPipeW(wide(address).as_ptr(), 1) });
        !found.is_err_and(|error| error.raw_os_error().is_some_and(|code| GONE.contains(&(code as u32))))
    }
}

/// The programs above the shim up to the session's own, from the inside out, for the check whether
/// the report comes from an agent inside another one. None when they cannot be read, and on Windows,
/// where the CLI does not check that.
#[cfg(windows)]
fn parents() -> Option<Value> {
    None
}

#[cfg(unix)]
fn parents() -> Option<Value> {
    // Linux cuts `comm` off; the CLI reads the same columns.
    let column = if cfg!(target_os = "macos") { "comm" } else { "args" };
    // SAFETY: the call has no conditions.
    let shim = unsafe { libc::getppid() } as u32;
    let app = variable("MINDAL_APP_PID").and_then(|pid| pid.parse().ok());
    let table = processes(column)?;
    let start = table.get(&shim)?.0;
    let above = above(&table, start, app);
    let lines = if column == "comm" && above.iter().any(|(_, _, command)| is_runtime(command)) { processes("args") } else { None };
    let parents = above.into_iter().map(|(pid, ppid, command)| {
        if column == "args" {
            return json!({ "pid": pid, "ppid": ppid, "command": program_and_agent(&command) });
        }
        let args = lines.as_ref().and_then(|lines| lines.get(&pid)).filter(|_| is_runtime(&command));
        json!({ "pid": pid, "ppid": ppid, "command": command, "args": args.map(|(_, line)| program_and_agent(line)) })
    });
    Some(json!({ "start": start, "processes": parents.collect::<Vec<_>>() }))
}

#[cfg(unix)]
type Processes = std::collections::HashMap<u32, (u32, String)>;

#[cfg(unix)]
fn processes(column: &str) -> Option<Processes> {
    use std::process::{Command, Stdio};
    const LIMIT: Duration = Duration::from_secs(2);
    let mut ps = Command::new("ps")
        .args(["-A", "-ww", "-o", &format!("pid=,ppid=,{column}=")])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::piped())
        .spawn()
        .ok()?;
    let mut output = ps.stdout.take()?;
    let (say, hear) = mpsc::channel();
    std::thread::spawn(move || {
        let mut table = Vec::new();
        let _ = say.send(output.read_to_end(&mut table).map(|_| table));
    });
    let table = hear.recv_timeout(LIMIT);
    if table.is_err() {
        let _ = ps.kill();
    }
    let is_whole = ps.wait().is_ok_and(|status| status.success());
    let table = table.ok()?.ok().filter(|_| is_whole)?;
    Some(parse_processes(&String::from_utf8_lossy(&table)))
}

#[cfg(unix)]
fn parse_processes(table: &str) -> Processes {
    let line = |line: &str| {
        let (pid, rest) = line.trim().split_once(char::is_whitespace)?;
        let (ppid, command) = rest.trim_start().split_once(char::is_whitespace)?;
        Some((pid.parse().ok()?, (ppid.parse().ok()?, command.trim().to_owned())))
    };
    table.lines().filter_map(line).collect()
}

/// The processes from `pid` up to the child of `app` or to the first process.
#[cfg(unix)]
fn above(table: &Processes, mut pid: u32, app: Option<u32>) -> Vec<(u32, u32, String)> {
    let mut found = Vec::new();
    while let Some((ppid, command)) = table.get(&pid).filter(|_| pid > 1 && Some(pid) != app && found.len() < 512) {
        found.push((pid, *ppid, command.clone()));
        pid = *ppid;
    }
    found
}

#[cfg(unix)]
fn is_runtime(command: &str) -> bool {
    ["node", "nodejs", "bun"].contains(&command.rsplit('/').next().unwrap_or_default())
}

/// The program of a command line, and of the script of a JavaScript runtime only the end by which
/// `hook-guard.ts` knows an agent: the rest may hold prompts and keys, and what stands in the place of
/// the script may be code (`node -e`).
#[cfg(unix)]
fn program_and_agent(line: &str) -> String {
    const AGENTS: [&str; 4] = ["claude", "codex", "@anthropic-ai/claude-code/cli.js", "@openai/codex/bin/codex.js"];
    let mut words = line.split_whitespace();
    let program = words.next().unwrap_or_default();
    let script = words.find(|word| !word.starts_with('-')).filter(|_| is_runtime(program)).unwrap_or_default();
    let agent = AGENTS.iter().find(|agent| script.strip_suffix(*agent).is_some_and(|before| before.is_empty() || before.ends_with('/')));
    agent.map_or_else(|| program.to_owned(), |agent| format!("{program} {agent}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};

    #[test]
    fn a_cli_that_says_why_it_failed_has_refused_the_report() {
        let answer = |code, errors: &str| Answer { code, output: Vec::new(), errors: errors.into() };
        assert!([1, 2, 3].map(Some).iter().all(|code| answer(*code, "why").is_refusal()));
        // Ended by somebody else, or Mindal was gone.
        assert!([None, Some(-1), Some(1), Some(137)].iter().all(|code| !answer(*code, "").is_refusal()));
        assert!(!answer(Some(NOT_RUNNING), "not running").is_refusal());
        let mut said = Vec::new();
        assert_eq!([Some(2), Some(137), None].map(|code| answer(code, "why").pass_on(&mut said)), [102, 101, 101]);
        assert_eq!(said, b"whywhywhy");
    }

    fn parsed(line: &str) -> Option<Report> {
        report_of(&line.split(' ').map(str::to_owned).collect::<Vec<_>>(), "s_a1")
    }

    fn status(state: &str, message: Option<&str>, is_hook: bool) -> Option<Report> {
        Some(Report::Status { state: state.into(), message: message.map(str::to_owned), is_hook })
    }

    #[test]
    fn only_reports_of_the_session_itself_are_kept() {
        assert_eq!(parsed("bar report"), Some(Report::Bar));
        assert_eq!(parsed("status set s_a1 done"), status("done", None, false));
        assert_eq!(parsed("status set s_a1 working --hook"), status("working", None, true));
        assert_eq!(parsed("status set --hook s_a1 idle --msg=a=b"), status("idle", Some("a=b"), true));
        assert_eq!(parsed("status set s_a1 --msg --hook blocked"), status("blocked", Some("--hook"), false));
        for other in [
            "status set s_b2 done",
            "status set s_a1 finished",
            "status set s_a1",
            "status set s_a1 done more",
            "status set s_a1 done --json",
            "status set s_a1 done --workspace W",
            "status set s_a1 done --msg",
            "status set s_a1 done --msg a --msg b",
            "status set s_a1 done --hook --hook",
            "status set s_a1 done -h",
            "status set -- s_a1 done",
            "status",
            "bar report --json",
            "bar clear s_a1",
            "bar set s_a1 --items []",
            "session list",
        ] {
            assert_eq!(parsed(other), None, "{other}");
        }
        assert_eq!(report_of(&["bar".into(), "report".into()], ""), None);
        assert_eq!(report_of(&["bar".into(), "report".into()], "../a"), None);
    }

    fn fields(json: &str, paths: &[&[&str]]) -> Option<Value> {
        let streamed = reduced(&mut Deserializer::from_reader(json.as_bytes()), paths).ok();
        assert_eq!(reduced(&mut Deserializer::from_str(json), paths).ok(), streamed);
        streamed
    }

    #[test]
    fn a_json_is_reduced_to_the_fields_of_the_report() {
        let hook = json!({ "session_id": "id", "reason": 5, "prompt": "secret", "tool_response": { "session_id": "secret" }, "hook_event_name": ["secret"] });
        assert_eq!(fields(&hook.to_string(), HOOK_FIELDS), Some(json!({ "session_id": "id", "reason": 5 })));
        let bar = json!({
            "session_id": "x".repeat(300),
            "cwd": "/secret",
            "rate_limits": { "five_hour": { "used_percentage": 1.5, "resets_at": 7, "more": 1 }, "seven_day": null },
            "model": { "id": "m", "display_name": { "secret": 1 } },
            "cost": "secret",
            "effort": {},
        });
        let kept = json!({
            "session_id": "x".repeat(200),
            "rate_limits": { "five_hour": { "used_percentage": 1.5, "resets_at": 7 } },
            "model": { "id": "m" },
            "effort": {},
        });
        assert_eq!(fields(&bar.to_string(), BAR_FIELDS), Some(kept));
        assert_eq!(fields(r#"{"session_id":"a","reason":"b","session_id":"c","reason":[]}"#, HOOK_FIELDS), Some(json!({ "session_id": "c" })));
        for other in ["", "[1]", "5", "{", r#"{"session_id":"a""#, r#"{"a":[}"#, r#"{"a":01}"#] {
            assert_eq!(fields(other, HOOK_FIELDS), None, "{other}");
        }
    }

    #[test]
    fn a_json_may_hold_what_another_parser_refuses() {
        let deep = format!("{}{}", "[".repeat(5000), "]".repeat(5000));
        for odd in [r#""cut \ud83d""#, r#""\udc00\ud83d""#, "1e999", &deep, r#"{"cut \ud83d":{}}"#] {
            let hook = format!(r#"{{"session_id":"id","a":{odd},"cut \ud83d":{odd},"reason":{odd},"transcript_path":null}}"#);
            let mut kept = fields(&hook, HOOK_FIELDS).unwrap();
            let reason = kept.as_object_mut().unwrap().remove("reason");
            assert_eq!(kept, json!({ "session_id": "id", "transcript_path": null }));
            assert_eq!(reason.is_some(), odd.starts_with('"'), "{odd}");
        }
        assert_eq!(fields(r#"{"reason":"cut \ud83d"}"#, HOOK_FIELDS).unwrap()["reason"].as_str().unwrap().trim_end_matches('\u{fffd}'), "cut ");
    }

    #[test]
    fn of_the_environment_only_known_names_are_kept_and_no_secret() {
        let kept = environment(|name| match name {
            "HOME" => Some("/home/me".into()),
            "MINDAL_RUN_ID" => Some("r1".into()),
            "CLAUDE_CONFIG_DIR" => Some("x".repeat(MAX_VALUE + 1)),
            "ANTHROPIC_API_KEY" => Some("sk-secret".into()),
            "ANTHROPIC_AUTH_TOKEN" => Some(" ".into()),
            _ => None,
        });
        assert_eq!(kept, json!({ "HOME": "/home/me", "MINDAL_RUN_ID": "r1", "ANTHROPIC_API_KEY": "set" }));
    }

    #[cfg(unix)]
    #[test]
    fn the_programs_above_a_report_are_kept_without_their_arguments() {
        let table = parse_processes("  1 0 /sbin/init\n 50 1 host s_a1\n 60 50 /bin/zsh -l\n 70 60 claude --append secret\n 80 70 /bin/sh -c secret\n 90 80 /bin/sh shim\n");
        let pids = |app| above(&table, 80, app).iter().map(|(pid, ..)| *pid).collect::<Vec<_>>();
        assert_eq!(pids(Some(50)), [80, 70, 60]);
        assert_eq!(pids(None), [80, 70, 60, 50]);
        assert!(above(&table, 99, None).is_empty());
        assert_eq!(program_and_agent("claude --append secret"), "claude");
        assert_eq!(program_and_agent("/usr/bin/node --flag /x/@anthropic-ai/claude-code/cli.js -p secret"), "/usr/bin/node @anthropic-ai/claude-code/cli.js");
        assert_eq!(program_and_agent("node server.js --key secret"), "node");
        assert_eq!(program_and_agent("/bin/sh /x/claude secret"), "/bin/sh");
        assert_eq!(program_and_agent("node /me/bin/claude -p secret"), "node claude");
        assert_eq!(program_and_agent("node codex"), "node codex");
        assert_eq!(program_and_agent("node /x/@openai/codex/bin/codex.js exec secret"), "node @openai/codex/bin/codex.js");
        for code in ["claude={key:'secret'};", "'secret';codex()", "/x/not-claude", "/x/claude/secret.js", "secret/cli.js"] {
            assert_eq!(program_and_agent(&format!("node -e {code}")), "node", "{code}");
        }
        assert_eq!(program_and_agent("node -e x='secret'/claude"), "node claude");
    }

    /// Stores reports in a folder of its own and gives what is left in it.
    fn stored(reports: &[(&str, Value)]) -> Vec<Value> {
        static COUNT: AtomicU32 = AtomicU32::new(0);
        let folder = std::env::temp_dir().join(format!("mk-{}-{}", std::process::id(), COUNT.fetch_add(1, Ordering::Relaxed)));
        for (kind, report) in reports {
            store(&folder, kind, report).unwrap();
        }
        #[cfg(unix)]
        for path in kept_files(&folder).unwrap().iter().map(|one| one.path.as_path()).chain([folder.as_path()]) {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(path).unwrap().permissions().mode() & 0o077, 0);
        }
        let left = kept_files(&folder).unwrap().iter().map(|one| serde_json::from_slice(&std::fs::read(&one.path).unwrap()).unwrap()).collect();
        std::fs::remove_dir_all(&folder).unwrap();
        left
    }

    fn working(at: u32, above: &[&str]) -> (&'static str, Value) {
        let parents: Vec<Value> = above.iter().map(|command| json!({ "pid": at, "ppid": at + 1, "command": command })).collect();
        ("status", json!({ "state": "working", "at": at, "parents": { "start": at, "processes": parents } }))
    }

    #[test]
    fn a_status_takes_the_place_of_an_equal_one_right_before_it() {
        let done = ("status", json!({ "state": "done", "at": 3 }));
        let left = stored(&[working(1, &["claude"]), working(2, &["claude"]), done.clone(), working(4, &["claude"]), working(5, &["claude", "claude"]), working(6, &["claude"])]);
        assert_eq!(left.iter().map(|report| report["at"].as_u64().unwrap()).collect::<Vec<_>>(), [2, 3, 4, 5, 6]);
    }

    #[test]
    fn of_the_bars_of_a_claude_session_the_last_one_is_kept() {
        let bar = |at: u32, session: &str| ("bar", json!({ "at": at, "input": { "session_id": session } }));
        let left = stored(&[bar(1, "a"), bar(2, "b"), working(3, &[]), bar(4, "a")]);
        assert_eq!(left.iter().map(|report| report["at"].as_u64().unwrap()).collect::<Vec<_>>(), [2, 3, 4]);
    }

    #[test]
    fn the_oldest_reports_go_when_there_are_too_many() {
        let report = |at: usize| ("status", json!({ "state": "working", "msg": at, "at": at }));
        let left = stored(&(1..=MAX_STATUSES + 3).map(report).collect::<Vec<_>>());
        assert_eq!((left.len(), &left[0]["at"]), (MAX_STATUSES, &json!(4)));
    }

    #[test]
    fn unfinished_files_are_no_reports() {
        let folder = std::env::temp_dir().join(format!("mk-{}-unfinished", std::process::id()));
        store(&folder, "status", &json!({})).unwrap();
        std::fs::write(folder.join("00000007-status-1.json.1-0.tmp"), "{").unwrap();
        std::fs::write(folder.join("other"), "").unwrap();
        store(&folder, "bar", &json!({})).unwrap();
        let kept: Vec<(u64, String)> = kept_files(&folder).unwrap().into_iter().map(|one| (one.number, one.kind)).collect();
        std::fs::remove_dir_all(&folder).unwrap();
        assert_eq!(kept, [(1, "status".into()), (7, String::new()), (8, "bar".into())]);
    }
}
