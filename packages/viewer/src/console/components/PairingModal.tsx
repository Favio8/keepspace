/**
 * Pairing QR modal: scannable QR for `qr_payload`, LAN URL, copyable token, Tailscale tip.
 * `qrcode-generator` is fetched on first open (separate chunk), not at console startup.
 */
import type { JSX } from "preact";
import { useEffect, useState } from "preact/hooks";
import type { PairingInfo } from "../../api/types";
import { Icon } from "./Icon";
import { Modal } from "./Modal";

type QrFactory = typeof import("qrcode-generator");

function qrPath(qrcode: QrFactory, text: string): { size: number; d: string } {
  const utf8 = qrcode.stringToBytesFuncs["UTF-8"];
  if (utf8) qrcode.stringToBytes = utf8;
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
  const shown = reveal ? value : `${value.slice(0, 5)}${"•".repeat(Math.max(4, value.length - 9))}${value.slice(-4)}`;
  return (
    <div class="ks-copyfield">
      <span class="ks-copyfield__label">{label}</span>
      <div class="ks-copyfield__row">
        <code class="mono" onClick={() => setReveal(true)} title={secret ? "点击显示" : undefined}>{shown}</code>
        <button
          type="button"
          class="ks-iconbtn ks-iconbtn--sm"
          aria-label={`复制${label}`}
          onClick={async () => {
            if (await copyText(value)) {
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1600);
            }
          }}
        >
          <Icon name={copied ? "check" : "copy"} size={15} />
        </button>
      </div>
    </div>
  );
}

export function PairingModal({ info, onClose }: { info: PairingInfo; onClose(): void }): JSX.Element {
  const [qr, setQr] = useState<{ size: number; d: string } | null>(null);
  const [qrError, setQrError] = useState(false);
  useEffect(() => {
    let alive = true;
    import("qrcode-generator").then(
      (m) => alive && setQr(qrPath(m.default, info.qr_payload)),
      () => alive && setQrError(true),
    );
    return () => {
      alive = false;
    };
  }, [info.qr_payload]);
  return (
    <Modal title="配对手机" subtitle="用 KeepSpace App 扫描二维码，连接到这台算力节点" onClose={onClose}>
      <div class="ks-pairing">
        <div class="ks-pairing__qr">
          {qr ? (
            <svg viewBox={`-2 -2 ${qr.size + 4} ${qr.size + 4}`} shape-rendering="crispEdges" role="img" aria-label="配对二维码">
              <rect x={-2} y={-2} width={qr.size + 4} height={qr.size + 4} fill="#ffffff" />
              <path d={qr.d} fill="#1C1917" />
            </svg>
          ) : (
            <div class="ks-pairing__qr-placeholder" role="img" aria-label={qrError ? "二维码生成失败" : "正在生成二维码"}>
              {qrError ? <span>二维码生成失败，请复制地址与 Token 手动配对</span> : <span class="ks-loading__ring" />}
            </div>
          )}
          <div class="ks-pairing__node">
            <span class="ks-dot ks-dot--online" />
            <span>{info.node_name}</span>
          </div>
        </div>
        <div class="ks-pairing__fields">
          <CopyField label="局域网地址" value={info.base_url} />
          <CopyField label="配对 Token" value={info.token} secret />
          <div class="ks-pairing__meta mono">
            <span>{info.lan_ip}:{info.port}</span>
            <span>·</span>
            <span>引擎 {info.engine}</span>
            <span>·</span>
            <span>v{info.version}</span>
          </div>
          <div class="ks-tip">
            <Icon name="sparkle" size={16} />
            <p>
              手机和电脑需在同一 Wi-Fi 下。不在同一网络时，可在两端安装 <b>Tailscale</b>，
              再用电脑的 Tailscale IP（100.x.x.x）替换地址中的局域网 IP 完成配对。
            </p>
          </div>
        </div>
      </div>
    </Modal>
  );
}
