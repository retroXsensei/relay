//! Finds, starts and stops the Node daemon. All Relay logic lives there; this only keeps it running.
use serde_json::{json, Value};
use std::{
    env, fs,
    io::{BufRead, BufReader, Read, Seek, SeekFrom},
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::Mutex,
    thread::sleep,
    time::{Duration, Instant},
};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const PROBE: Duration = Duration::from_millis(500);
const START_LIMIT: Duration = Duration::from_secs(10);
/// Longer than the start: the daemon first aborts running agents and saves the queue.
const STOP_LIMIT: Duration = Duration::from_secs(20);

pub struct Daemon {
    pub url: String,
    agent: ureq::Agent,
    /// Set when this app started the daemon, not when it found one running.
    child: Mutex<Option<Child>>,
}

impl Daemon {
    pub fn new() -> Self {
        let port = env::var("RELAY_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(4321_u16);
        // No proxy: with HTTP_PROXY set, requests to this computer would leave it.
        let agent = ureq::Agent::config_builder().proxy(None).max_redirects(0).timeout_connect(Some(PROBE)).build().into();
        Self { url: format!("http://127.0.0.1:{port}"), agent, child: Mutex::new(None) }
    }

    fn healthy(&self) -> bool {
        let get = || -> Option<Value> {
            let mut res = self.agent.get(format!("{}/api/health", self.url)).config().timeout_global(Some(PROBE)).build().call().ok()?;
            serde_json::from_str(&res.body_mut().read_to_string().ok()?).ok()
        };
        get().is_some_and(|health| health["app"] == "relay")
    }

    pub fn post(&self, path: &str) -> bool {
        self.agent.post(format!("{}{path}", self.url)).config().timeout_global(Some(Duration::from_secs(5))).build().content_type("application/json").send("{}").is_ok()
    }

    /// Calls `on_event` with the name and data of every event, until the connection ends.
    pub fn listen(&self, topics: &str, mut on_event: impl FnMut(&str, &Value)) {
        let Ok(res) = self.agent.get(format!("{}/api/events?topics={topics}", self.url)).call() else { return };
        let mut name = String::new();
        for line in BufReader::new(res.into_body().into_reader()).lines() {
            let Ok(line) = line else { return };
            if let Some(event) = line.strip_prefix("event: ") {
                name = event.to_owned();
            } else if let Some(data) = line.strip_prefix("data: ").and_then(|d| serde_json::from_str(d).ok()) {
                on_event(&name, &data);
            }
        }
    }

    /// Attaches to a running daemon, or starts one and waits until it answers.
    pub fn ensure(&self) -> Result<(), String> {
        let mut child = self.child.lock().unwrap(); // one start at a time
        if self.healthy() {
            return Ok(());
        }
        let root = find_root().ok_or("The Relay folder was not found.\n\nSet RELAY_HOME to the folder that contains server\\index.mjs.")?;
        let file = root.join("logs").join("desktop-daemon.log");
        let open = || {
            fs::create_dir_all(root.join("logs"))?;
            fs::OpenOptions::new().create(true).append(true).open(&file)
        };
        let log = open().map_err(|e| format!("Relay cannot write to {}.\n\n{e}", file.display()))?;
        let start = log.metadata().map_or(0, |m| m.len());
        let fail = |what: &str| format!("{what}\n\n{}\n\nLog: {}", tail(&file, start), file.display());

        let mut node = Command::new("node")
            .arg(root.join("server").join("index.mjs"))
            .current_dir(&root)
            .stdin(Stdio::null())
            .stdout(log.try_clone().map_err(|e| e.to_string())?)
            .stderr(log)
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("Node.js could not be started. Relay needs Node 22 or newer on your PATH.\n\n{e}"))?;
        let deadline = Instant::now() + START_LIMIT;
        while !self.healthy() {
            if let Ok(Some(status)) = node.try_wait() {
                // It also exits when another Relay got the port first, and then that one is fine.
                return if self.healthy() { Ok(()) } else { Err(fail(&format!("The Relay daemon stopped while starting ({status})."))) };
            }
            if Instant::now() > deadline {
                kill_tree(&mut node);
                return Err(fail("The Relay daemon did not answer within 10 seconds."));
            }
            sleep(Duration::from_millis(100));
        }
        *child = Some(node);
        Ok(())
    }

