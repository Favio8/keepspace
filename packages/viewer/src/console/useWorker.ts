/**
 * Worker connection lifecycle: discovery → health → pairing/token bootstrap → polling of
 * telemetry, spaces and jobs. Exposes an explicit offline / unauthorized state.
 * Polling pauses while the tab is hidden (one catch-up refresh on return) and a poll that
 * returns an identical snapshot does not touch state, so idle consoles never re-render.
 * Worker 连接生命周期：发现 → 健康检查 → 配对引导 → 轮询遥测/空间/任务。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { ApiClient, ApiError } from "../api/client";
import { ACTIVE_JOB_STATES, type EngineName, type HealthInfo, type JobStatus, type PairingInfo, type SpaceSummary } from "../api/types";
import {
  desktopRestartWorker,
  desktopWorkerState,
  isTauriDesktop,
  onDesktopWorkerState,
  type DesktopWorkerState,
} from "../desktop/tauriBridge";

export type ConnState = "connecting" | "online" | "offline" | "unauthorized";

const STARTUP_BACKOFF_MS = [250, 500, 1000, 3000, 5000] as const;

export interface WorkerHook {
  api: ApiClient;
  conn: ConnState;
  connError: string | null;
  desktopState: DesktopWorkerState | null;
  health: HealthInfo | null;
  pairing: PairingInfo | null;
  spaces: SpaceSummary[];
  spacesLoaded: boolean;
  jobs: JobStatus[];
  /**
   * Engines offered for new jobs: the pairing list merged with `/api/health`
   * `engines_available` (where newer Workers advertise e.g. "gsplat" cloud GPU training).
   */
  engines: EngineName[];
  connect(): Promise<void>;
  restartWorker(): Promise<void>;
  submitToken(token: string): Promise<void>;
  /** Saves a user-typed node address (`keepspace.apiBase`) and reconnects to it. */
  changeBase(url: string): Promise<void>;
  refreshPairing(): Promise<void>;
  refreshSpaces(): Promise<void>;
  refreshJobs(): Promise<void>;
}

const isActive = (j: JobStatus): boolean => ACTIVE_JOB_STATES.includes(j.status);
const hidden = (): boolean => typeof document !== "undefined" && document.hidden;

