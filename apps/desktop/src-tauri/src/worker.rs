use std::{
    env,
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    net::{Ipv4Addr, TcpStream},
    path::{Path, PathBuf},
    sync::Mutex,
    thread,
    time::{Duration, Instant},
};

use crate::job::ManagedWorker;

const DEFAULT_PORT: u16 = 8787;
const PROBE_TIMEOUT: Duration = Duration::from_millis(400);

pub fn resolve_workspace_root() -> Option<PathBuf> {
    let saved =
        env::var_os("APPDATA").map(|base| PathBuf::from(base).join("KeepSpace/workspace.txt"));
    resolve_workspace_root_from(
        env::var_os("KEEPSPACE_ROOT").as_deref().map(Path::new),
        env::current_exe().ok().as_deref().and_then(Path::parent),
        env::current_dir().ok().as_deref(),
        saved.as_deref(),
    )
}

fn resolve_workspace_root_from(
    explicit: Option<&Path>,
    exe_dir: Option<&Path>,
    cwd: Option<&Path>,
    saved: Option<&Path>,
) -> Option<PathBuf> {
    let valid = |root: &Path| root.join("apps/worker/run.py").is_file();
    let found = explicit
        .into_iter()
        .chain(exe_dir.into_iter().chain(cwd).flat_map(Path::ancestors))
        .find(|root| valid(root));
    if let Some(root) = found {
        let root = std::path::absolute(root).ok()?;
        if let Some(path) = saved {
            if let Some(parent) = path.parent() {
                if let Err(err) = fs::create_dir_all(parent)
                    .and_then(|_| fs::write(path, root.to_string_lossy().as_bytes()))
                {
                    eprintln!("Could not save KeepSpace workspace: {err}");
                }
            }
        }
        return Some(root);
    }
    let contents = fs::read_to_string(saved?).ok()?;
    let root = PathBuf::from(contents.trim_start_matches('\u{feff}').trim());
    (root.is_absolute() && valid(&root)).then_some(root)
}

fn read_configured_port(root: &Path) -> u16 {
    let contents = fs::read_to_string(root.join(".env")).unwrap_or_default();
    contents
        .trim_start_matches('\u{feff}')
        .lines()
        .rev()
        .find_map(|line| {
            let (key, value) = line.split('#').next()?.split_once('=')?;
            if !key.trim().eq_ignore_ascii_case("PORT") {
                return None;
            }
            let value = value.trim();
            let value = match value.as_bytes().first()? {
                b'\'' => value.strip_prefix('\'')?.strip_suffix('\'')?,
                b'"' => value.strip_prefix('"')?.strip_suffix('"')?,
                _ => value,
            };
            if value.len() > 5 || !value.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            value.parse::<u16>().ok().filter(|p| *p > 0)
        })
        .unwrap_or(DEFAULT_PORT)
}

fn parse_health_response(response: &[u8]) -> bool {
    let Ok(text) = std::str::from_utf8(response) else {
        return false;
    };
    let Some((head, body)) = text.split_once("\r\n\r\n") else {
        return false;
    };
    let mut status = head
        .lines()
        .next()
        .unwrap_or_default()
        .split_ascii_whitespace();
    matches!(status.next(), Some("HTTP/1.0" | "HTTP/1.1"))
        && status.next() == Some("200")
        && serde_json::from_str::<serde_json::Value>(body).is_ok_and(|data| data["status"] == "ok")
}

fn is_worker_healthy(port: u16, timeout: Duration) -> bool {
    fn probe(port: u16, timeout: Duration) -> io::Result<bool> {
        let deadline = Instant::now() + timeout;
        let mut stream = TcpStream::connect_timeout(&(Ipv4Addr::LOCALHOST, port).into(), timeout)?;
        stream.set_write_timeout(Some(deadline.saturating_duration_since(Instant::now())))?;
        stream.write_all(
            b"GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
        )?;
        let mut response = [0u8; 16 * 1024];
        let mut used = 0;
        while used < response.len() {
            stream.set_read_timeout(Some(deadline.saturating_duration_since(Instant::now())))?;
            let n = stream.read(&mut response[used..])?;
            if n == 0 {
                return Ok(parse_health_response(&response[..used]));
            }
            used += n;
        }
        Ok(false)
    }
    probe(port, timeout).unwrap_or(false)
}

