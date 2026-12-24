/** Tiny toast store (no external state library). 轻量 Toast 通知。 */
import { useEffect, useState } from "preact/hooks";

export type ToastTone = "info" | "success" | "warn" | "error";
export interface Toast {
  id: number;
  tone: ToastTone;
  text: string;
}

let seq = 0;
let toasts: Toast[] = [];
const listeners = new Set<(t: Toast[]) => void>();

function publish(): void {
  for (const l of listeners) l(toasts);
}

export function toast(text: string, tone: ToastTone = "info", ms = 3200): void {
  const id = ++seq;
  // collapse duplicates fired in quick succession (e.g. repeated empty-sky taps)
  toasts = [...toasts.filter((t) => t.text !== text), { id, tone, text }].slice(-4);
  publish();
  window.setTimeout(() => {
    toasts = toasts.filter((t) => t.id !== id);
    publish();
  }, ms);
}

export function useToasts(): Toast[] {
  const [list, setList] = useState<Toast[]>(toasts);
  useEffect(() => {
    listeners.add(setList);
    setList(toasts);
    return () => {
      listeners.delete(setList);
    };
  }, []);
  return list;
}
