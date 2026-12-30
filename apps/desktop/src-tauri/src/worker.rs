use crate::job::ManagedWorker;
use serde::Serialize;
use std::{
    env,
    ffi::OsString,
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    net::{Ipv4Addr, TcpListener, TcpStream},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, RecvTimeoutError, Sender},
        Mutex,
    },
    thread,
    time::{Duration, Instant},
};

const DEFAULT_PORT: u16 = 8787;
const PROBE_TIMEOUT: Duration = Duration::from_millis(400);
const POLL: Duration = Duration::from_millis(200);
const SUSPEND_GAP: Duration = Duration::from_secs(30);
const HEALTH_MISSES: u8 = 3;
const MAX_LOG_BYTES: u64 = 5 * 1024 * 1024;

#[derive(Clone, Copy)]
struct RecoveryPolicy {
    tick: Duration,
    probe_interval: Duration,
    probe_timeout: Duration,
    confirm_timeout: Duration,
    grace: Duration,
    stable_for: Duration,
    backoff: [Duration; 3],
}

const RECOVERY: RecoveryPolicy = RecoveryPolicy {
    tick: Duration::from_secs(4),
    probe_interval: Duration::from_secs(24),
    probe_timeout: Duration::from_secs(2),
    confirm_timeout: Duration::from_secs(6),
    // Uvicorn drains requests and the Worker can spend 30s releasing a GPU
    // lease. An overloaded Worker also needs this time to finish cleanup.
    grace: Duration::from_secs(45),
    stable_for: Duration::from_secs(300),
    backoff: [
        Duration::from_secs(2),
        Duration::from_secs(8),
        Duration::from_secs(30),
    ],
};

// Count actual consecutive probes, never elapsed intervals. After sleep (or a
// long scheduling pause) allow a fresh series of probes before taking action.
struct Watchdog {
    last_tick: Instant,
    next_probe: Instant,
    healthy_since: Option<Instant>,
    misses: u8,
}

impl Watchdog {
    fn new(now: Instant, policy: RecoveryPolicy) -> Self {
        Self {
            last_tick: now,
            next_probe: now + policy.probe_interval,
            healthy_since: Some(now),
            misses: 0,
        }
    }

    fn resumed(&mut self, now: Instant, policy: RecoveryPolicy) -> bool {
        let gap = now.saturating_duration_since(self.last_tick);
        self.last_tick = now;
        if gap < SUSPEND_GAP {
            return false;
        }
        self.misses = 0;
        self.healthy_since = None;
        self.next_probe = now + policy.probe_interval;
        true
    }

    fn observe(&mut self, now: Instant, ok: bool, policy: RecoveryPolicy, retries: &mut usize) {
        self.next_probe = now + policy.probe_interval;
        if ok {
            self.misses = 0;
            if now.duration_since(*self.healthy_since.get_or_insert(now)) >= policy.stable_for {
                *retries = 0;
            }
        } else {
            self.healthy_since = None;
            self.misses = self.misses.saturating_add(1);
        }
    }
}

#[derive(Debug)]
struct Runtime {
    root: PathBuf,
    worker: PathBuf,
    python: PathBuf,
    user_data: Option<PathBuf>,
}

impl Runtime {
    fn repo(root: &Path) -> Option<Self> {
        let root = std::path::absolute(root).ok()?;
        let worker = root.join("apps/worker");
        let python = worker.join(".venv/Scripts/python.exe");
        (worker.join("run.py").is_file() && python.is_file()).then_some(Self {
            root,
            worker,
            python,
            user_data: None,
        })
    }

    fn discover(
        explicit: Option<&Path>,
        exe: Option<&Path>,
        cwd: Option<&Path>,
        resources: Option<&Path>,
        local: Option<&Path>,
        saved: &Path,
    ) -> Option<Self> {
        if let Some(runtime) = explicit
            .into_iter()
            .chain(exe.into_iter().chain(cwd).flat_map(Path::ancestors))
            .find_map(Self::repo)
        {
            if let Some(parent) = saved.parent() {
                if let Err(err) = fs::create_dir_all(parent)
                    .and_then(|_| fs::write(saved, runtime.root.to_string_lossy().as_bytes()))
                {
                    eprintln!("Could not save KeepSpace workspace: {err}");
                }
            }
            return Some(runtime);
        }
        if let (Some(resources), Some(local)) = (resources, local) {
            let root = resources.join("bundle");
            let python = root.join("python/python.exe");
            let worker = root.join("worker");
            if python.is_file() && worker.join("run.py").is_file() {
                return Some(Self {
                    root,
                    worker,
                    python,
                    user_data: Some(local.join("KeepSpace")),
                });
            }
        }
        let contents = fs::read_to_string(saved).ok()?;
        let root = Path::new(contents.trim_start_matches('\u{feff}').trim());
        if !root.is_absolute() {
            return None;
        }
        Self::repo(root)
    }

    fn setting<T>(
        &self,
        key: &str,
        os: Option<&str>,
        parse: impl Fn(&str) -> Option<T>,
    ) -> Option<T> {
        os.and_then(unquote).and_then(&parse).or_else(|| {
            [self.user_data.as_ref().unwrap_or(&self.worker), &self.root]
                .into_iter()
                .find_map(|dir| {
                    let contents = fs::read_to_string(dir.join(".env")).ok()?;
                    contents
                        .trim_start_matches('\u{feff}')
                        .lines()
                        .rev()
                        .find_map(|line| {
                            let (name, value) = line.split_once('=')?;
                            if !name.trim().eq_ignore_ascii_case(key) {
                                return None;
                            }
                            parse(unquote(value)?)
                        })
                })
        })
    }

    fn port(&self, os: Option<&str>) -> u16 {
        self.setting("PORT", os, |s| {
            if s.len() > 5 || !s.bytes().all(|c| c.is_ascii_digit()) {
                return None;
            }
            s.parse::<u16>().ok().filter(|p| *p != 0)
        })
        .unwrap_or(DEFAULT_PORT)
    }

    fn vault(&self, os: Option<&str>) -> PathBuf {
        self.setting("VAULT_DIR", os, |value| {
            let vars = regex::Regex::new(r"\$\{([^{}]+)\}|%([^%]+)%").unwrap();
            let expanded = vars.replace_all(value, |caps: &regex::Captures<'_>| {
                let key = caps.get(1).or_else(|| caps.get(2)).unwrap().as_str();
                env::var(key).unwrap_or_else(|_| caps[0].to_owned())
            });
            if let Some(data) = &self.user_data {
                let path = Path::new(expanded.as_ref());
                if path == Path::new("../../vault") {
                    return Some(data.join("vault"));
                }
                return Some(data.join(path));
            }
            Some(self.worker.join(expanded.as_ref()))
        })
        .unwrap_or_else(|| self.user_data.as_ref().unwrap_or(&self.root).join("vault"))
    }

    fn spawn(&self, port: u16, log: File) -> io::Result<Child> {
        let mut bytes = [0u8; 16];
        getrandom::fill(&mut bytes).map_err(|err| io::Error::other(err.to_string()))?;
        let secret = format!("{:032x}", u128::from_le_bytes(bytes));
        getrandom::fill(&mut bytes).map_err(|err| io::Error::other(err.to_string()))?;
        let progress = ProgressFile(
            env::temp_dir().join(format!("ks-start-{:032x}.txt", u128::from_le_bytes(bytes))),
        );
        let mut vars: Vec<(&str, OsString)> = vec![
            ("KEEPSPACE_STARTUP_PROGRESS", progress.0.clone().into()),
            ("PYTHONUNBUFFERED", "1".into()),
            ("PYTHONIOENCODING", "utf-8".into()),
            ("PYTHONNOUSERSITE", "1".into()),
            ("PYTHONDONTWRITEBYTECODE", "1".into()),
            ("PORT", port.to_string().into()),
            ("KEEPSPACE_SHUTDOWN_SECRET", secret.clone().into()),
        ];
        if let Some(data) = &self.user_data {
            vars.extend([
                ("KEEPSPACE_STANDALONE", "1".into()),
                ("KEEPSPACE_USER_DATA_DIR", data.into()),
                (
                    "KEEPSPACE_DEMO_DIR",
                    self.root.join("samples/demo_scene").into(),
                ),
                ("PYTHONPATH", self.worker.clone().into()),
            ]);
        }
        let process = ManagedWorker::spawn(&self.python, &self.worker, log, &vars)?;
        Ok(Child {
            process,
            progress,
            secret,
            ready: false,
        })
    }
}

