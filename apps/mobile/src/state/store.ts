/**
 * Minimal observable store + React binding (useSyncExternalStore).
 * Services (node, upload queue, sync) live outside React so they keep running
 * while screens mount/unmount; screens subscribe to snapshots.
 *
 * `useStore(store, selector)` re-renders only when the selected slice changes (shallow equality
 * by default), so a 3 s job poll or a 10 s heartbeat no longer re-renders every subscriber.
 */
import { useRef, useSyncExternalStore } from 'react';

export interface Store<T> {
  get(): T;
  set(patch: Partial<T> | ((prev: T) => Partial<T>)): void;
  subscribe(listener: () => void): () => void;
}

export function createStore<T extends object>(initial: T): Store<T> {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => state,
    set(patch) {
      const next = typeof patch === 'function' ? patch(state) : patch;
      // No-op patches (every key already identical) must not wake subscribers.
      let changed = false;
      for (const key of Object.keys(next) as Array<keyof T>) {
        if (!Object.is(state[key], next[key])) {
          changed = true;
          break;
        }
      }
      if (!changed) return;
      state = { ...state, ...next };
      listeners.forEach((l) => l());
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** Object.is on primitives; one level deep on plain objects and arrays. */
export function shallowEqual<V>(a: V, b: V): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) if (!Object.is(a[i], b[i])) return false;
    return true;
  }
  const ka = Object.keys(a as object);
  const kb = Object.keys(b as object);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (!Object.is((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) return false;
  }
  return true;
}

const identity = <V>(v: V): V => v;

export function useStore<T extends object>(store: Store<T>): T;
export function useStore<T extends object, S>(
  store: Store<T>,
  selector: (state: T) => S,
  equal?: (a: S, b: S) => boolean,
): S;
export function useStore<T extends object, S>(
  store: Store<T>,
  selector?: (state: T) => S,
  equal: (a: S, b: S) => boolean = shallowEqual,
): S | T {
  const select = (selector ?? identity) as (state: T) => S;
  const cache = useRef<{ state: T; select: (state: T) => S; value: S } | null>(null);
  const getSnapshot = (): S => {
    const state = store.get();
    const c = cache.current;
    if (c && c.state === state && c.select === select) return c.value;
    const next = select(state);
    // Keep the previous reference when the slice is equal, so React bails out of the render.
    const value = c && equal(c.value, next) ? c.value : next;
    cache.current = { state, select, value };
    return value;
  };
  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
}
