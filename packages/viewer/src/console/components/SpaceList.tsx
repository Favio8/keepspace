/** Search filter + Space Memory card list (wide gallery thumbnails). 空间记忆卡片列表。 */
import type { JSX } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { SpaceSummary } from "../../api/types";
import { formatDate, warmGradient } from "../format";
import { Icon } from "./Icon";

interface Props {
  spaces: SpaceSummary[];
  loaded: boolean;
  offline: boolean;
  selectedId: string | null;
  resolveUrl(path: string | null): string | null;
  onSelect(id: string): void;
  /** Present when uploads are possible: compact "+ 上传视频" button in the header. */
  onPickVideo?: ((file: File) => void) | null;
}

/** First user-perceived character (keeps surrogate-pair emoji like 🏠 intact). */
const monogram = (title: string): string => Array.from(title.trim())[0] ?? "·";

function Cover({ space, src }: { space: SpaceSummary; src: string | null }): JSX.Element {
  const [failed, setFailed] = useState(false);
  // A new cover URL (re-reconstruction, Worker address change) deserves a fresh attempt.
  useEffect(() => setFailed(false), [src]);
  return (
    <div class="ks-card__cover" style={{ background: warmGradient(space.id) }}>
      {src && !failed ? (
        <img src={src} alt="" loading="lazy" decoding="async" onError={() => setFailed(true)} />
      ) : (
        <span class="ks-card__monogram">{monogram(space.title)}</span>
      )}
      {space.pin_count > 0 && (
        <span class="ks-card__pins num" title={`${space.pin_count} 个记忆锚点`}>
          <Icon name="pin" size={12} />
          {space.pin_count}
        </span>
      )}
      {space.publication === "preview" ? <span class="ks-card__engine">预览版</span>
        : space.reconstruction.engine === "device" ? <span class="ks-card__engine">{space.reconstruction.partial ? "手机生成 · 局部" : "手机生成"}</span>
        : space.reconstruction.partial ? <span class="ks-card__engine">局部重建</span>
        : space.reconstruction.engine === "mock" ? <span class="ks-card__engine">演示</span> : null}
    </div>
  );
}

export function SpaceList({ spaces, loaded, offline, selectedId, resolveUrl, onSelect, onPickVideo }: Props): JSX.Element {
  const [q, setQ] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  const needle = q.trim().toLowerCase();
  const list = needle
    ? spaces.filter((s) => s.title.toLowerCase().includes(needle) || (s.location?.name ?? "").toLowerCase().includes(needle))
    : spaces;
  return (
    <section class="ks-spaces" aria-label="空间记忆">
      <div class="ks-section-head">
        <h3>空间记忆</h3>
        <span class="ks-section-count num">{spaces.length}</span>
        <span class="ks-brand__spacer" />
        <button
          type="button"
          class="ks-chip-btn"
          disabled={!onPickVideo}
          title={onPickVideo ? "选择一段环绕拍摄的视频（也可直接拖入窗口任意位置）" : "节点离线或演示模式，无法上传"}
          onClick={() => fileInput.current?.click()}
        >
          <Icon name="plus" size={13} />上传视频
        </button>
        <input
          ref={fileInput}
          type="file"
          accept="video/*,.mp4,.mov,.m4v"
          hidden
          onChange={(e) => {
            const el = e.target as HTMLInputElement;
            const f = el.files?.[0];
            el.value = "";
            if (f && onPickVideo) onPickVideo(f);
          }}
        />
      </div>
      <label class="ks-search">
        <Icon name="search" size={15} />
        <input
          type="search"
          placeholder="搜索标题或地点"
          value={q}
          onInput={(e) => setQ((e.target as HTMLInputElement).value)}
          aria-label="搜索空间"
        />
      </label>
      <div class="ks-spaces__list">
        {!loaded && [0, 1].map((i) => <div key={i} class="ks-card ks-card--skeleton" />)}
        {loaded && list.length === 0 && (
          <p class="ks-empty-note">{needle ? "没有匹配的空间" : offline ? "节点离线，暂时无法读取相册" : "还没有空间记忆，拖入一段环绕视频开始吧"}</p>
        )}
        {list.map((s) => (
          <button
            type="button"
            key={s.id}
            class={`ks-card${s.id === selectedId ? " is-active" : ""}`}
            onClick={() => onSelect(s.id)}
            aria-current={s.id === selectedId}
          >
            <Cover space={s} src={resolveUrl(s.cover_url)} />
            <div class="ks-card__body">
              <span class="ks-card__title">{s.title}</span>
              <span class="ks-card__meta">
                <span class="num">{formatDate(s.captured_at)}</span>
                {s.location?.name && (
                  <span class="ks-tag" title={s.location.name}>
                    <Icon name="location" size={11} />
                    {s.location.name}
                  </span>
                )}
              </span>
            </div>
          </button>
        ))}
      </div>
    </section>
  );
}