fn unquote(value: &str) -> Option<&str> {
    let value = value.trim_start_matches('\u{feff}').trim();
    let inner = match value.chars().next()? {
        quote @ ('\'' | '"') => {
            let (inner, tail) = value[1..].split_once(quote)?;
            if !tail.trim().is_empty()
                && !(tail.starts_with(char::is_whitespace) && tail.trim_start().starts_with('#'))
            {
                return None;
            }
            inner
        }
        _ => value
            .match_indices('#')
            .find(|(i, _)| value[..*i].ends_with(char::is_whitespace))
            .map_or(value, |(i, _)| value[..i].trim_end()),
    };
    (!inner.is_empty()).then_some(inner)
}

fn response_json(response: &[u8]) -> Option<serde_json::Value> {
    let (head, body) = std::str::from_utf8(response).ok()?.split_once("\r\n\r\n")?;
    let mut status = head
        .lines()
        .next()
        .unwrap_or_default()
        .split_ascii_whitespace();
    if !matches!(status.next(), Some("HTTP/1.0" | "HTTP/1.1")) || status.next() != Some("200") {
        return None;
    }
    serde_json::from_str(body).ok()
}

fn parse_health_response(response: &[u8]) -> bool {
    response_json(response).is_some_and(|data| {
        data["status"] == "ok"
            && data["version"].is_string()
            && data["engine"].is_string()
            && data["mock_mode"].is_boolean()
    })
}

fn connect(port: u16, timeout: Duration) -> io::Result<TcpStream> {
    TcpStream::connect_timeout(&(Ipv4Addr::LOCALHOST, port).into(), timeout)
}

fn remaining_timeout(deadline: Instant) -> io::Result<Duration> {
    let rem = deadline.saturating_duration_since(Instant::now());
    if rem.is_zero() {
        Err(io::Error::new(
            io::ErrorKind::TimedOut,
            "Worker request timed out",
        ))
    } else {
        Ok(rem)
    }
}

fn request(port: u16, text: &str, timeout: Duration) -> io::Result<Vec<u8>> {
    if timeout.is_zero() {
        return Err(io::Error::new(
            io::ErrorKind::TimedOut,
            "Worker request timed out",
        ));
    }
    let deadline = Instant::now() + timeout;
    let mut stream = connect(port, timeout)?;
    stream.set_write_timeout(Some(remaining_timeout(deadline)?))?;
    stream.write_all(text.as_bytes())?;
    let mut response = vec![0; 16 * 1024];
    let mut used = 0;
    while used < response.len() {
        stream.set_read_timeout(Some(remaining_timeout(deadline)?))?;
        let n = stream.read(&mut response[used..])?;
        if n == 0 {
            response.truncate(used);
            return Ok(response);
        }
        used += n;
    }
    Err(io::Error::other("Worker response too large"))
}

fn healthy(port: u16, timeout: Duration) -> bool {
    request(
        port,
        "GET /api/health HTTP/1.0\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
        timeout,
    )
    .is_ok_and(|response| parse_health_response(&response))
}