    /// Asks the daemon to stop, and forces it only if this app started it. False when it is still running.
    pub fn stop(&self) -> bool {
        let mut child = self.child.lock().unwrap();
        self.post("/api/system/shutdown");
        let deadline = Instant::now() + STOP_LIMIT;
        let mut gone = || match child.as_mut() {
            Some(node) => node.try_wait().is_ok_and(|s| s.is_some()) && !self.healthy(),
            None => !self.healthy(),
        };
        while !gone() {
            if Instant::now() > deadline {
                child.as_mut().map(kill_tree);
                return !self.healthy();
            }
            sleep(Duration::from_millis(100));
        }
        true
    }
}

/// Node may have agents running below it, and killing only Node would leave those behind.
fn kill_tree(node: &mut Child) {
    let _ = Command::new("taskkill").args(["/T", "/F", "/PID", &node.id().to_string()]).creation_flags(CREATE_NO_WINDOW).status();
    let _ = node.wait();
}

/// The end of what the daemon wrote during this start.
fn tail(file: &Path, start: u64) -> String {
    let mut bytes = Vec::new();
    if let Ok(mut log) = fs::File::open(file) {
        let _ = log.seek(SeekFrom::Start(start)).and_then(|_| log.read_to_end(&mut bytes));
    }
    let text = String::from_utf8_lossy(&bytes);
    let lines: Vec<_> = text.trim().lines().collect();
    lines[lines.len().saturating_sub(12)..].join("\n")
}

/// `%APPDATA%\Relay`
pub fn data_dir() -> PathBuf {
    PathBuf::from(env::var_os("APPDATA").unwrap_or_default()).join("Relay")
}

fn is_root(dir: &Path) -> bool {
    dir.join("server").join("index.mjs").is_file()
}

/// `RELAY_HOME`, then the folders above the .exe, then where a portable Relay.exe last ran, then where this was built.
fn find_root() -> Option<PathBuf> {
    if let Some(home) = env::var_os("RELAY_HOME").map(PathBuf::from).filter(|dir| is_root(dir)) {
        return Some(home);
    }
    let saved = data_dir().join("desktop.json");
    if let Some(root) = env::current_exe().ok().and_then(|exe| root_above(&exe)) {
        let _ = fs::create_dir_all(data_dir());
        let _ = fs::write(&saved, json!({ "root": root }).to_string()); // an installed Relay.exe is outside the folder and needs this
        return Some(root);
    }
    let saved = fs::read_to_string(saved).ok().and_then(|text| Some(PathBuf::from(serde_json::from_str::<Value>(&text).ok()?["root"].as_str()?)));
    let built = Path::new(env!("CARGO_MANIFEST_DIR")).ancestors().nth(2).map(Path::to_path_buf);
    [saved, built].into_iter().flatten().find(|dir| is_root(dir))
}

fn root_above(exe: &Path) -> Option<PathBuf> {
    exe.ancestors().skip(1).find(|dir| is_root(dir)).map(Path::to_path_buf)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_relay_folder_above_the_exe() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).ancestors().nth(2).unwrap();
        assert_eq!(root_above(&root.join("dist").join("Relay.exe")).as_deref(), Some(root));
        assert_eq!(root_above(Path::new("C:\\Windows\\Relay.exe")), None);
    }

    #[test]
    fn shows_only_the_log_of_this_start() {
        let file = env::temp_dir().join(format!("relay-tail-{}.log", std::process::id()));
        fs::write(&file, "old\nnew 1\nnew 2\n").unwrap();
        assert_eq!(tail(&file, 4), "new 1\nnew 2");
        fs::remove_file(file).unwrap();
    }
}
