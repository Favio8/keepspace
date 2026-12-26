/**
 * Memory Pin side sheet: Pin Creator / Editor (title, note, photo attachments) and the
 * Gallery Pin Card (photo carousel, diary note, edit & delete) and a full-screen photo Lightbox.
 * 记忆锚点抽屉：创建/编辑表单 + 画廊卡片（照片轮播、日记、编辑删除）。
 */
import type { JSX } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { MemoryPin, Vec3 } from "../../bridge/protocol";
import { formatDateTime, isoWithOffset, randomId } from "../format";
import { Icon } from "./Icon";

const MAX_PHOTOS = 5;
const PHOTO_EXT = /\.(jpe?g|png|webp)$/i;

interface EditorProps {
  initial: MemoryPin | null;
  position: Vec3;
  canUpload: boolean;
  photoUrl(path: string): string;
  onUploadPhoto(file: File): Promise<string>;
  onSave(pin: MemoryPin, base?: MemoryPin): Promise<void>;
  onClose(): void;
  /** Reports whether the draft differs from what was opened (unsaved-changes guard). */
  onDirtyChange?(dirty: boolean): void;
}

const samePhotos = (a: string[], b: string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

export function PinEditor({ initial, position, canUpload, photoUrl, onUploadPhoto, onSave, onClose, onDirtyChange }: EditorProps): JSX.Element {
  const opened = useRef(initial ?? undefined);
  const [title, setTitle] = useState(initial?.title ?? "");
  const [note, setNote] = useState(initial?.note ?? "");
  const [photos, setPhotos] = useState<string[]>(initial?.photos ?? []);
  const [uploading, setUploading] = useState(0);
  // Refs mirror state synchronously so overlapping picks respect the 5-photo cap
  // including uploads that are still in flight.
  const photosRef = useRef(photos);
  photosRef.current = photos;
  const inFlight = useRef(0);
  const aliveRef = useRef(true);
  const savingRef = useRef(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const titleInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    aliveRef.current = true;
    titleInput.current?.focus();
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const dirty = title !== (initial?.title ?? "") || note !== (initial?.note ?? "") || !samePhotos(photos, initial?.photos ?? []) || uploading > 0;
  const dirtyCb = useRef(onDirtyChange);
  dirtyCb.current = onDirtyChange;
  useEffect(() => dirtyCb.current?.(dirty), [dirty]);
  useEffect(() => () => dirtyCb.current?.(false), []);

  const addFiles = async (picked: File[]): Promise<void> => {
    if (picked.length === 0 || !aliveRef.current) return;
    setError(null);
    const room = MAX_PHOTOS - photosRef.current.length - inFlight.current;
    if (room <= 0) {
      setError(`每个锚点最多 ${MAX_PHOTOS} 张照片`);
      return;
    }
    if (picked.length > room) setError(`每个锚点最多 ${MAX_PHOTOS} 张照片，已忽略多余的 ${picked.length - room} 张`);
    const list = picked.slice(0, room);
    for (const f of list) {
      if (!aliveRef.current) break;
      if (!PHOTO_EXT.test(f.name)) {
        setError("仅支持 JPG / PNG / WebP 图片");
        continue;
      }
      if (f.size > 20 * 1024 * 1024) {
        setError("单张图片不能超过 20 MB");
        continue;
      }
      if (photosRef.current.length + inFlight.current >= MAX_PHOTOS) break;
      inFlight.current++;
      setUploading(inFlight.current);
      try {
        const path = await onUploadPhoto(f);
        if (!aliveRef.current) break;
        setPhotos((p) => {
          const next = p.length < MAX_PHOTOS ? [...p, path] : p;
          photosRef.current = next;
          return next;
        });
      } catch (err) {
        if (aliveRef.current) setError(err instanceof Error ? err.message : String(err));
      } finally {
        inFlight.current--;
        if (aliveRef.current) setUploading(inFlight.current);
      }
    }
  };

  const save = async (): Promise<void> => {
    // `Enter` in the title submits the form directly, bypassing the disabled button: never
    // save while photos are still uploading (they would silently drop from the pin).
    if (!title.trim() || savingRef.current || inFlight.current > 0) return;
    savingRef.current = true;
    setSaving(true);
    setError(null);
    try {
      await onSave({
        id: initial?.id ?? randomId("pin"),
        position: initial?.position ?? position,
        title: title.trim().slice(0, 100),
        note: note.slice(0, 2000),
        photos: photosRef.current,
        created_at: initial?.created_at ?? isoWithOffset(),
      }, opened.current);
    } catch (err) {
      if (aliveRef.current) {
        setError(err instanceof Error ? err.message : String(err));
        setSaving(false);
      }
    } finally {
      savingRef.current = false;
    }
  };

  return (
    <div class="ks-sheet" role="dialog" aria-label={initial ? "编辑记忆" : "钉下一段记忆"}>
      <header class="ks-sheet__head">
        <span class="ks-eyebrow">{initial ? "编辑记忆锚点" : "新的记忆锚点"}</span>
        <button type="button" class="ks-iconbtn" aria-label="关闭" onClick={onClose}><Icon name="close" /></button>
      </header>
      <form class="ks-form ks-sheet__body" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <label class="ks-field">
          <span>标题</span>
          <input ref={titleInput} value={title} maxLength={100} placeholder="例如：熬夜写论文的书桌" onInput={(e) => setTitle((e.target as HTMLInputElement).value)} required />
        </label>
        <label class="ks-field">
          <span>日记 <small class="num">{note.length}/2000</small></span>
          <textarea rows={5} value={note} maxLength={2000} placeholder="写下这里发生过的故事…" onInput={(e) => setNote((e.target as HTMLTextAreaElement).value)} />
        </label>
        <div class="ks-field">
          <span>照片 <small class="num">{photos.length}/{MAX_PHOTOS}</small></span>
          <div class="ks-photos">
            {photos.map((p) => (
              <figure key={p} class="ks-photo">
                <img src={photoUrl(p)} alt="" />
                <button type="button" class="ks-photo__remove" aria-label="移除照片" onClick={() => setPhotos((cur) => {
                  const next = cur.filter((x) => x !== p);
                  photosRef.current = next;
                  return next;
                })}>
                  <Icon name="close" size={12} />
                </button>
              </figure>
            ))}
            {Array.from({ length: uploading }, (_, i) => <figure key={`u${i}`} class="ks-photo is-loading" />)}
            {photos.length + uploading < MAX_PHOTOS && (
              <button
                type="button"
                class="ks-photo ks-photo--add"
                disabled={!canUpload}
                title={canUpload ? "添加照片" : "演示/离线模式下无法上传照片"}
                onClick={() => fileInput.current?.click()}
              >
                <Icon name="image" size={18} />
                <span>添加</span>
              </button>
            )}
          </div>
          <input ref={fileInput} type="file" accept=".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp" multiple hidden onChange={(e) => {
            const el = e.target as HTMLInputElement;
            const picked = el.files ? [...el.files] : [];
            el.value = "";
            if (picked.length > 0) void addFiles(picked);
          }} />
        </div>
        {error && <p class="ks-inline-error">{error}</p>}
      </form>
      <footer class="ks-sheet__foot">
        <button type="button" class="ks-btn ks-btn--ghost" onClick={onClose}>取消</button>
        <button type="button" class="ks-btn ks-btn--primary" disabled={!title.trim() || saving || uploading > 0} onClick={() => void save()}>
          <Icon name="check" size={16} />{saving ? "保存中…" : "保存记忆"}
        </button>
      </footer>
    </div>
  );
}

interface CardProps {
  pin: MemoryPin;
  photoUrl(path: string): string;
  onEdit(): void;
  onDelete(): Promise<void>;
  onClose(): void;
  onFocus(): void;
  /** Opens the full-screen Lightbox at photo `index`. */
  onOpenPhoto(index: number): void;
}

export function PinCard({ pin, photoUrl, onEdit, onDelete, onClose, onFocus, onOpenPhoto }: CardProps): JSX.Element {
  const [index, setIndex] = useState(0);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const aliveRef = useRef(true);
  const n = pin.photos.length;
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);
  useEffect(() => {
    setIndex(0);
    setConfirm(false); // an armed "确认删除" must never carry over to another pin
  }, [pin.id]);
  useEffect(() => {
    if (!confirm) return;
    const t = window.setTimeout(() => setConfirm(false), 3500);
    return () => window.clearTimeout(t);
  }, [confirm]);
  // Photos can shrink under us (edited elsewhere / last photo removed): keep the index valid.
  useEffect(() => setIndex((i) => Math.min(i, Math.max(0, n - 1))), [n]);
  const shown = Math.min(index, Math.max(0, n - 1));
  const go = (d: number): void => setIndex((i) => (n > 0 ? (Math.min(i, n - 1) + d + n) % n : 0));

  return (
    <div class="ks-sheet ks-sheet--card" role="dialog" aria-label={pin.title}>
      {n > 0 ? (
        <div class="ks-carousel">
          <div class="ks-carousel__track" style={{ transform: `translateX(-${shown * 100}%)` }}>
            {pin.photos.map((p, i) => (
              <button type="button" key={p} class="ks-carousel__slide" aria-label={`查看第 ${i + 1} 张大图`} onClick={() => onOpenPhoto(i)}>
                <img src={photoUrl(p)} alt="" loading="lazy" />
              </button>
            ))}
          </div>
          {n > 1 && (
            <>
              <button type="button" class="ks-carousel__nav ks-carousel__nav--prev" aria-label="上一张" onClick={() => go(-1)}><Icon name="chevronLeft" /></button>
              <button type="button" class="ks-carousel__nav ks-carousel__nav--next" aria-label="下一张" onClick={() => go(1)}><Icon name="chevronRight" /></button>
              <div class="ks-carousel__dots">
                {pin.photos.map((p, i) => <button type="button" key={p} class={i === shown ? "is-on" : ""} aria-label={`第 ${i + 1} 张`} onClick={() => setIndex(i)} />)}
              </div>
            </>
          )}
          <button type="button" class="ks-iconbtn ks-iconbtn--glass ks-carousel__close" aria-label="关闭" onClick={onClose}><Icon name="close" /></button>
        </div>
      ) : (
        <header class="ks-sheet__head">
          <span class="ks-eyebrow">记忆锚点</span>
          <button type="button" class="ks-iconbtn" aria-label="关闭" onClick={onClose}><Icon name="close" /></button>
        </header>
      )}
      <div class="ks-sheet__body ks-pincard">
        <h3 class="ks-pincard__title">{pin.title}</h3>
        <span class="ks-pincard__date num">{formatDateTime(pin.created_at)}</span>
        {pin.note ? <p class="ks-pincard__note">{pin.note}</p> : <p class="ks-pincard__note is-empty">还没有写下日记</p>}
      </div>
      <footer class="ks-sheet__foot">
        <button type="button" class="ks-btn ks-btn--ghost" onClick={onFocus}><Icon name="orbit" size={16} />聚焦</button>
        <span class="ks-brand__spacer" />
        <button
          type="button"
          class={`ks-btn ks-btn--ghost ks-btn--danger${confirm ? " is-confirm" : ""}`}
          disabled={busy}
          onClick={async () => {
            if (busyRef.current) return;
            if (!confirm) {
              setConfirm(true);
              return;
            }
            busyRef.current = true;
            setBusy(true);
            try {
              await onDelete();
            } finally {
              busyRef.current = false;
              if (aliveRef.current) setBusy(false);
            }
          }}
        >
          <Icon name="trash" size={16} />{confirm ? "确认删除" : "删除"}
        </button>
        <button type="button" class="ks-btn ks-btn--secondary" onClick={onEdit}><Icon name="edit" size={16} />编辑</button>
      </footer>
    </div>
  );
}

interface LightboxProps {
  photos: string[];
  start: number;
  photoUrl(path: string): string;
  onClose(): void;
}

/**
 * Full-screen photo viewer (click a carousel photo). ←/→ browse, Esc / backdrop closes.
 * Uses the `.ks-modal-backdrop` class so workspace shortcuts stay inert while it is open.
 */
export function Lightbox({ photos, start, photoUrl, onClose }: LightboxProps): JSX.Element {
  const n = photos.length;
  const [i, setI] = useState(Math.min(Math.max(0, start), Math.max(0, n - 1)));
  const close = useRef<HTMLButtonElement>(null);
  const go = (d: number): void => setI((x) => (n > 0 ? (x + d + n) % n : 0));
  useEffect(() => {
    close.current?.focus();
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") onClose();
      else if (e.key === "ArrowLeft") go(-1);
      else if (e.key === "ArrowRight") go(1);
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, n]);
  useEffect(() => {
    if (n === 0) onClose();
  }, [n, onClose]);
  const src = photos[i];
  return (
    <div class="ks-modal-backdrop ks-lightbox" role="dialog" aria-modal="true" aria-label="照片大图" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      {src && <img class="ks-lightbox__img" src={photoUrl(src)} alt="" />}
      <button type="button" ref={close} class="ks-lightbox__btn ks-lightbox__close" aria-label="关闭大图" onClick={onClose}><Icon name="close" /></button>
      {n > 1 && (
        <>
          <button type="button" class="ks-lightbox__btn ks-lightbox__nav ks-lightbox__nav--prev" aria-label="上一张" onClick={() => go(-1)}><Icon name="chevronLeft" /></button>
          <button type="button" class="ks-lightbox__btn ks-lightbox__nav ks-lightbox__nav--next" aria-label="下一张" onClick={() => go(1)}><Icon name="chevronRight" /></button>
          <span class="ks-lightbox__count num">{i + 1} / {n}</span>
        </>
      )}
    </div>
  );
}