export function useWorker(onJobFinished: (job: JobStatus) => void): WorkerHook {
  const api = useMemo(() => new ApiClient(), []);
  const [conn, setConn] = useState<ConnState>("connecting");
  const [connError, setConnError] = useState<string | null>(null);
  const [desktopState, setDesktopState] = useState<DesktopWorkerState | null>(null);
  const [health, setHealth] = useState<HealthInfo | null>(null);
  const [pairing, setPairing] = useState<PairingInfo | null>(null);
  const [spaces, setSpaces] = useState<SpaceSummary[]>([]);
  const [spacesLoaded, setSpacesLoaded] = useState(false);
  const [jobs, setJobs] = useState<JobStatus[]>([]);
  const prevJobs = useRef(new Map<string, JobStatus["status"]>());
  /** First successful poll only records history (no toasts for jobs finished long ago). */
  const seededRef = useRef(false);
  const finishedRef = useRef(onJobFinished);
  finishedRef.current = onJobFinished;
  /** Serialized last snapshots: identical polls skip setState entirely. */
  const spacesSnap = useRef("");
  const jobsSnap = useRef("");
  const healthSnap = useRef("");
  /** Monotonic sequence guarding concurrent `connect()` calls and `changeBase()` switches. */
  const connectSeq = useRef(0);
  const baseGen = useRef(0);
  const connRef = useRef<ConnState>(conn);
  connRef.current = conn;
  const desktopStateRef = useRef<DesktopWorkerState | null>(desktopState);
  desktopStateRef.current = desktopState;
  const backoffIdx = useRef(0);
  const backoffTimer = useRef(0);

  const clearBackoff = useCallback(() => {
    if (backoffTimer.current) {
      window.clearTimeout(backoffTimer.current);
      backoffTimer.current = 0;
    }
  }, []);

  const handleErr = useCallback((err: unknown): void => {
    if (err instanceof ApiError && err.status === 401) {
      setConn("unauthorized");
      setConnError("需要配对 Token 才能访问此节点");
    } else if (err instanceof ApiError && err.offline) {
      if (desktopStateRef.current?.status === "starting") {
        setConn("connecting");
        setConnError(null);
      } else {
        setConn("offline");
        setConnError(err.message);
      }
    }
  }, []);

  const refreshPairing = useCallback(async () => {
    const gen = baseGen.current;
    try {
      const info = await api.pairingInfo();
      if (gen !== baseGen.current) return;
      setPairing(info);
    } catch (err) {
      if (gen === baseGen.current) handleErr(err);
    }
  }, [api, handleErr]);

  const refreshSpaces = useCallback(async () => {
    const gen = baseGen.current;
    try {
      const list = await api.listSpaces();
      if (gen !== baseGen.current) return;
      const snap = JSON.stringify(list);
      if (snap !== spacesSnap.current) {
        spacesSnap.current = snap;
        setSpaces(list);
      }
      setSpacesLoaded(true);
    } catch (err) {
      if (gen === baseGen.current) handleErr(err);
    }
  }, [api, handleErr]);

  const refreshJobs = useCallback(async () => {
    const gen = baseGen.current;
    try {
      const list = await api.listJobs(20);
      if (gen !== baseGen.current) return;
      const seeded = seededRef.current;
      let stageChanged = false;
      for (const j of list) {
        const before = prevJobs.current.get(j.job_id);
        const finishedNow = before !== undefined && ACTIVE_JOB_STATES.includes(before) && !isActive(j);
        // A fast job (MockEngine) can be created and finish between two polls: we never saw
        // it active, but it is new since the last poll and already terminal.
        const finishedUnseen = seeded && before === undefined && !isActive(j);
        if (finishedNow || finishedUnseen) finishedRef.current(j);
        else if (seeded && before !== j.status && isActive(j)) stageChanged = true;
        prevJobs.current.set(j.job_id, j.status);
      }
      seededRef.current = true;
      // Stage transitions (e.g. TRAINING → EXPORTING) may come with a freshly published
      // progressive preview: pick up the new / updated space right away.
      if (stageChanged) void refreshSpaces();
      const snap = JSON.stringify(list);
      if (snap !== jobsSnap.current) {
        jobsSnap.current = snap;
        setJobs(list);
      }
    } catch (err) {
      if (gen === baseGen.current) handleErr(err);
    }
  }, [api, handleErr, refreshSpaces]);

  const connectRef = useRef<() => Promise<void>>(async () => undefined);

  const connect = useCallback(async () => {
    const seq = ++connectSeq.current;
    clearBackoff();
    setConn("connecting");
    setConnError(null);
    if (isTauriDesktop() && desktopStateRef.current === null) {
      const initial = await desktopWorkerState();
      if (seq !== connectSeq.current) return;
      if (initial) {
        desktopStateRef.current = initial;
        setDesktopState(initial);
      }
    }
    try {
      const h = await api.discover();
      if (seq !== connectSeq.current) return;
      const info = await api.bootstrap();
      if (seq !== connectSeq.current) return;
      backoffIdx.current = 0;
      setHealth(h);
      setPairing(info);
      setConn("online");
      setConnError(null);
      await Promise.all([refreshSpaces(), refreshJobs()]);
    } catch (err) {
      if (seq !== connectSeq.current) return;
      if (err instanceof ApiError && err.status === 401) {
        // Remote LAN browser: health is public, pairing needs the token.
        backoffIdx.current = 0;
        if (api.token) api.setToken(null);
        setConn("unauthorized");
        setConnError("请输入节点终端中显示的配对 Token");
      } else if (desktopStateRef.current?.status === "starting") {
        // Desktop cold-start: keep UI in "connecting" with fast backoff instead of flashing offline.
        setConn("connecting");
        setConnError(null);
        const delay = STARTUP_BACKOFF_MS[Math.min(backoffIdx.current, STARTUP_BACKOFF_MS.length - 1)]!;
        backoffIdx.current++;
        backoffTimer.current = window.setTimeout(() => {
          backoffTimer.current = 0;
          void connectRef.current();
        }, delay);
      } else {
        setConn("offline");
        const desktopMsg = desktopStateRef.current?.status === "error" ? desktopStateRef.current.message : null;
        setConnError(desktopMsg ?? (err instanceof Error ? err.message : String(err)));
      }
    }
  }, [api, clearBackoff, refreshJobs, refreshSpaces]);
  connectRef.current = connect;

  const restartWorker = useCallback(async () => {
    clearBackoff();
    backoffIdx.current = 0;
    const starting: DesktopWorkerState = { status: "starting" };
    desktopStateRef.current = starting;
    setDesktopState(starting);
    setConn("connecting");
    setConnError(null);
    try {
      await desktopRestartWorker();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const failed: DesktopWorkerState = { status: "error", message: msg };
      desktopStateRef.current = failed;
      setDesktopState(failed);
      setConn("offline");
      setConnError(msg);
      return;
    }
    void connect();
  }, [clearBackoff, connect]);

  const submitToken = useCallback(async (token: string) => {
    api.setToken(token.trim());
    backoffIdx.current = 0;
    await connect();
  }, [api, connect]);

  const changeBase = useCallback(async (url: string) => {
    baseGen.current++;
    backoffIdx.current = 0;
    seededRef.current = false;
    prevJobs.current.clear();
    spacesSnap.current = "";
    jobsSnap.current = "";
    healthSnap.current = "";
    setSpaces([]);
    setSpacesLoaded(false);
    setJobs([]);
    setPairing(null);
    setHealth(null);
    api.preferBase(url);
    await connect();
  }, [api, connect]);

  // Subscribe to Tauri desktop managed Worker lifecycle events (`ks:worker-state`).
  useEffect(() => {
    if (!isTauriDesktop()) return;
    const applyState = (st: DesktopWorkerState): void => {
      desktopStateRef.current = st;
      setDesktopState(st);
      if (st.status === "starting") {
        backoffIdx.current = 0;
        if (connRef.current !== "online") {
          setConn("connecting");
          setConnError(null);
        }
      } else if (st.status === "ready") {
        clearBackoff();
        backoffIdx.current = 0;
        void connectRef.current();
      } else if (st.status === "error") {
        clearBackoff();
        if (connRef.current !== "online") {
          connectSeq.current++;
          setConn("offline");
          setConnError(st.message ?? "算力节点启动失败");
        }
      }
    };
    const off = onDesktopWorkerState(applyState);
    void desktopWorkerState().then((st) => {
      if (st) applyState(st);
    });
    return () => {
      off();
      clearBackoff();
    };
  }, [clearBackoff]);

  useEffect(() => {
    void connect();
    return () => clearBackoff();
  }, [clearBackoff, connect]);

  // Back from a hidden tab: catch up immediately when online, or reconnect immediately when offline.
  useEffect(() => {
    if (conn !== "online" && conn !== "offline") return;
    const onVis = (): void => {
      if (hidden()) return;
      if (conn === "online") {
        void refreshJobs();
        void refreshSpaces();
      } else if (conn === "offline") {
        void connect();
      }
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [conn, connect, refreshJobs, refreshSpaces]);

  // Telemetry every 8 s (health too: engine availability, e.g. a cloud GPU coming online).
  useEffect(() => {
    if (conn !== "online") return;
    const gen = baseGen.current;
    const t = window.setInterval(() => {
      if (hidden()) return;
      api.pairingInfo().then((info) => {
        if (gen === baseGen.current) setPairing(info);
      }, (err) => {
        if (gen === baseGen.current) handleErr(err);
      });
      api.health().then((h) => {
        if (gen !== baseGen.current) return;
        const snap = JSON.stringify(h);
        if (snap === healthSnap.current) return;
        healthSnap.current = snap;
        setHealth(h);
      }, () => undefined);
    }, 8000);
    return () => window.clearInterval(t);
  }, [api, conn, handleErr]);

  const engines = useMemo(() => mergeEngines(pairing?.available_engines, health?.engines_available), [pairing, health]);

  // Jobs: 1.5 s while anything is running, 6 s otherwise
  const anyActive = jobs.some(isActive);
  useEffect(() => {
    if (conn !== "online") return;
    const t = window.setInterval(() => !hidden() && void refreshJobs(), anyActive ? 1500 : 6000);
    return () => window.clearInterval(t);
  }, [conn, anyActive, refreshJobs]);

  // Spaces: Vault is the source of truth and may change on disk; rescan every 20 s.
  // While a new space is still TRAINING without a listed space, rescan every 4 s so its
  // progressive preview shows up as soon as the Worker publishes it.
  const awaitingPreview = jobs.some((j) => j.status === "TRAINING" && !spaces.some((s) => s.id === j.space_id));
  useEffect(() => {
    if (conn !== "online") return;
    const t = window.setInterval(() => !hidden() && void refreshSpaces(), awaitingPreview ? 4000 : 20_000);
    return () => window.clearInterval(t);
  }, [conn, awaitingPreview, refreshSpaces]);

  // Auto-retry while offline (probe all candidates including preferred & desktop URL without flashing UI).
  useEffect(() => {
    if (conn !== "offline") return;
    const t = window.setInterval(() => {
      if (hidden()) return;
      api.discover().then(() => void connect(), () => undefined);
    }, 10_000);
    return () => window.clearInterval(t);
  }, [api, conn, connect]);

  return {
    api,
    conn,
    connError,
    desktopState,
    health,
    pairing,
    spaces,
    spacesLoaded,
    jobs,
    engines,
    connect,
    restartWorker,
    submitToken,
    changeBase,
    refreshPairing,
    refreshSpaces,
    refreshJobs,
  };
}

/** Union of both engine lists, de-duplicated, pairing order first. */
export function mergeEngines(...lists: Array<readonly EngineName[] | null | undefined>): EngineName[] {
  const out: EngineName[] = [];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const e of list as readonly unknown[]) if (typeof e === "string" && e !== "" && !out.includes(e as EngineName)) out.push(e as EngineName);
  }
  return out;
}
