/**
 * Disconnected / unauthorized state with retry, token entry, a custom node address
 * (persisted as `keepspace.apiBase`) and the local Demo Scene preview.
 */
import type { JSX } from "preact";
import { useState } from "preact/hooks";
import { normalizeBaseUrl } from "../../api/client";
import type { DesktopWorkerState } from "../../desktop/tauriBridge";
import type { ConnState } from "../useWorker";
import { Icon } from "./Icon";

interface Props {
  conn: ConnState;
  error: string | null;
  baseUrl: string;
  desktop?: boolean;
  desktopState?: DesktopWorkerState | null;
  onRetry(): void;
  onRestartWorker?(): void;
  onDemo(): void;
  onToken(token: string): void;
  onChangeBase(url: string): void;
}

function isLoopbackUrl(url: string): boolean {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
  } catch {
    return false;
  }
}

export function OfflinePanel({ conn, error, baseUrl, desktop, desktopState, onRetry, onRestartWorker, onDemo, onToken, onChangeBase }: Props): JSX.Element {
  const displayUrl = desktop && desktopState?.port && isLoopbackUrl(baseUrl)
    ? `http://127.0.0.1:${desktopState.port}`
    : baseUrl;
  const [token, setToken] = useState("");
  const [editBase, setEditBase] = useState(false);
  const [base, setBase] = useState(displayUrl);
  const normalized = normalizeBaseUrl(base);
  const unauthorized = conn === "unauthorized";
  const desktopStarting = desktop && conn === "connecting" && (desktopState?.status === "starting" || (!desktopState && isLoopbackUrl(displayUrl)));
  const desktopError = desktop && desktopState?.status === "error";
  const displayError = desktopError ? (desktopState?.message ?? error) : error;
  const portNote = desktop && desktopState?.port ? `端口 ${desktopState.port}` : "默认端口 8787";
  const heading = unauthorized
    ? "需要配对 Token"
    : desktopStarting
      ? "正在启动 KeepSpace 算力节点…"
      : conn === "connecting"
        ? "正在寻找 KeepSpace 节点…"
        : desktopError
          ? "KeepSpace 算力节点启动异常"
          : "无法连接到 KeepSpace 节点";
  const body = unauthorized
    ? "这台设备不是节点本机。请在电脑端终端或控制台的「配对手机」中复制 Token 粘贴到下方。"
    : desktopStarting
      ? desktopState?.message ?? "正在启动本机算力节点，就绪后会自动连接。"
      : desktopError
        ? "本机算力节点未能正常就绪，可尝试重启算力节点或查看运行日志。"
        : `请确认电脑上的 Worker 已启动（${portNote}），并与本机处于同一网络。`;
  return (
    <div class="ks-offline">
      <div class="ks-offline__card">
        <span class="ks-offline__icon"><Icon name={unauthorized ? "qr" : "wifiOff"} size={26} /></span>
        <h2>{heading}</h2>
        <p>{body}</p>
        <code class="mono ks-offline__url">{displayUrl}</code>
        <button type="button" class="ks-link ks-offline__base-toggle" aria-expanded={editBase} onClick={() => { setBase(displayUrl); setEditBase(!editBase); }}>
          <Icon name={editBase ? "chevronUp" : "chevronDown"} size={13} />更改节点地址
        </button>
        {editBase && (
          <form
            class="ks-offline__token ks-offline__base"
            onSubmit={(e) => {
              e.preventDefault();
              if (!normalized) return;
              onChangeBase(normalized);
              setEditBase(false);
            }}
          >
            <input
              class="mono"
              placeholder="http://192.168.1.8:8787"
              value={base}
              onInput={(e) => setBase((e.target as HTMLInputElement).value)}
              aria-label="节点地址"
              aria-invalid={base.trim() !== "" && !normalized}
              spellcheck={false}
            />
            <button type="submit" class="ks-btn ks-btn--secondary" disabled={!normalized || conn === "connecting"}>保存并连接</button>
          </form>
        )}
        {displayError && !unauthorized && <small class="ks-offline__err mono">{displayError}</small>}
        {unauthorized && (
          <form class="ks-offline__token" onSubmit={(e) => { e.preventDefault(); if (token.trim()) onToken(token); }}>
            <input class="mono" placeholder="ks_xxxxxxxxxxxxxxxx" value={token} onInput={(e) => setToken((e.target as HTMLInputElement).value)} aria-label="配对 Token" />
            <button type="submit" class="ks-btn ks-btn--primary" disabled={!token.trim()}>连接</button>
          </form>
        )}
        <div class="ks-offline__actions">
          {desktop && onRestartWorker && (desktopError || conn === "offline") && (
            <button type="button" class="ks-btn ks-btn--primary" onClick={onRestartWorker}>
              <Icon name="refresh" size={16} />重启算力节点
            </button>
          )}
          <button type="button" class="ks-btn ks-btn--secondary" onClick={onRetry} disabled={conn === "connecting"}>
            <Icon name="refresh" size={16} />重试连接
          </button>
          <button type="button" class="ks-btn ks-btn--ghost-dark" onClick={onDemo}>
            <Icon name="play" size={16} />预览演示空间
          </button>
        </div>
      </div>
    </div>
  );
}