fn shutdown_request(port: u16, secret: &str) -> String {
    format!("POST /api/internal/shutdown HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nX-KeepSpace-Shutdown-Secret: {secret}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
}

fn rotate_log_if_needed(path: &Path, max_bytes: u64) {
    let Ok(meta) = fs::metadata(path) else {
        return;
    };
    if meta.len() <= max_bytes {
        return;
    }
    let mut backup = path.as_os_str().to_os_string();
    backup.push(".1");
    let backup = PathBuf::from(backup);
    let _ = fs::remove_file(&backup);
    let _ = fs::rename(path, &backup);
}

struct ProgressFile(PathBuf);

impl Drop for ProgressFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

struct StartupWindow {
    last_tick: Instant,
    deadline: Instant,
    hard_stop: Instant,
    message: String,
}

impl StartupWindow {
    fn new(now: Instant) -> Self {
        Self {
            last_tick: now,
            deadline: now + Duration::from_secs(30),
            hard_stop: now + Duration::from_secs(1800),
            message: String::new(),
        }
    }

    fn tick(&mut self, now: Instant) {
        let gap = now.saturating_duration_since(self.last_tick);
        self.last_tick = now;
        if gap >= SUSPEND_GAP {
            self.deadline += gap;
            self.hard_stop += gap;
        }
    }

    fn advance(&mut self, now: Instant, message: String) -> bool {
        if message.is_empty() || message == self.message {
            return false;
        }
        self.message = message;
        self.deadline = (now + Duration::from_secs(90)).min(self.hard_stop);
        true
    }
}

struct Child {
    // On forced shutdown close the job before removing its progress file.
    process: ManagedWorker,
    progress: ProgressFile,
    secret: String,
    ready: bool,
}

impl Child {
    // Keep the Job handle alive until both the venv launcher and server are gone.
    fn shutdown(self, port: u16, grace: Duration) -> bool {
        if !self.ready {
            // Never passed health check; skip HTTP and close our private job.
            drop(self.process);
            return true;
        }
        let deadline = Instant::now() + grace;
        let mut delivered = false;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return false;
            }
            match self.process.try_wait() {
                Ok(Some(_)) => {
                    // The venv launcher may exit before its Python child.
                    // Never send credentials to a listener after launcher exit.
                    if !delivered || connect(port, POLL.min(remaining)).is_err() {
                        return true;
                    }
                }
                Err(_) => return false,
                Ok(None) => (),
            }
            if !delivered {
                delivered = request(
                    port,
                    &shutdown_request(port, &self.secret),
                    Duration::from_secs(2).min(remaining),
                )
                .is_ok_and(|response| {
                    response.starts_with(b"HTTP/1.1 202 ") || response.starts_with(b"HTTP/1.0 202 ")
                });
            }
            thread::sleep(POLL.min(deadline.saturating_duration_since(Instant::now())));
        }
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct WorkerState {
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    pub port: u16,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
    Restart,
    Quit,
}

pub struct WorkerSupervisor {
    runtime: Option<Runtime>,
    port_override: Option<String>,
    pub port: u16,
    pub log_path: PathBuf,
    current: Mutex<WorkerState>,
    control: Sender<Action>,
    restart_requested: AtomicBool,
    quitting: AtomicBool,
    pub finished: AtomicBool,
}

impl WorkerSupervisor {
    pub fn new(resources: Option<&Path>) -> (Self, Receiver<Action>) {
        let roaming = env::var_os("APPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(env::temp_dir)
            .join("KeepSpace");
        let runtime = Runtime::discover(
            env::var_os("KEEPSPACE_ROOT").as_deref().map(Path::new),
            env::current_exe().ok().as_deref().and_then(Path::parent),
            env::current_dir().ok().as_deref(),
            resources,
            env::var_os("LOCALAPPDATA").as_deref().map(Path::new),
            &roaming.join("workspace.txt"),
        );
        Self::from_runtime(runtime, roaming, env::var("PORT").ok())
    }

    fn from_runtime(
        runtime: Option<Runtime>,
        roaming: PathBuf,
        port_override: Option<String>,
    ) -> (Self, Receiver<Action>) {
        let port = runtime
            .as_ref()
            .map_or(DEFAULT_PORT, |r| r.port(port_override.as_deref()));
        let log_path = runtime
            .as_ref()
            .map_or(roaming, |r| {
                r.user_data.clone().unwrap_or_else(|| r.worker.join("data"))
            })
            .join("launcher.log");
        let (control, rx) = mpsc::channel();
        (
            Self {
                runtime,
                port_override,
                port,
                log_path,
                control,
                current: Mutex::new(WorkerState {
                    status: "starting",
                    message: None,
                    port,
                }),
                restart_requested: AtomicBool::new(false),
                quitting: AtomicBool::new(false),
                finished: AtomicBool::new(false),
            },
            rx,
        )
    }

    fn runtime(&self) -> io::Result<&Runtime> {
        self.runtime.as_ref().ok_or_else(|| io::Error::new(io::ErrorKind::NotFound,
            "未找到可用的 KeepSpace 节点。请重新安装桌面版，或将 KEEPSPACE_ROOT 指向含 apps/worker/run.py 和 .venv/Scripts/python.exe 的项目目录。"))
    }

    pub fn vault(&self) -> io::Result<PathBuf> {
        if healthy(self.port, PROBE_TIMEOUT) {
            // Pairing may run cold hardware probes. Never log its token or cookie.
            let response = request(
                self.port,
                "GET /api/pairing/info HTTP/1.0\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
                Duration::from_secs(15),
            );
            if let Some(path) = response
                .ok()
                .and_then(|bytes| response_json(&bytes))
                .and_then(|data| data["vault_path"].as_str().map(PathBuf::from))
                .filter(|path| path.is_absolute())
            {
                return Ok(path);
            }
        }
        Ok(self.runtime()?.vault(env::var("VAULT_DIR").ok().as_deref()))
    }

    pub fn open_log(&self) -> io::Result<File> {
        fs::create_dir_all(self.log_path.parent().unwrap())?;
        OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.log_path)
    }

    pub fn report(&self, error: impl std::fmt::Display) {
        eprintln!("{error}");
        if let Ok(mut log) = self.open_log() {
            let _ = writeln!(log, "[KeepSpace] {error}");
        }
    }

    pub fn state(&self) -> WorkerState {
        self.current.lock().unwrap().clone()
    }

    pub fn restart(&self) -> io::Result<()> {
        if self.is_quitting() || self.restart_requested.load(Ordering::Acquire) {
            return Ok(());
        }
        // The webview caches desktop_worker_url. Don't stop a healthy Worker
        // for a configuration change that requires reopening the whole app.
        self.check_port()?;
        if !self.restart_requested.swap(true, Ordering::AcqRel) {
            if let Err(err) = self.control.send(Action::Restart) {
                self.restart_requested.store(false, Ordering::Release);
                return Err(io::Error::other(err));
            }
        }
        Ok(())
    }

    fn check_port(&self) -> io::Result<()> {
        let Some(runtime) = &self.runtime else {
            return Ok(());
        };
        let configured = runtime.port(self.port_override.as_deref());
        if configured != self.port {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!(
                    "端口已从 {} 改为 {configured}。请在托盘选择“退出 KeepSpace”，再重新打开应用以使用新端口。",
                    self.port
                ),
            ));
        }
        Ok(())
    }

    pub fn is_quitting(&self) -> bool {
        self.quitting.load(Ordering::Acquire)
    }

    pub fn quit(&self) {
        if !self.quitting.swap(true, Ordering::AcqRel) {
            let _ = self.control.send(Action::Quit);
        }
    }

    fn wait(&self, rx: &Receiver<Action>, timeout: Duration) -> Option<Action> {
        if self.is_quitting() {
            return Some(Action::Quit);
        }
        match rx.recv_timeout(timeout) {
            Ok(action) => Some(action),
            Err(RecvTimeoutError::Disconnected) => Some(Action::Quit),
            Err(RecvTimeoutError::Timeout) => None,
        }
    }

    // None means ready. A ready node with no private child is external.
    fn ensure_running(
        &self,
        rx: &Receiver<Action>,
        child: &mut Option<Child>,
        on_progress: impl Fn(String),
    ) -> io::Result<Option<Action>> {
        let runtime = self.runtime()?;
        self.check_port()?;
        if healthy(self.port, PROBE_TIMEOUT) {
            return Ok(None);
        }
        // A slow or overloaded listener can also time out on connect. Refuse
        // to spawn unless the loopback port can actually be bound.
        if connect(self.port, POLL).is_ok()
            || TcpListener::bind((Ipv4Addr::LOCALHOST, self.port)).is_err()
        {
            return Err(io::Error::new(
                io::ErrorKind::AddrInUse,
                format!(
                    "端口 {} 已被占用，无法验证 KeepSpace 节点。请检查 PORT。",
                    self.port
                ),
            ));
        }
        rotate_log_if_needed(&self.log_path, MAX_LOG_BYTES);
        let log = self.open_log()?;
        if let Some(action) = self.wait(rx, Duration::ZERO) {
            return Ok(Some(action));
        }
        let managed = child.insert(runtime.spawn(self.port, log)?);
        let mut startup = StartupWindow::new(Instant::now());
        loop {
            if let Some(code) = managed.process.try_wait()? {
                return Err(io::Error::other(format!(
                    "算力节点启动失败（退出码 {code}），请查看运行日志。"
                )));
            }
            let progress = fs::read_to_string(&managed.progress.0);
            let now = Instant::now();
            startup.tick(now);
            if let Ok(message) = progress {
                if startup.advance(now, message) {
                    on_progress(startup.message.clone());
                }
            }
            let remaining = startup.deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "算力节点启动或恢复超时，请检查磁盘及日志。",
                ));
            }
            if healthy(self.port, PROBE_TIMEOUT.min(remaining)) {
                managed.ready = true;
                return Ok(None);
            }
            let remaining = startup.deadline.saturating_duration_since(Instant::now());
            if let Some(action) = self.wait(rx, POLL.min(remaining)) {
                return Ok(Some(action));
            }
        }
    }

    fn monitor(
        &self,
        rx: &Receiver<Action>,
        child: Option<&Child>,
        policy: RecoveryPolicy,
        retries: &mut usize,
        publish: &impl Fn(&'static str, Option<String>),
    ) -> io::Result<Action> {
        const EXTERNAL: &str = "已连接外部算力节点。如需重启，请使用启动它的程序。";
        let mut watch = Watchdog::new(Instant::now(), policy);
        let mut online = true;
        publish("ready", child.is_none().then(|| EXTERNAL.to_owned()));
        loop {
            let reconnect = match self.wait(rx, policy.tick) {
                // Once attached to an external Worker, even a manual restart
                // is only a fresh probe. Never take over a temporarily free port.
                Some(Action::Restart) if child.is_none() => true,
                Some(action) => return Ok(action),
                None => false,
            };
            if let Some(managed) = child {
                if let Some(code) = managed.process.try_wait()? {
                    return Err(io::Error::other(format!(
                        "算力节点意外退出（退出码 {code}）。"
                    )));
                }
            }
            let now = Instant::now();
            watch.resumed(now, policy);
            if !reconnect && now < watch.next_probe {
                continue;
            }
            let timeout = if watch.misses >= HEALTH_MISSES - 1 {
                policy.confirm_timeout
            } else {
                policy.probe_timeout
            };
            let ok = healthy(self.port, timeout);
            let now = Instant::now();
            if reconnect {
                self.restart_requested.store(false, Ordering::Release);
            }
            // A timeout straddling suspend isn't evidence of an unhealthy job.
            if watch.resumed(now, policy) && !reconnect {
                continue;
            }
            watch.observe(now, ok, policy, retries);
            if ok {
                if !online || reconnect {
                    publish("ready", Some(EXTERNAL.to_owned()));
                }
                online = true;
            } else if reconnect || watch.misses >= HEALTH_MISSES {
                if child.is_some() {
                    return Err(io::Error::new(
                        io::ErrorKind::TimedOut,
                        "算力节点连续三次未通过健康检查。",
                    ));
                }
                if online || reconnect {
                    publish("error", Some(
                        "外部算力节点未响应，将继续尝试连接。请在启动它的程序中检查或重启节点。".to_owned(),
                    ));
                }
                online = false;
            }
        }
    }

    // Only this background thread owns the job. A restart request remains
    // pending through shutdown and replacement startup, coalescing repeated
    // clicks. Backoff and cold startup both listen for quit/restart requests.
    pub fn run(&self, rx: Receiver<Action>, notify: impl Fn(WorkerState)) {
        self.run_with_policy(rx, notify, RECOVERY);
    }

    fn run_with_policy(
        &self,
        rx: Receiver<Action>,
        notify: impl Fn(WorkerState),
        policy: RecoveryPolicy,
    ) {
        let publish = |status, message: Option<String>| {
            if let ("error", Some(error)) = (status, &message) {
                self.report(error);
            }
            let state = WorkerState {
                status,
                message,
                port: self.port,
            };
            *self.current.lock().unwrap() = state.clone();
            notify(state);
        };
        let mut retries = 0;
        let mut next = None;
        while !self.is_quitting() && next != Some(Action::Quit) {
            let manual = next == Some(Action::Restart);
            if manual {
                retries = 0;
            }
            publish("starting", None);
            let mut child = None;
            let startup =
                self.ensure_running(&rx, &mut child, |msg| publish("starting", Some(msg)));
            if manual {
                self.restart_requested.store(false, Ordering::Release);
            }
            let result = match startup {
                Ok(Some(action)) => Ok(action),
                Ok(None) if self.is_quitting() => Ok(Action::Quit),
                Ok(None) => self.monitor(&rx, child.as_ref(), policy, &mut retries, &publish),
                Err(err) => Err(err),
            };
            if let Some(child) = child {
                if child.ready && !self.is_quitting() {
                    publish("starting", Some("正在关闭原节点，等待任务清理。".into()));
                }
                if !child.shutdown(self.port, policy.grace) {
                    self.report(format!(
                        "算力节点未在 {} 秒内退出，已关闭进程组。请检查云端 GPU 状态。",
                        policy.grace.as_secs()
                    ));
                }
            }
            if self.is_quitting() {
                break;
            }
            next = match result {
                Ok(action) => Some(action),
                Err(err) => {
                    let blocked = matches!(
                        err.kind(),
                        io::ErrorKind::AddrInUse
                            | io::ErrorKind::NotFound
                            | io::ErrorKind::InvalidInput
                    );
                    if let Some(delay) = policy.backoff.get(retries).filter(|_| !blocked) {
                        retries += 1;
                        let message = format!(
                            "{err} {} 秒后自动重试（{retries}/{}）。",
                            delay.as_secs(),
                            policy.backoff.len()
                        );
                        self.report(&message);
                        publish("starting", Some(message));
                        self.wait(&rx, *delay)
                    } else {
                        let message = if blocked {
                            err.to_string()
                        } else {
                            format!("{err} 已停止自动重试。请查看运行日志，再手动重启算力节点。")
                        };
                        publish("error", Some(message));
                        Some(rx.recv().unwrap_or(Action::Quit))
                    }
                }
            };
        }
        self.finished.store(true, Ordering::Release);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    const FAST: RecoveryPolicy = RecoveryPolicy {
        tick: Duration::from_millis(20),
        probe_interval: Duration::from_millis(80),
        probe_timeout: Duration::from_millis(100),
        confirm_timeout: Duration::from_millis(250),
        grace: Duration::from_secs(5),
        stable_for: RECOVERY.stable_for,
        backoff: [
            Duration::from_millis(50),
            Duration::from_millis(100),
            Duration::from_millis(200),
        ],
    };

    const HEALTH: &str = "HTTP/1.1 200 OK\r\n\r\n{\"status\":\"ok\",\"version\":\"1\",\"engine\":\"mock\",\"mock_mode\":true}";

    struct Fixture(PathBuf);

    impl Fixture {
        fn new() -> Self {
            static NEXT: AtomicUsize = AtomicUsize::new(0);
            let path = Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("target")
                .join(format!(
                    "测试 workspace {}-{}",
                    std::process::id(),
                    NEXT.fetch_add(1, Ordering::Relaxed)
                ));
            fs::create_dir(&path).unwrap();
            Self(path)
        }

        fn repo(&self, name: &str) -> PathBuf {
            let root = self.0.join(name);
            fs::create_dir_all(root.join("apps/worker/.venv/Scripts")).unwrap();
            fs::write(root.join("apps/worker/run.py"), "").unwrap();
            fs::write(root.join("apps/worker/.venv/Scripts/python.exe"), "").unwrap();
            root
        }

        fn standalone(&self) -> Runtime {
            let root = self.0.join("bundle");
            fs::create_dir_all(root.join("worker")).unwrap();
            fs::create_dir_all(root.join("python")).unwrap();
            fs::write(root.join("python/python.exe"), "").unwrap();
            fs::write(root.join("worker/run.py"), "").unwrap();
            Runtime::discover(
                None,
                None,
                None,
                Some(&self.0),
                Some(&self.0),
                &self.0.join("workspace.txt"),
            )
            .unwrap()
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            use windows_sys::Win32::Foundation::ERROR_SHARING_VIOLATION;

            // A killed venv descendant can briefly hold its working directory
            // after Windows has signalled the launcher. Retry only that race.
            let deadline = Instant::now() + Duration::from_secs(2);
            loop {
                match fs::remove_dir_all(&self.0) {
                    Ok(()) => break,
                    Err(err)
                        if err.raw_os_error() == Some(ERROR_SHARING_VIOLATION as i32)
                            && Instant::now() < deadline =>
                    {
                        thread::sleep(Duration::from_millis(20));
                    }
                    Err(err) => panic!(
                        "Failed to remove test directory {}: {err}",
                        self.0.display()
                    ),
                }
            }
        }
    }

    #[test]
    fn discovery_prefers_valid_repos_then_bundle_then_saved() {
        let f = Fixture::new();
        let standalone = f.standalone();
        let explicit = f.repo("explicit");
        let exe = f.repo("exe");
        let cwd = f.repo("cwd");
        let saved = f.0.join("workspace.txt");
        let bin = exe.join("apps/desktop/src-tauri/target/release");
        let nested = cwd.join("apps/worker");
        let resolve = |a, b, c| Runtime::discover(a, b, c, Some(&f.0), Some(&f.0), &saved);
        assert_eq!(
            resolve(Some(&explicit), Some(&bin), Some(&nested))
                .unwrap()
                .root,
            explicit
        );
        fs::remove_file(explicit.join("apps/worker/.venv/Scripts/python.exe")).unwrap();
        assert_eq!(
            resolve(Some(&explicit), Some(&bin), Some(&nested))
                .unwrap()
                .root,
            exe
        );
        assert_eq!(resolve(None, None, Some(&nested)).unwrap().root, cwd);
        assert_eq!(fs::read_to_string(&saved).unwrap(), cwd.to_string_lossy());
        assert_eq!(resolve(None, None, None).unwrap().root, standalone.root);
        fs::remove_file(standalone.python).unwrap();
        fs::write(&saved, format!("\u{feff} {} \r\n", cwd.display())).unwrap();
        assert_eq!(resolve(None, None, None).unwrap().root, cwd);
        fs::remove_file(cwd.join("apps/worker/run.py")).unwrap();
        assert!(resolve(None, None, None).is_none());
    }

    #[test]
    fn port_accepts_bom_quotes_and_ignores_invalid_settings() {
        let f = Fixture::new();
        let r = Runtime::repo(&f.repo("repo")).unwrap();
        assert_eq!(r.port(None), DEFAULT_PORT);
        fs::write(r.root.join(".env"),"# PORT=12\nOTHER_PORT=1\nPORT=0\nPORT=-1\nPORT=65536\nPORT=123abc\nPORT='123\"\nPORT=+7\nPORT=").unwrap();
        assert_eq!(r.port(None), DEFAULT_PORT);
        fs::write(r.root.join(".env"), "\u{feff}port='65535' # high").unwrap();
        assert_eq!(r.port(None), 65535);
        fs::write(
            r.worker.join(".env"),
            "PORT=80\n PORT = \"9234\" # desktop\nPORT=99999",
        )
        .unwrap();
        assert_eq!(r.port(Some("0")), 9234);
        assert_eq!(r.port(Some("\u{feff}\"9001\"")), 9001);
    }

    #[test]
    fn startup_only_extends_for_fresh_recovery_progress() {
        let now = Instant::now();
        let mut window = StartupWindow::new(now);
        let original = window.deadline;
        assert!(window.advance(now + Duration::from_secs(20), "recover 1".into()));
        assert!(window.deadline > original);
        let first = window.deadline;
        assert!(!window.advance(now + Duration::from_secs(60), "recover 1".into()));
        assert_eq!(window.deadline, first);
        window.advance(now + Duration::from_secs(1799), "recover 2".into());
        assert_eq!(window.deadline, window.hard_stop);
    }

    #[test]
    fn suspend_does_not_spend_startup_time_or_count_stale_failures() {
        let now = Instant::now();
        let mut startup = StartupWindow::new(now);
        let elapsed = Duration::from_secs(9);
        let asleep = Duration::from_secs(3600);
        startup.tick(now + elapsed);
        startup.tick(now + elapsed + asleep);
        assert_eq!(startup.deadline, now + asleep + Duration::from_secs(30));
        assert_eq!(startup.hard_stop, now + asleep + Duration::from_secs(1800));

        let mut retries = 2;
        let mut watch = Watchdog::new(now, RECOVERY);
        for i in 1..HEALTH_MISSES {
            let tick = now + RECOVERY.probe_interval * u32::from(i);
            assert!(!watch.resumed(tick, RECOVERY));
            watch.observe(tick, false, RECOVERY, &mut retries);
        }
        assert_eq!(watch.misses, HEALTH_MISSES - 1);
        let resume = now + asleep;
        assert!(watch.resumed(resume, RECOVERY));
        assert_eq!(watch.misses, 0);
        assert_eq!(watch.next_probe, resume + RECOVERY.probe_interval);
        watch.observe(watch.next_probe, true, RECOVERY, &mut retries);
        assert_eq!(retries, 2, "sleep alone must not reset a crash loop");
    }

    #[test]
    fn temporary_overload_resets_the_stability_window_but_not_the_retry_budget() {
        let now = Instant::now();
        let mut retries = 2;
        let mut watch = Watchdog::new(now, RECOVERY);
        watch.observe(now + RECOVERY.probe_interval, false, RECOVERY, &mut retries);
        watch.observe(
            now + 2 * RECOVERY.probe_interval,
            false,
            RECOVERY,
            &mut retries,
        );
        let recovered = now + 3 * RECOVERY.probe_interval;
        watch.observe(recovered, true, RECOVERY, &mut retries);
        assert_eq!(watch.misses, 0);
        watch.observe(now + RECOVERY.stable_for, true, RECOVERY, &mut retries);
        assert_eq!(retries, 2);
        watch.observe(
            recovered + RECOVERY.stable_for,
            true,
            RECOVERY,
            &mut retries,
        );
        assert_eq!(retries, 0);
        assert!(RECOVERY.confirm_timeout > RECOVERY.probe_timeout);
        assert!(RECOVERY.grace >= Duration::from_secs(35));
        assert!(RECOVERY.backoff.windows(2).all(|v| v[0] < v[1]));
    }

    #[test]
    fn changed_port_requires_full_exit_without_queueing_a_restart() {
        let f = Fixture::new();
        let runtime = f.standalone();
        let config = runtime.root.join(".env");
        fs::write(&config, "PORT=12345").unwrap();
        let (s, rx) = WorkerSupervisor::from_runtime(Some(runtime), f.0.clone(), None);
        fs::write(&config, "PORT=22345").unwrap();
        let err = s.restart().unwrap_err().to_string();
        assert!(err.contains("12345") && err.contains("22345") && err.contains("退出 KeepSpace"));
        assert!(rx.try_recv().is_err());
        assert_eq!(s.state().port, 12345);
        assert_eq!(
            s.check_port().unwrap_err().kind(),
            io::ErrorKind::InvalidInput
        );
        fs::write(&config, "PORT=12345").unwrap();
        s.restart().unwrap();
        assert_eq!(rx.try_recv().unwrap(), Action::Restart);
    }

    #[test]
    fn vault_and_log_paths_match_worker_settings() {
        let f = Fixture::new();
        let r = Runtime::repo(&f.repo("repo")).unwrap();
        assert_eq!(r.vault(None), r.root.join("vault"));
        fs::write(r.root.join(".env"), "VAULT_DIR='中文 # 1' # comment").unwrap();
        assert_eq!(r.vault(None), r.worker.join("中文 # 1"));
        fs::write(r.worker.join(".env"), "VAULT_DIR=local").unwrap();
        assert_eq!(r.vault(None), r.worker.join("local"));
        assert_eq!(r.vault(Some("C:/Photos")), Path::new("C:/Photos"));
        let standalone = f.standalone();
        let data = f.0.join("KeepSpace");
        assert_eq!(standalone.vault(None), data.join("vault"));
        fs::create_dir(&data).unwrap();
        fs::write(data.join(".env"), "\u{feff}PORT=8888\nVAULT_DIR=D:/空间").unwrap();
        assert_eq!(standalone.port(None), 8888);
        assert_eq!(standalone.vault(None), Path::new("D:/空间"));
        let (supervisor, _) = WorkerSupervisor::from_runtime(Some(standalone), f.0.clone(), None);
        assert_eq!(supervisor.log_path, data.join("launcher.log"));
    }

    #[test]
    fn offline_vault_keeps_hashes_and_expands_environment() {
        let f = Fixture::new();
        let r = Runtime::repo(&f.repo("repo")).unwrap();
        let settings = r.worker.join(".env");
        fs::write(&settings, "VAULT_DIR=C:/Photos#2026 # comment").unwrap();
        assert_eq!(r.vault(None), Path::new("C:/Photos#2026"));
        fs::write(
            &settings,
            "VAULT_DIR=${TEMP}/相册/%USERNAME%#2026\t# comment",
        )
        .unwrap();
        assert_eq!(
            r.vault(None),
            PathBuf::from(env::var("TEMP").unwrap())
                .join("相册")
                .join(format!("{}#2026", env::var("USERNAME").unwrap()))
        );
    }

    #[test]
    fn live_vault_uses_pairing_path_before_local_settings() {
        let f = Fixture::new();
        let server = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let (s, _) = external_fixture(&f, &server);
        let responder = thread::spawn(move || {
            for (path, response) in [
                ("/api/health", HEALTH),
                (
                    "/api/pairing/info",
                    "HTTP/1.1 200 OK\r\n\r\n{\"vault_path\":\"D:/实际目录 #1\"}",
                ),
            ] {
                let (mut stream, _) = server.accept().unwrap();
                let expected =
                    format!("GET {path} HTTP/1.0\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
                let mut request = vec![0; expected.len()];
                stream.read_exact(&mut request).unwrap();
                assert_eq!(request, expected.as_bytes());
                stream.write_all(response.as_bytes()).unwrap();
            }
        });
        assert_eq!(s.vault().unwrap(), Path::new("D:/实际目录 #1"));
        responder.join().unwrap();
    }

    #[test]
    fn health_requires_keep_space_fields_and_http_success() {
        assert!(parse_health_response(HEALTH.as_bytes()));
        assert!(parse_health_response(
            HEALTH.replace("true", "false").as_bytes()
        ));
        for response in [
            HEALTH.replace("200", "2000"),
            HEALTH.replace("200", "500"),
            HEALTH.replace("\"ok\"", "\"error\""),
            HEALTH.replace("\"1\"", "1"),
            HEALTH.replace("\"mock\"", "null"),
            HEALTH.replace("true", "\"true\""),
            "HTTP/1.0 200 OK\r\n\r\n{\"status\":\"ok\"}".into(),
            "HTTP/1.1 200 OK\r\n\r\nnull".into(),
            String::new(),
        ] {
            assert!(!parse_health_response(response.as_bytes()), "{response}");
        }
    }

    #[test]
    fn shutdown_header_is_private_and_body_is_empty() {
        assert_eq!(shutdown_request(9123,"deadbeef"),"POST /api/internal/shutdown HTTP/1.0\r\nHost: 127.0.0.1:9123\r\nX-KeepSpace-Shutdown-Secret: deadbeef\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    }

    #[test]
    fn missing_runtime_reports_and_logs_without_connecting() {
        let f = Fixture::new();
        let (s, rx) = WorkerSupervisor::from_runtime(None, f.0.clone(), None);
        s.run(rx, |event| {
            if event.status == "error" {
                s.quit();
                s.quit();
            }
        });
        assert_eq!(s.state().status, "error");
        assert!(fs::read_to_string(f.0.join("launcher.log"))
            .unwrap()
            .contains("KEEPSPACE_ROOT"));
    }

    fn external_fixture(f: &Fixture, server: &TcpListener) -> (WorkerSupervisor, Receiver<Action>) {
        let port = server.local_addr().unwrap().port();
        WorkerSupervisor::from_runtime(Some(f.standalone()), f.0.clone(), Some(port.to_string()))
    }

    fn accept_probe(server: &TcpListener) -> TcpStream {
        let (mut stream, _) = server.accept().unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        const EXPECTED: &[u8] =
            b"GET /api/health HTTP/1.0\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n";
        let mut request = [0; EXPECTED.len()];
        stream.read_exact(&mut request).unwrap();
        assert_eq!(&request, EXPECTED);
        stream
    }

    #[test]
    fn external_worker_only_receives_health_probes() {
        let f = Fixture::new();
        let server = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let (s, rx) = external_fixture(&f, &server);
        let responder = thread::spawn(move || {
            for _ in 0..2 {
                accept_probe(&server).write_all(HEALTH.as_bytes()).unwrap();
            }
        });
        s.run(rx, |event| {
            if event.status != "starting" {
                s.quit();
            }
        });
        assert_eq!(s.state().status, "ready");
        assert!(healthy(s.port, Duration::from_secs(2)));
        responder.join().unwrap();
    }

    #[test]
    fn unverified_listener_blocks_startup_without_launching_or_retrying() {
        let f = Fixture::new();
        let server = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let (s, rx) = external_fixture(&f, &server);
        let events = Mutex::new(Vec::new());
        s.run_with_policy(
            rx,
            |event| {
                events.lock().unwrap().push(event.status);
                if event.status == "error" {
                    s.quit();
                }
            },
            FAST,
        );
        assert_eq!(*events.lock().unwrap(), ["starting", "error"]);
        assert!(s.state().message.unwrap().contains("已被占用"));
    }

    #[test]
    fn an_external_port_becoming_free_never_authorizes_takeover() {
        let f = Fixture::new();
        let server = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let (s, rx) = external_fixture(&f, &server);
        let responder = thread::spawn(move || {
            let mut stream = accept_probe(&server);
            drop(server);
            stream.write_all(HEALTH.as_bytes()).unwrap();
        });
        let events = Mutex::new(Vec::new());
        s.run_with_policy(
            rx,
            |event| {
                events.lock().unwrap().push(event.status);
                match event.status {
                    "ready" => s.restart().unwrap(),
                    "error" => s.quit(),
                    _ => (),
                }
            },
            FAST,
        );
        responder.join().unwrap();
        assert_eq!(*events.lock().unwrap(), ["starting", "ready", "error"]);
        assert!(s.state().message.unwrap().contains("外部"));
    }

    #[test]
    fn external_loss_and_manual_restart_only_probe_until_reconnected() {
        let f = Fixture::new();
        let server = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let (s, rx) = external_fixture(&f, &server);
        let responder = thread::spawn(move || {
            let unavailable = "HTTP/1.1 503 Busy\r\n\r\n{}";
            for response in [
                HEALTH,
                unavailable,
                unavailable,
                unavailable,
                unavailable,
                HEALTH,
            ] {
                accept_probe(&server)
                    .write_all(response.as_bytes())
                    .unwrap();
            }
        });
        let events = Mutex::new(Vec::new());
        s.run_with_policy(
            rx,
            |event| {
                let mut seen = events.lock().unwrap();
                seen.push(event.status);
                match event.status {
                    "error" if seen.len() == 3 => s.restart().unwrap(),
                    "ready" if seen.len() > 2 => s.quit(),
                    _ => (),
                }
            },
            FAST,
        );
        responder.join().unwrap();
        assert_eq!(
            *events.lock().unwrap(),
            ["starting", "ready", "error", "error", "ready"]
        );
        assert!(s.state().message.unwrap().contains("外部"));
    }

    fn managed_fixture(f: &Fixture, script: &str) -> (WorkerSupervisor, Receiver<Action>) {
        let mut runtime = f.standalone();
        let base = Path::new(env!("CARGO_MANIFEST_DIR"));
        runtime.python = base.join("resources/bundle/python/python.exe");
        if !runtime.python.is_file() {
            runtime.python = base.join("../../worker/.venv/Scripts/python.exe");
        }
        fs::write(runtime.worker.join("run.py"), script).unwrap();
        let port = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        WorkerSupervisor::from_runtime(Some(runtime), f.0.clone(), Some(port.to_string()))
    }

    #[test]
    fn concurrent_manual_retry_interrupts_backoff_and_quit_cancels_future_retries() {
        let f = Fixture::new();
        let (s, rx) = managed_fixture(
            &f,
            r#"
from pathlib import Path
with Path("attempts").open("a") as file:
    print("start", file=file)
raise SystemExit(37)
"#,
        );
        let retries = AtomicUsize::new(0);
        let policy = RecoveryPolicy {
            backoff: [Duration::from_secs(30); 3],
            ..FAST
        };
        let start = Instant::now();
        s.run_with_policy(
            rx,
            |event| {
                if event.status == "error" {
                    s.quit();
                } else if let Some(message) = event.message {
                    assert!(message.contains("37") && message.contains("1/3"));
                    if retries.fetch_add(1, Ordering::Relaxed) == 0 {
                        thread::scope(|scope| {
                            for _ in 0..12 {
                                scope.spawn(|| s.restart().unwrap());
                            }
                        });
                    } else {
                        s.quit();
                        s.restart().unwrap();
                        s.quit();
                    }
                }
            },
            policy,
        );
        let calls = fs::read_to_string(s.runtime().unwrap().worker.join("attempts")).unwrap();
        assert_eq!(calls.lines().count(), 2);
        assert_eq!(retries.load(Ordering::Relaxed), 2);
        assert!(start.elapsed() < Duration::from_secs(15));
    }

    #[test]
    fn repeated_health_timeouts_wait_for_cleanup_before_automatic_relaunch() {
        let f = Fixture::new();
        let (s, rx) = managed_fixture(
            &f,
            r#"
import os, time
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from pathlib import Path
events = Path("events")
lock = Path("owned")
lock.touch(exist_ok=False)
first = not events.exists()
with events.open("a") as file:
    print("start", file=file)
class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.server.probes += 1
        if first and self.server.probes > 1:
            time.sleep(2)
            return
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'{"status":"ok","engine":"mock","version":"1","mock_mode":true}')
    def do_POST(self):
        assert self.headers["X-KeepSpace-Shutdown-Secret"] == os.environ["KEEPSPACE_SHUTDOWN_SECRET"]
        self.send_response(202)
        self.end_headers()
        self.server.shutdown()
with ThreadingHTTPServer(("127.0.0.1", int(os.environ["PORT"])), Handler) as server:
    server.probes = 0
    server.serve_forever(poll_interval=0.02)
time.sleep(0.3)
with events.open("a") as file:
    print("clean", server.probes, file=file)
lock.unlink()
"#,
        );
        let ready = AtomicUsize::new(0);
        s.run_with_policy(
            rx,
            |event| {
                if event.status == "error"
                    || (event.status == "ready" && ready.fetch_add(1, Ordering::Relaxed) == 1)
                {
                    s.quit();
                }
            },
            FAST,
        );
        let log = fs::read_to_string(&s.log_path).unwrap();
        assert!(log.contains("连续三次") && log.contains("1/3"), "{log}");
        assert!(
            !log.contains("2/3") && !log.contains("已关闭进程组"),
            "{log}"
        );
        let events = fs::read_to_string(s.runtime().unwrap().worker.join("events")).unwrap();
        assert_eq!(
            events.lines().collect::<Vec<_>>(),
            ["start", "clean 4", "start", "clean 1"]
        );
    }

    #[test]
    fn a_hung_listener_is_reaped_after_grace_before_rebinding_the_port() {
        let f = Fixture::new();
        let (s, rx) = managed_fixture(
            &f,
            r#"
import os, time
from http.server import HTTPServer, BaseHTTPRequestHandler
from pathlib import Path
class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'{"status":"ok","engine":"mock","version":"1","mock_mode":true}')
    def do_POST(self):
        self.send_response(202)
        self.end_headers()
        self.server.done = True
with HTTPServer(("127.0.0.1", int(os.environ["PORT"])), Handler) as server:
    if not Path("hung").exists():
        Path("hung").touch()
        server.handle_request()
        time.sleep(60)
    while not getattr(server, "done", False):
        server.handle_request()
Path("clean").touch()
"#,
        );
        let ready = Mutex::new(Vec::new());
        let policy = RecoveryPolicy {
            grace: Duration::from_secs(1),
            ..FAST
        };
        s.run_with_policy(
            rx,
            |event| {
                if event.status == "ready" {
                    let mut times = ready.lock().unwrap();
                    times.push(Instant::now());
                    if times.len() == 2 {
                        s.quit();
                    }
                } else if event.status == "error" {
                    s.quit();
                }
            },
            policy,
        );
        let log = fs::read_to_string(&s.log_path).unwrap();
        let ready = ready.lock().unwrap();
        assert_eq!(ready.len(), 2, "{log}");
        assert!(ready[1].duration_since(ready[0]) >= policy.grace);
        assert_eq!(log.matches("已关闭进程组").count(), 1, "{log}");
        assert!(!log.contains("2/3"), "{log}");
        assert!(s.runtime().unwrap().worker.join("clean").is_file());
        assert!(connect(s.port, POLL).is_err());
    }

    #[test]
    fn repeated_exits_after_ready_exhaust_the_retry_budget() {
        let f = Fixture::new();
        let (s, rx) = managed_fixture(
            &f,
            r#"
import os
from http.server import HTTPServer, BaseHTTPRequestHandler
class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'{"status":"ok","engine":"mock","version":"1","mock_mode":true}')
with HTTPServer(('127.0.0.1',int(os.environ['PORT'])), Handler) as server:
    server.handle_request()
raise SystemExit(42)
"#,
        );
        let seen = Mutex::new(Vec::new());
        s.run_with_policy(
            rx,
            |event| {
                seen.lock().unwrap().push((Instant::now(), event.clone()));
                if event.status == "error" {
                    s.quit();
                }
            },
            FAST,
        );
        let seen = seen.lock().unwrap();
        assert_eq!(seen.iter().filter(|(_, e)| e.status == "ready").count(), 4);
        let delays: Vec<_> = seen
            .windows(2)
            .filter_map(|events| {
                events[0]
                    .1
                    .message
                    .as_deref()?
                    .contains("秒后自动重试")
                    .then_some(events[1].0.duration_since(events[0].0))
            })
            .collect();
        assert_eq!(delays.len(), FAST.backoff.len());
        for (actual, expected) in delays.into_iter().zip(FAST.backoff) {
            assert!(actual >= expected);
        }
        let message = s.state().message.unwrap();
        assert!(message.contains("42") && message.contains("已停止自动重试"));
        assert!(s.finished.load(Ordering::Acquire));
    }

    #[test]
    fn timeout_keeps_the_job_until_grace_expires() {
        let f = Fixture::new();
        let (s, _rx) = managed_fixture(&f, "import time; time.sleep(60)");
        let mut child = s
            .runtime()
            .unwrap()
            .spawn(s.port, s.open_log().unwrap())
            .unwrap();
        child.ready = true;
        let grace = Duration::from_millis(350);
        let start = Instant::now();
        assert!(!child.shutdown(s.port, grace));
        assert!(start.elapsed() >= grace);
        assert!(start.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn unready_child_shutdown_skips_grace_wait() {
        let f = Fixture::new();
        let (s, _rx) = managed_fixture(&f, "import time; time.sleep(60)");
        let child = s
            .runtime()
            .unwrap()
            .spawn(s.port, s.open_log().unwrap())
            .unwrap();
        assert!(!child.ready);
        let start = Instant::now();
        assert!(child.shutdown(s.port, Duration::from_secs(32)));
        assert!(start.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn zero_duration_timeout_returns_timed_out_not_invalid_input() {
        let err = request(1, "GET /api/health HTTP/1.0\r\n\r\n", Duration::ZERO).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::TimedOut);

        let expired = Instant::now() - Duration::from_millis(1);
        let err = remaining_timeout(expired).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::TimedOut);

        let server = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = server.local_addr().unwrap().port();
        let responder = thread::spawn(move || {
            let (_stream, _) = server.accept().unwrap();
            thread::sleep(Duration::from_millis(150));
        });
        let err = request(
            port,
            "GET /api/health HTTP/1.0\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
            Duration::from_millis(20),
        )
        .unwrap_err();
        assert!(
            matches!(
                err.kind(),
                io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock
            ),
            "unexpected error kind: {err:?}"
        );
        responder.join().unwrap();
    }

    #[test]
    fn log_rotation_moves_oversized_log_to_backup() {
        let f = Fixture::new();
        let log = f.0.join("launcher.log");
        let backup = f.0.join("launcher.log.1");
        fs::write(&log, b"small").unwrap();
        rotate_log_if_needed(&log, 16);
        assert!(log.is_file());
        assert!(!backup.exists());

        fs::write(&log, vec![b'x'; 32]).unwrap();
        rotate_log_if_needed(&log, 16);
        assert!(!log.exists());
        assert_eq!(fs::read(&backup).unwrap().len(), 32);

        fs::write(&log, vec![b'y'; 40]).unwrap();
        rotate_log_if_needed(&log, 16);
        assert!(!log.exists());
        assert_eq!(fs::read(&backup).unwrap().len(), 40);
    }

    #[test]
    fn http_1_0_response_parsing_accepts_valid_and_rejects_invalid() {
        let ok = b"HTTP/1.0 200 OK\r\nContent-Type: application/json\r\n\r\n{\"status\":\"ok\",\"version\":\"1.0\",\"engine\":\"mock\",\"mock_mode\":true}";
        assert!(parse_health_response(ok));
        let json = response_json(b"HTTP/1.0 200 OK\r\n\r\n{\"vault_path\":\"C:/Vault\"}").unwrap();
        assert_eq!(json["vault_path"], "C:/Vault");
        assert!(response_json(b"HTTP/1.0 503 Service Unavailable\r\n\r\n{}").is_none());
        assert!(response_json(b"HTTP/2 200 OK\r\n\r\n{}").is_none());
    }

    #[test]
    fn restart_interrupts_stalled_startup() {
        let f = Fixture::new();
        let marker = f.0.join("started");
        let script = format!(
            r#"
from http.server import HTTPServer, BaseHTTPRequestHandler
from pathlib import Path
import os, time
marker = Path(r"{}")
if not marker.exists():
    marker.write_text("1")
    time.sleep(60)
class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'{{"status":"ok","engine":"mock","version":"1","mock_mode":true}}')
    def do_POST(self):
        self.send_response(202)
        self.end_headers()
        self.server.done = True
with HTTPServer(('127.0.0.1', int(os.environ['PORT'])), Handler) as server:
    while not getattr(server, 'done', False):
        server.handle_request()
"#,
            marker.display()
        );
        let (s, rx) = managed_fixture(&f, &script);
        let s = std::sync::Arc::new(s);
        let trigger = {
            let s = s.clone();
            let marker = marker.clone();
            thread::spawn(move || {
                let deadline = Instant::now() + Duration::from_secs(5);
                while !marker.exists() && Instant::now() < deadline {
                    thread::sleep(Duration::from_millis(20));
                }
                s.restart().unwrap();
            })
        };
        let seen = Mutex::new(Vec::new());
        let start = Instant::now();
        s.run(rx, |event| {
            seen.lock().unwrap().push(event.status);
            if event.status == "ready" || event.status == "error" {
                s.quit();
            }
        });
        trigger.join().unwrap();
        assert!(start.elapsed() < Duration::from_secs(10));
        assert_eq!(*seen.lock().unwrap(), ["starting", "starting", "ready"]);
    }

    #[test]
    fn managed_restart_and_quit_wait_for_cleanup_and_rotate_secret() {
        let f = Fixture::new();
        let (s, rx) = managed_fixture(
            &f,
            r#"
from http.server import HTTPServer, BaseHTTPRequestHandler
from pathlib import Path
import os, time
env = os.environ
assert env['PYTHONIOENCODING'] == 'utf-8' and env['PYTHONUNBUFFERED'] == '1'
assert env['KEEPSPACE_STANDALONE'] == env['PYTHONNOUSERSITE'] == '1'
assert Path(env['PYTHONPATH']) == Path.cwd()
assert Path(env['KEEPSPACE_DEMO_DIR']) == Path.cwd().parent / 'samples/demo_scene'
secret = env['KEEPSPACE_SHUTDOWN_SECRET']
assert len(secret) == 32 and int(secret,16)
class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        assert self.path == '/api/health'
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'{"status":"ok","engine":"mock","version":"1","mock_mode":true}')
    def do_POST(self):
        assert self.path == '/api/internal/shutdown'
        assert self.headers['X-KeepSpace-Shutdown-Secret'] == secret
        self.send_response(202)
        self.end_headers()
        self.server.done = True
with HTTPServer(('127.0.0.1',int(env['PORT'])), Handler) as server:
    while not getattr(server, 'done', False):
        server.handle_request()
time.sleep(0.35)
import hashlib
with (Path(env['KEEPSPACE_USER_DATA_DIR'])/'cleanup').open('a') as file:
    print(hashlib.sha256(secret.encode()).hexdigest(), file=file)
"#,
        );
        let events = Mutex::new(Vec::new());
        s.run(rx, |event| {
            let mut seen = events.lock().unwrap();
            seen.push(event.status);
            match event.status {
                "ready" if seen.len() == 2 => s.restart().unwrap(),
                "ready" | "error" => {
                    s.quit();
                    s.quit();
                }
                _ => (),
            }
        });
        assert_eq!(
            *events.lock().unwrap(),
            ["starting", "ready", "starting", "starting", "ready"],
            "{}",
            fs::read_to_string(&s.log_path).unwrap()
        );
        let markers = fs::read_to_string(f.0.join("KeepSpace/cleanup")).unwrap();
        let lines: Vec<_> = markers.lines().collect();
        assert_eq!(lines.len(), 2);
        assert_ne!(lines[0], lines[1]);
        assert!(connect(s.port, POLL).is_err());
    }
}
