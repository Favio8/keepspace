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

export type ConnState = "connecting" | "online" | "offline" | "unauthorized";

export interface WorkerHook {
  api: ApiClient;
  conn: ConnState;
  connError: string | null;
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

  const handleErr = useCallback((err: unknown): void => {
    if (err instanceof ApiError && err.status === 401) {
      setConn("unauthorized");
      setConnError("需要配对 Token 才能访问此节点");
    } else if (err instanceof ApiError && err.offline) {
      setConn("offline");
      setConnError(err.message);
    }
  }, []);

  const refreshPairing = useCallback(async () => {
    try {
      const info = await api.pairingInfo();
      setPairing(info);
    } catch (err) {
      handleErr(err);
    }
  }, [api, handleErr]);

  const refreshSpaces = useCallback(async () => {
    try {
      const list = await api.listSpaces();
      const snap = JSON.stringify(list);
      if (snap !== spacesSnap.current) {
        spacesSnap.current = snap;
        setSpaces(list);
      }
      setSpacesLoaded(true);
    } catch (err) {
      handleErr(err);
    }
  }, [api, handleErr]);

  const refreshJobs = useCallback(async () => {
    try {
      const list = await api.listJobs(20);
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
      handleErr(err);
    }
  }, [api, handleErr, refreshSpaces]);

  const connect = useCallback(async () => {
    setConn("connecting");
    setConnError(null);
    try {
      setHealth(await api.discover());
      setPairing(await api.bootstrap());
      setConn("online");
      await Promise.all([refreshSpaces(), refreshJobs()]);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        // Remote LAN browser: health is public, pairing needs the token.
        if (api.token) api.setToken(null);
        setConn("unauthorized");
        setConnError("请输入节点终端中显示的配对 Token");
      } else {
        setConn("offline");
        setConnError(err instanceof Error ? err.message : String(err));
      }
    }
  }, [api, refreshJobs, refreshSpaces]);

  const submitToken = useCallback(async (token: string) => {
    api.setToken(token.trim());
    await connect();
  }, [api, connect]);

  const changeBase = useCallback(async (url: string) => {
    api.preferBase(url);
    await connect();
  }, [api, connect]);

  useEffect(() => {
    void connect();
  }, [connect]);

  // Back from a hidden tab: catch up once immediately instead of waiting for the next tick.
  useEffect(() => {
    if (conn !== "online") return;
    const onVis = (): void => {
      if (hidden()) return;
      void refreshJobs();
      void refreshSpaces();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [conn, refreshJobs, refreshSpaces]);

  // Telemetry every 8 s (health too: engine availability, e.g. a cloud GPU coming online).
  const healthSnap = useRef("");
  useEffect(() => {
    if (conn !== "online") return;
    const t = window.setInterval(() => {
      if (hidden()) return;
      api.pairingInfo().then(setPairing, handleErr);
      api.health().then((h) => {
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

  // Auto-retry while offline (Worker might just be starting)
  useEffect(() => {
    if (conn !== "offline") return;
    const t = window.setInterval(() => {
      if (hidden()) return;
      api.health().then(() => void connect(), () => undefined);
    }, 10_000);
    return () => window.clearInterval(t);
  }, [api, conn, connect]);

  return { api, conn, connError, health, pairing, spaces, spacesLoaded, jobs, engines, connect, submitToken, changeBase, refreshPairing, refreshSpaces, refreshJobs };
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
