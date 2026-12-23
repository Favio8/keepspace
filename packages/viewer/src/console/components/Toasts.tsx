/**
 * Toast stack, rendered inside the Workspace root so it survives fullscreen. Sits top-centre
 * just below the HUD row (and re-centres over the free area while a pin sheet is open).
 */
import type { JSX } from "preact";
import { useToasts } from "../toast";
import { Icon } from "./Icon";

export function Toasts(): JSX.Element {
  const list = useToasts();
  return (
    <div class="ks-toasts" role="status" aria-live="polite">
      {list.map((t) => (
        <div key={t.id} class={`ks-toast ks-toast--${t.tone}`}>
          <Icon name={t.tone === "success" ? "check" : t.tone === "info" ? "sparkle" : "alert"} size={15} />
          <span>{t.text}</span>
        </div>
      ))}
    </div>
  );
}
