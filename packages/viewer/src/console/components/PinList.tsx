/** Floating Memory Pin list panel (锚点列表). */
import type { JSX } from "preact";
import type { MemoryPin } from "../../bridge/protocol";
import { formatDate } from "../format";
import { Icon } from "./Icon";

interface Props {
  pins: MemoryPin[];
  selectedId: string | null;
  onPick(pin: MemoryPin): void;
  onClose(): void;
  onStartPin(): void;
}

export function PinList({ pins, selectedId, onPick, onClose, onStartPin }: Props): JSX.Element {
  return (
    <div class="ks-glass-panel ks-pinlist" role="dialog" aria-label="锚点列表">
      <header class="ks-glass-panel__head">
        <span>记忆锚点 <b class="num">{pins.length}</b><small class="num">/100</small></span>
        <button type="button" class="ks-iconbtn ks-iconbtn--glass ks-iconbtn--sm" aria-label="关闭" onClick={onClose}><Icon name="close" size={15} /></button>
      </header>
      {pins.length === 0 ? (
        <div class="ks-pinlist__empty">
          <p>这个空间还没有记忆锚点</p>
          <button type="button" class="ks-btn ks-btn--primary ks-btn--sm" onClick={onStartPin}><Icon name="pin" size={15} />钉下第一段记忆</button>
        </div>
      ) : (
        <ul class="ks-pinlist__items">
          {pins.map((p, i) => (
            <li key={p.id}>
              <button type="button" class={p.id === selectedId ? "is-active" : ""} onClick={() => onPick(p)}>
                <span class="ks-pinlist__idx num">{String(i + 1).padStart(2, "0")}</span>
                <span class="ks-pinlist__text">
                  <span class="ks-pinlist__title">{p.title}</span>
                  <span class="ks-pinlist__meta num">
                    {formatDate(p.created_at)}
                    {p.photos.length > 0 && <> · <Icon name="image" size={11} /> {p.photos.length}</>}
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
