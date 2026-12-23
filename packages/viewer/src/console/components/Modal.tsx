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

export function Modal({ title, subtitle, onClose, children, footer, width = 620 }: Props): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    ref.current?.focus();
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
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
