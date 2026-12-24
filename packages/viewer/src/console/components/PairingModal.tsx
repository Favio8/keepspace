/**
 * Pairing QR & Dual-Mode Remote Access modal:
 * - Scannable QR for `qr_payload` + live route status pills (LAN / Tailscale / Cloudflare / Custom)
 * - Copyable addresses & masked pairing code
 * - Interactive Cloudflare Tunnel (1-click cloudflared install + start/stop), Tailscale status,
 *   and Windows Keep-Awake toggle on direct localhost (read-only when opened remotely).
 * `qrcode-generator` is fetched on first open (separate chunk), not at console startup.
 */
import type { JSX } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { ApiError, type ApiClient } from "../../api/client";
import type { PairingInfo, RemoteAccessStatus } from "../../api/types";
import { Icon } from "./Icon";
import { Modal } from "./Modal";

type QrFactory = typeof import("qrcode-generator");
type BusyAction = null | "install" | "start" | "stop" | "keepAwake";

const FORBIDDEN_NOTE = "请在家里电脑本机浏览器中开启或关闭远程通道";

function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]" || h === "tauri.localhost";
}

function isDirectLocalhost(apiBaseUrl: string): boolean {
  if (typeof window === "undefined") return false;
  if (!isLoopbackHost(window.location.hostname)) return false;
  try {
    return isLoopbackHost(new URL(apiBaseUrl).hostname);
  } catch {
    return false;
  }
}

