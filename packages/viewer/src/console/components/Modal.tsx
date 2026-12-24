/** Centered gallery modal with backdrop, Esc-to-close and focus on open. 通用模态框。 */
import type { ComponentChildren, JSX } from "preact";
import { useEffect, useRef } from "preact/hooks";
import { Icon } from "./Icon";

interface Props {
  title: string;
  subtitle?: string;
  onClose(): void;
  children: ComponentChildren;
  footer?: ComponentChildren;
  width?: number;
}

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(",");

function getFocusable(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => el.getClientRects().length > 0,
  );
}

export function Modal({ title, subtitle, onClose, children, footer, width = 620 }: Props): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const modal = ref.current;
    if (modal && !modal.contains(document.activeElement)) {
      modal.focus();
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") {
        e.preventDefault();
        onCloseRef.current();
        return;
      }
      if (e.key !== "Tab") return;
      const root = ref.current;
      if (!root) return;
      const focusables = getFocusable(root);
      if (focusables.length === 0) {
        e.preventDefault();
        root.focus();
        return;
      }
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active = document.activeElement;
      if (e.shiftKey) {
        if (active === first || active === root || !root.contains(active)) {
          e.preventDefault();
          last.focus();
        }
      } else if (active === last || !root.contains(active)) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      if (prevFocus && prevFocus.isConnected) {
        try {
          prevFocus.focus({ preventScroll: true });
        } catch {
          prevFocus.focus();
        }
      }
    };
  }, []);
  return (
    <div class="ks-modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div class="ks-modal" role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} ref={ref} style={{ maxWidth: `${width}px` }}>
        <header class="ks-modal__head">
          <div>
            <h2 class="ks-modal__title">{title}</h2>
            {subtitle && <p class="ks-modal__subtitle">{subtitle}</p>}
          </div>
          <button type="button" class="ks-iconbtn" aria-label="关闭" onClick={onClose}>
            <Icon name="close" />
          </button>
        </header>
        <div class="ks-modal__body">{children}</div>
        {footer && <footer class="ks-modal__foot">{footer}</footer>}
      </div>
    </div>
  );
}