pub struct WorkerSupervisor {
    root: Option<PathBuf>,
    pub port: u16,
    state: Mutex<Lifecycle>,
}

#[derive(Default)]
struct Lifecycle {
    managed: Option<ManagedWorker>,
    stopped: bool,
}

impl WorkerSupervisor {
    pub fn new(root: Option<PathBuf>) -> Self {
        let port = root
            .as_deref()
            .map(read_configured_port)
            .unwrap_or(DEFAULT_PORT);
        Self {
            root,
            port,
            state: Mutex::default(),
        }
    }

    pub fn root(&self) -> io::Result<&Path> {
        self.root.as_deref().ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::NotFound,
                "未找到 KeepSpace 工作区，请设置 KEEPSPACE_ROOT 或从项目目录启动。",
            )
        })
    }

    pub fn log_path(&self) -> io::Result<PathBuf> {
        Ok(self.root()?.join("apps/worker/data/launcher.log"))
    }

    pub fn open_log(&self) -> io::Result<File> {
        let log = self.log_path()?;
        fs::create_dir_all(log.parent().unwrap())?;
        OpenOptions::new().create(true).append(true).open(log)
    }

    pub fn ensure_running(&self) -> io::Result<()> {
        if is_worker_healthy(self.port, PROBE_TIMEOUT) {
            // An existing external server is never adopted or stopped.
            return Ok(());
        }
        let worker = self.root()?.join("apps/worker");
        let python = worker.join(".venv/Scripts/python.exe");
        if !python.is_file() {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                format!("Missing {}", python.display()),
            ));
        }
        let log = self.open_log()?;
        {
            // Serialize process creation with quit, never the network probes or sleeps.
            let mut state = self.state.lock().unwrap();
            if state.stopped || state.managed.is_some() {
                return Ok(());
            }
            state.managed = Some(ManagedWorker::spawn(&python, &worker, log)?);
        }

        let deadline = Instant::now() + Duration::from_secs(15);
        loop {
            {
                let mut state = self.state.lock().unwrap();
                let Some(child) = &state.managed else {
                    return Ok(());
                };
                if let Some(code) = child.try_wait()? {
                    state.managed.take();
                    return Err(io::Error::other(format!(
                        "Worker exited during startup ({code})"
                    )));
                }
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                self.shutdown();
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "Worker failed to start in 15s",
                ));
            }
            if is_worker_healthy(self.port, PROBE_TIMEOUT.min(remaining)) {
                return Ok(());
            }
            thread::sleep(
                Duration::from_millis(150).min(deadline.saturating_duration_since(Instant::now())),
            );
        }
    }

    pub fn shutdown(&self) {
        let managed = {
            let mut state = self.state.lock().unwrap();
            state.stopped = true;
            state.managed.take()
        };
        drop(managed);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        net::TcpListener,
        sync::atomic::{AtomicUsize, Ordering},
    };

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

        fn workspace(&self, name: &str) -> PathBuf {
            let root = self.0.join(name);
            fs::create_dir_all(root.join("apps/worker")).unwrap();
            fs::write(root.join("apps/worker/run.py"), "").unwrap();
            root
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).unwrap();
        }
    }

    #[test]
    fn read_configured_port_defaults_on_missing_and_invalid_settings() {
        let fixture = Fixture::new();
        assert_eq!(read_configured_port(&fixture.0), DEFAULT_PORT);
        fs::write(fixture.0.join(".env"),
            "# PORT=12\nOTHER_PORT=1\nPORT=0\nPORT=-1\nPORT=65536\nPORT=123abc\nPORT='123\"\nPORT=+7\nPORT=").unwrap();
        assert_eq!(read_configured_port(&fixture.0), DEFAULT_PORT);
    }

    #[test]
    fn read_configured_port_supports_bom_quotes_comments_and_last_valid_setting() {
        let fixture = Fixture::new();
        for (text, port) in [
            ("\u{feff}PORT=1\r\n", 1),
            (" port = '65535' # high", 65535),
            ("PORT=80\n PORT = \"9234\"  # desktop\nPORT=99999", 9234),
        ] {
            fs::write(fixture.0.join(".env"), text).unwrap();
            assert_eq!(read_configured_port(&fixture.0), port);
        }
    }

    #[test]
    fn parse_health_response_requires_http_success_and_top_level_ok() {
        assert!(parse_health_response(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"extra\":1, \"status\": \"ok\"}"));
        assert!(parse_health_response(
            b"HTTP/1.0 200 OK\r\n\r\n{\"status\":\"ok\"}"
        ));
        for invalid in [
            "HTTP/1.1 2000 OK\r\n\r\n{\"status\":\"ok\"}",
            "HTTP/1.1 500 Error\r\n\r\n{\"status\":\"ok\"}",
            "HTTP/1.1 200 OK\r\n\r\n{\"status\":\"error\",\"other\":\"ok\"}",
            "HTTP/1.1 200 OK\r\n\r\n{\"nested\":{\"status\":\"ok\"}}",
            "HTTP/1.1 200 OK\r\n\r\n{\"status\":\"ok\"",
            "HTTP/1.1 200 OK\r\n{\"status\":\"ok\"}",
            "HTTP/1.1 200 OK\r\n\r\nnull",
            "",
        ] {
            assert!(!parse_health_response(invalid.as_bytes()), "{invalid}");
        }
    }

    #[test]
    fn resolve_workspace_root_from_honors_priority_and_persists_discoveries() {
        let fixture = Fixture::new();
        let explicit = fixture.workspace("explicit");
        let exe = fixture.workspace("exe");
        let cwd = fixture.workspace("cwd");
        let saved = fixture.0.join("settings/workspace.txt");
        let bin = exe.join("apps/desktop/src-tauri/target/release");
        let nested = cwd.join("apps/worker");
        for (env, dirs, expected) in [
            (Some(&explicit), Some(&bin), &explicit),
            (Some(&fixture.0), Some(&bin), &exe),
            (None, None, &cwd),
        ] {
            let found = resolve_workspace_root_from(
                env.map(PathBuf::as_path),
                dirs.map(PathBuf::as_path),
                Some(&nested),
                Some(&saved),
            );
            assert_eq!(found.as_ref(), Some(expected));
            assert_eq!(
                fs::read_to_string(&saved).unwrap(),
                expected.to_string_lossy()
            );
        }
    }

    #[test]
    fn resolve_workspace_root_from_reads_installed_workspace_and_rejects_stale_paths() {
        let fixture = Fixture::new();
        let root = fixture.workspace("中文路径");
        let saved = fixture.0.join("workspace.txt");
        let resolve = || resolve_workspace_root_from(None, None, None, Some(&saved));
        assert_eq!(resolve(), None);
        fs::write(&saved, format!("\u{feff}  {} \r\n", root.display())).unwrap();
        assert_eq!(resolve().as_ref(), Some(&root));
        fs::remove_file(root.join("apps/worker/run.py")).unwrap();
        assert_eq!(resolve(), None);
    }

    #[test]
    fn external_worker_is_probed_and_left_running_on_shutdown() {
        let server = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = server.local_addr().unwrap().port();
        let responder = thread::spawn(move || {
            for _ in 0..2 {
                let (mut stream, _) = server.accept().unwrap();
                let expected =
                    b"GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n";
                let mut request = vec![0; expected.len()];
                stream.read_exact(&mut request).unwrap();
                assert_eq!(request, expected);
                stream
                    .write_all(b"HTTP/1.1 200 OK\r\n\r\n{\"status\":\"ok\"}")
                    .unwrap();
            }
        });
        let mut supervisor = WorkerSupervisor::new(None);
        supervisor.port = port;
        supervisor.ensure_running().unwrap();
        assert!(supervisor.state.lock().unwrap().managed.is_none());
        supervisor.shutdown();
        assert!(is_worker_healthy(port, Duration::from_secs(2)));
        responder.join().unwrap();
    }
}