function qrPath(qrcode: QrFactory, text: string): { size: number; d: string } {
  const utf8 = qrcode.stringToBytesFuncs?.["UTF-8"];
  qrcode.stringToBytes = utf8 ?? ((s: string) => Array.from(new TextEncoder().encode(s)));
  const qr = qrcode(0, "M");
  qr.addData(text, "Byte");
  qr.make();
  const n = qr.getModuleCount();
  let d = "";
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c} ${r}h1v1h-1z`;
  }
  return { size: n, d };
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall back */
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  const ok = document.execCommand("copy");
  ta.remove();
  return ok;
}

function CopyField({ label, value, secret }: { label: string; value: string; secret?: boolean }): JSX.Element {
  const [copied, setCopied] = useState(false);
  const [reveal, setReveal] = useState(!secret);
  const timerRef = useRef(0);
  useEffect(() => () => {
    if (timerRef.current) window.clearTimeout(timerRef.current);
  }, []);
  const shown = reveal ? value : `${value.slice(0, 5)}${"•".repeat(Math.max(4, value.length - 9))}${value.slice(-4)}`;
  return (
    <div class="ks-copyfield">
      <span class="ks-copyfield__label">{label}</span>
      <div class="ks-copyfield__row">
        {secret ? (
          <button
            type="button"
            class="ks-copyfield__secret mono"
            aria-pressed={reveal}
            aria-label={reveal ? `隐藏${label}` : `显示${label}`}
            title={reveal ? "点击隐藏" : "点击显示"}
            onClick={() => setReveal((r) => !r)}
          >
            {shown}
          </button>
        ) : (
          <code class="mono">{shown}</code>
        )}
        <button
          type="button"
          class="ks-iconbtn ks-iconbtn--sm"
          aria-label={`复制${label}`}
          onClick={async () => {
            if (await copyText(value)) {
              setCopied(true);
              if (timerRef.current) window.clearTimeout(timerRef.current);
              timerRef.current = window.setTimeout(() => {
                timerRef.current = 0;
                setCopied(false);
              }, 1600);
            }
          }}
        >
          <Icon name={copied ? "check" : "copy"} size={15} />
        </button>
      </div>
    </div>
  );
}

function tunnelReadOnlyBadge(remote: RemoteAccessStatus): { text: string; tone: "online" | "warn" | "error" | "muted" } {
  if (!remote.cloudflared_available) return { text: "未安装组件", tone: "muted" };
  if (remote.tunnel_state === "running") return { text: "已开启", tone: "online" };
  if (remote.tunnel_state === "starting") return { text: "建立中…", tone: "warn" };
  if (remote.tunnel_state === "error") return { text: "连接异常", tone: "error" };
  return { text: "未开启", tone: "muted" };
}

export interface PairingModalProps {
  info: PairingInfo;
  api: ApiClient;
  onRefreshPairing(): Promise<void>;
  onClose(): void;
}

export function PairingModal({ info, api, onRefreshPairing, onClose }: PairingModalProps): JSX.Element {
  const [qr, setQr] = useState<{ size: number; d: string } | null>(null);
  const [qrError, setQrError] = useState(false);
  const [localRemote, setLocalRemote] = useState<RemoteAccessStatus | null>(null);
  const [busy, setBusy] = useState<BusyAction>(null);
  const [forbidden, setForbidden] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const aliveRef = useRef(true);
  const busyRef = useRef(false);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const remote = localRemote ?? info.remote ?? null;
  const directLocal = isDirectLocalhost(api.baseUrl);
  const canControl = directLocal && !forbidden;

  // Clear optimistic localRemote only when server-reported `info.remote` actually changes.
  const remoteJson = JSON.stringify(info.remote ?? null);
  const prevRemoteJson = useRef(remoteJson);
  useEffect(() => {
    if (remoteJson !== prevRemoteJson.current) {
      prevRemoteJson.current = remoteJson;
      setLocalRemote(null);
    }
  }, [remoteJson]);

  // Refresh pairing info once on open so QR & remote tunnel status are always up to date.
  useEffect(() => {
    void onRefreshPairing();
  }, [onRefreshPairing]);

  // Poll while the tunnel is negotiating so QR & status flip to running promptly.
  const tunnelStarting = remote?.tunnel_state === "starting";
  useEffect(() => {
    if (!tunnelStarting) return;
    const t = window.setInterval(() => {
      void onRefreshPairing();
    }, 2000);
    return () => window.clearInterval(t);
  }, [tunnelStarting, onRefreshPairing]);

  useEffect(() => {
    let alive = true;
    import("qrcode-generator")
      .then((m) => {
        if (!alive) return;
        setQrError(false);
        setQr(qrPath(m.default, info.qr_payload));
      })
      .catch(() => {
        if (alive) setQrError(true);
      });
    return () => {
      alive = false;
    };
  }, [info.qr_payload]);

  const runRemoteAction = async (kind: Exclude<BusyAction, null>, action: () => Promise<RemoteAccessStatus>): Promise<void> => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(kind);
    setActionError(null);
    try {
      const next = await action();
      if (!aliveRef.current) return;
      setLocalRemote(next);
      await onRefreshPairing();
    } catch (err) {
      if (!aliveRef.current) return;
      if (err instanceof ApiError && (err.status === 403 || err.code === "ERR_FORBIDDEN")) {
        setForbidden(true);
      } else {
        setActionError(err instanceof ApiError ? err.message : err instanceof Error ? err.message : String(err));
        void onRefreshPairing();
      }
    } finally {
      busyRef.current = false;
      if (aliveRef.current) setBusy(null);
    }
  };

  const routes: string[] = ["家中高速"];
  if (remote?.tailscale_url) routes.push("Tailscale 远程");
  if (remote?.tunnel_state === "running" && remote.tunnel_url) routes.push("出门远程通道");
  if (remote?.custom_url) routes.push("自定义远程");

  const isInstalling = busy === "install";
  const isStarting = busy === "start" || remote?.tunnel_state === "starting";
  const isStopping = busy === "stop";
  const isRunning = remote?.tunnel_state === "running";
  const gentleError = actionError ?? (remote?.tunnel_state === "error" ? remote.last_error : null);

  return (
    <Modal
      title="手机配对与出门远程"
      subtitle="手机扫码一次，在家自动走高速内网，出门自动切换远程通道"
      width={700}
      onClose={onClose}
    >
      <div class="ks-pairing">
        <div class="ks-pairing__left">
          <div class="ks-pairing__qr">
            {qr ? (
              <svg viewBox={`-2 -2 ${qr.size + 4} ${qr.size + 4}`} shape-rendering="crispEdges" role="img" aria-label="配对二维码">
                <rect x={-2} y={-2} width={qr.size + 4} height={qr.size + 4} fill="#ffffff" />
                <path d={qr.d} fill="#1C1917" />
              </svg>
            ) : (
              <div class="ks-pairing__qr-placeholder" role="img" aria-label={qrError ? "二维码生成失败" : "正在生成二维码"}>
                {qrError ? <span>二维码生成失败，请复制地址与配对码手动配对</span> : <span class="ks-loading__ring" />}
              </div>
            )}
            <div class="ks-pairing__node">
              <span class="ks-dot ks-dot--online" />
              <span>{info.node_name}</span>
            </div>
          </div>
          <div class="ks-pairing__routes" aria-label="可用连接通道">
            {routes.map((label) => (
              <span class="ks-route-pill" key={label}>
                <span class="ks-route-pill__dot" aria-hidden="true" />
                <span>{label}</span>
              </span>
            ))}
          </div>
        </div>

        <div class="ks-pairing__fields">
          <div class="ks-pairing__copies">
            <CopyField label="家中地址" value={info.base_url} />
            {remote?.tunnel_url && <CopyField label="远程地址" value={remote.tunnel_url} />}
            {remote?.tailscale_url && <CopyField label="Tailscale 地址" value={remote.tailscale_url} />}
            {remote?.custom_url && remote.custom_url !== remote.tunnel_url && (
              <CopyField label="自定义地址" value={remote.custom_url} />
            )}
            <CopyField label="配对码" value={info.token} secret />
          </div>

          {remote ? (
            <section class="ks-remote" aria-label="出门远程访问">
              <div class="ks-remote__head">
                <h3 class="ks-remote__title">出门远程访问</h3>
                {!canControl && <span class="ks-remote__badge ks-remote__badge--muted">仅本机可更改</span>}
              </div>

              {!canControl && (
                <p class="ks-remote__notice" role="status">
                  {FORBIDDEN_NOTE}
                </p>
              )}

              <div class="ks-remote__block">
                <div class="ks-remote__row">
                  <div class="ks-remote__copy">
                    <span class="ks-remote__label">免安装远程通道（Cloudflare）</span>
                  </div>
                  {canControl ? (
                    !remote.cloudflared_available ? (
                      <button
                        type="button"
                        class="ks-btn ks-btn--secondary ks-btn--sm"
                        disabled={busy !== null}
                        onClick={() => void runRemoteAction("install", () => api.installCloudflared())}
                      >
                        {isInstalling && <span class="ks-spinner" aria-hidden="true" />}
                        {isInstalling ? "正在下载组件…" : "一键下载远程组件"}
                      </button>
                    ) : isStarting ? (
                      <button type="button" class="ks-btn ks-btn--secondary ks-btn--sm" disabled>
                        <span class="ks-spinner" aria-hidden="true" />
                        正在建立加密通道…
                      </button>
                    ) : isRunning ? (
                      <button
                        type="button"
                        class="ks-btn ks-btn--secondary ks-btn--sm"
                        disabled={busy !== null}
                        onClick={() => void runRemoteAction("stop", () => api.stopTunnel())}
                      >
                        {isStopping && <span class="ks-spinner" aria-hidden="true" />}
                        {isStopping ? "正在关闭通道…" : "关闭远程通道"}
                      </button>
                    ) : (
                      <button
                        type="button"
                        class="ks-btn ks-btn--primary ks-btn--sm"
                        disabled={busy !== null}
                        onClick={() => void runRemoteAction("start", () => api.startTunnel())}
                      >
                        开启出门远程
                      </button>
                    )
                  ) : (
                    (() => {
                      const b = tunnelReadOnlyBadge(remote);
                      return <span class={`ks-remote__badge ks-remote__badge--${b.tone}`}>{b.text}</span>;
                    })()
                  )}
                </div>
                {gentleError && (
                  <p class="ks-remote__error" role="alert">
                    {gentleError}
                  </p>
                )}
                <p class="ks-remote__hint">
                  开启后手机无需装额外软件，扫码即可用 5G 连回家；重启电脑后如地址变化，回家连一次 Wi-Fi 会自动更新。
                </p>
              </div>

              <div class="ks-remote__block ks-remote__tailscale">
                <span class={`ks-dot ${remote.tailscale_url ? "ks-dot--online" : "ks-dot--muted"}`} aria-hidden="true" />
                <span>
                  {remote.tailscale_url
                    ? "Tailscale 已就绪（重启电脑地址不变，已自动写入二维码）"
                    : "可选 · 安装 Tailscale 可获得重启不变的固定远程地址"}
                </span>
              </div>

              <div class="ks-remote__block ks-remote__row">
                <div class="ks-remote__copy">
                  <span class="ks-remote__label">在家值守（熄屏不断网）</span>
                  <small class="ks-remote__sub">允许屏幕熄灭省电，保持电脑联网待命，出门随时传视频</small>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={remote.keep_awake}
                  aria-label="在家值守（熄屏不断网）"
                  class={`ks-switch${remote.keep_awake ? " is-on" : ""}`}
                  disabled={!canControl || busy !== null}
                  onClick={() =>
                    void runRemoteAction("keepAwake", () => api.updateRemoteSettings({ keep_awake: !remote.keep_awake }))
                  }
                >
                  <span class="ks-switch__thumb" />
                </button>
              </div>
            </section>
          ) : (
            <div class="ks-tip">
              <Icon name="sparkle" size={16} />
              <p>
                手机和电脑需在同一 Wi-Fi 下。升级家里电脑的 KeepSpace Worker 后，可在此一键开启出门远程通道与在家值守。
              </p>
            </div>
          )}

          <div class="ks-pairing__meta mono">
            <span>{info.lan_ip}:{info.port}</span>
            <span>·</span>
            <span>引擎 {info.engine}</span>
            <span>·</span>
            <span>v{info.version}</span>
          </div>
        </div>
      </div>
    </Modal>
  );
}
