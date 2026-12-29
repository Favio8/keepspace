use crate::job::ManagedWorker;
use serde::Serialize;
use std::{
    env,
    ffi::OsString,
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    net::{Ipv4Addr, TcpStream},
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
const LIVENESS_TIMEOUT: Duration = Duration::from_secs(2);
const POLL: Duration = Duration::from_millis(200);
const GRACE: Duration = Duration::from_secs(32);
const HUNG_GRACE: Duration = Duration::from_secs(3);
const MAX_LOG_BYTES: u64 = 5 * 1024 * 1024;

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
    deadline: Instant,
    hard_stop: Instant,
    message: String,
}

impl StartupWindow {
    fn new(now: Instant) -> Self {
        Self {
            deadline: now + Duration::from_secs(30),
            hard_stop: now + Duration::from_secs(1800),
            message: String::new(),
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
    progress: ProgressFile,
    process: ManagedWorker,
    secret: String,
    ready: bool,
}

impl Child {
    // Keep the Job handle alive until both the venv launcher and server are gone.
    fn shutdown(self, port: u16, grace: Duration) -> bool {
        if !self.ready {
            // Never passed health check; skip the 32s HTTP graceful shutdown loop.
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
            if matches!(self.process.try_wait(), Ok(Some(_))) {
                if connect(port, POLL.min(remaining)).is_err() {
                    return true;
                }
            } else if !delivered {
                // Quit may arrive while Python is still importing modules.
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

pub enum Action {
    Restart,
    Quit,
}

pub struct WorkerSupervisor {
    runtime: Option<Runtime>,
    pub port: u16,
    pub log_path: PathBuf,
    current: Mutex<WorkerState>,
    control: Sender<Action>,
    restarting: AtomicBool,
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
        Self::from_runtime(runtime, roaming)
    }

    fn from_runtime(runtime: Option<Runtime>, roaming: PathBuf) -> (Self, Receiver<Action>) {
        let port = runtime
            .as_ref()
            .map_or(DEFAULT_PORT, |r| r.port(env::var("PORT").ok().as_deref()));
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
                port,
                log_path,
                control,
                current: Mutex::new(WorkerState {
                    status: "starting",
                    message: None,
                    port,
                }),
                restarting: AtomicBool::new(true),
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
        if self.quitting.load(Ordering::Acquire) {
            return Ok(());
        }
        self.restart_requested.store(true, Ordering::SeqCst);
        if !self.restarting.swap(true, Ordering::SeqCst) {
            self.control
                .send(Action::Restart)
                .map_err(io::Error::other)?;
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

    fn ensure_running(
        &self,
        child: &mut Option<Child>,
        on_progress: impl Fn(String),
    ) -> io::Result<()> {
        let runtime = self.runtime()?;
        if healthy(self.port, PROBE_TIMEOUT) {
            // Never send shutdown to an external worker, including on restart.
            return Ok(());
        }
        if connect(self.port, POLL).is_ok() {
            return Err(io::Error::new(
                io::ErrorKind::AddrInUse,
                format!(
                    "端口 {} 已被占用，无法验证 KeepSpace 节点。请检查 PORT。",
                    self.port
                ),
            ));
        }
        if self.quitting.load(Ordering::Acquire) || self.restart_requested.load(Ordering::Acquire) {
            return Ok(());
        }
        rotate_log_if_needed(&self.log_path, MAX_LOG_BYTES);
        let managed = child.insert(runtime.spawn(self.port, self.open_log()?)?);
        let mut startup = StartupWindow::new(Instant::now());
        while !self.quitting.load(Ordering::Acquire)
            && !self.restart_requested.load(Ordering::Acquire)
        {
            if let Some(code) = managed.process.try_wait()? {
                return Err(io::Error::other(format!(
                    "算力节点启动失败（退出码 {code}），请查看运行日志。"
                )));
            }
            if let Ok(message) = fs::read_to_string(&managed.progress.0) {
                if startup.advance(Instant::now(), message) {
                    on_progress(startup.message.clone());
                }
            }
            let remaining = startup.deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "算力节点启动或恢复超时，请检查磁盘及日志。".to_string(),
                ));
            }
            if healthy(self.port, PROBE_TIMEOUT.min(remaining)) {
                managed.ready = true;
                return Ok(());
            }
            thread::sleep(POLL.min(startup.deadline.saturating_duration_since(Instant::now())));
        }
        Ok(())
    }

    fn stop(&self, child: &mut Option<Child>) {
        self.stop_with_grace(child, GRACE);
    }

    fn stop_with_grace(&self, child: &mut Option<Child>, grace: Duration) {
        if let Some(child) = child.take() {
            if !child.shutdown(self.port, grace) {
                self.report(format!(
                    "算力节点未在 {} 秒内退出，已关闭进程组。请检查云端 GPU 状态。",
                    grace.as_secs()
                ));
            }
        }
    }

    // Only this background thread ever owns the job. The UI reads snapshots and
    // sends requests, so startup, watchdog, restart and exit cannot race a drop.
    pub fn run(&self, rx: Receiver<Action>, notify: impl Fn(WorkerState)) {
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
        let mut child = None;
        'launch: while !self.quitting.load(Ordering::Acquire) {
            publish("starting", None);
            self.stop(&mut child);
            if self.quitting.load(Ordering::Acquire) {
                break;
            }
            self.restart_requested.store(false, Ordering::SeqCst);
            let result = self.ensure_running(&mut child, |msg| publish("starting", Some(msg)));
            if self.quitting.load(Ordering::Acquire) {
                break;
            }
            if self.restart_requested.swap(false, Ordering::SeqCst) {
                self.stop(&mut child);
                continue 'launch;
            }
            if result.is_err() {
                self.stop(&mut child);
            }
            if self.quitting.load(Ordering::Acquire) {
                break;
            }
            self.restarting.store(false, Ordering::SeqCst);
            if self.restart_requested.load(Ordering::SeqCst)
                && !self.restarting.swap(true, Ordering::SeqCst)
            {
                self.restart_requested.store(false, Ordering::SeqCst);
                continue 'launch;
            }
            let mut is_ready = result.is_ok();
            match result {
                Ok(()) => publish("ready", None),
                Err(err) => publish("error", Some(err.to_string())),
            }
            let mut tick: u32 = 0;
            let mut health_failures: u32 = 0;
            loop {
                match rx.recv_timeout(Duration::from_secs(8)) {
                    Ok(Action::Quit) | Err(RecvTimeoutError::Disconnected) => break 'launch,
                    Ok(Action::Restart) => continue 'launch,
                    Err(RecvTimeoutError::Timeout) => {
                        if let Some(managed) = &child {
                            match managed.process.try_wait() {
                                Ok(None) => (),
                                Ok(Some(code)) => {
                                    child.take();
                                    is_ready = false;
                                    publish(
                                        "error",
                                        Some(format!(
                                            "算力节点意外退出（{code}），请重启算力节点。"
                                        )),
                                    );
                                    continue;
                                }
                                Err(err) => {
                                    self.stop(&mut child);
                                    is_ready = false;
                                    publish("error", Some(err.to_string()));
                                    continue;
                                }
                            }
                        }
                        if !is_ready {
                            continue;
                        }
                        tick = tick.wrapping_add(1);
                        if tick % 3 == 0 {
                            if healthy(self.port, LIVENESS_TIMEOUT) {
                                health_failures = 0;
                            } else {
                                health_failures += 1;
                                if health_failures >= 2 {
                                    let had_child = child.is_some();
                                    is_ready = false;
                                    health_failures = 0;
                                    let msg = if had_child {
                                        "算力节点健康检查连续失败，已停止进程，请重启算力节点。"
                                    } else {
                                        "外部算力节点已失去响应，请重启算力节点。"
                                    };
                                    publish("error", Some(msg.to_owned()));
                                    if had_child {
                                        self.stop_with_grace(&mut child, HUNG_GRACE);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        self.stop(&mut child);
        self.finished.store(true, Ordering::Release);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{net::TcpListener, sync::atomic::AtomicUsize};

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
            fs::remove_dir_all(&self.0).unwrap();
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
        let (supervisor, _) = WorkerSupervisor::from_runtime(Some(standalone), f.0.clone());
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
        let (mut s, _) = WorkerSupervisor::from_runtime(Some(f.standalone()), f.0.clone());
        let server = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        s.port = server.local_addr().unwrap().port();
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
        let (s, rx) = WorkerSupervisor::from_runtime(None, f.0.clone());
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

    #[test]
    fn external_worker_only_receives_health_probes() {
        let f = Fixture::new();
        let (mut s, rx) = WorkerSupervisor::from_runtime(Some(f.standalone()), f.0.clone());
        let server = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        s.port = server.local_addr().unwrap().port();
        let responder = thread::spawn(move || {
            for _ in 0..2 {
                let (mut stream, _) = server.accept().unwrap();
                let expected =
                    b"GET /api/health HTTP/1.0\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n";
                let mut request = vec![0; expected.len()];
                stream.read_exact(&mut request).unwrap();
                assert_eq!(request, expected);
                stream.write_all(HEALTH.as_bytes()).unwrap();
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

    fn managed_fixture(f: &Fixture, script: &str) -> (WorkerSupervisor, Receiver<Action>) {
        let mut runtime = f.standalone();
        let base = Path::new(env!("CARGO_MANIFEST_DIR"));
        runtime.python = base.join("resources/bundle/python/python.exe");
        if !runtime.python.is_file() {
            runtime.python = base.join("../../worker/.venv/Scripts/python.exe");
        }
        fs::write(runtime.worker.join("run.py"), script).unwrap();
        let (mut s, rx) = WorkerSupervisor::from_runtime(Some(runtime), f.0.clone());
        s.port = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        (s, rx)
    }

    #[test]
    fn watchdog_reports_unexpected_exit() {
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
        s.run(rx, |event| {
            seen.lock().unwrap().push(event.status);
            if event.status == "error" {
                s.quit();
            }
        });
        assert_eq!(*seen.lock().unwrap(), ["starting", "ready", "error"]);
        assert!(s.state().message.unwrap().contains("42"));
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
            ["starting", "ready", "starting", "ready"],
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
