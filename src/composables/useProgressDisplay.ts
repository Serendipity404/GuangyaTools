import { customRef, onScopeDispose } from 'vue';
import type { ProgressInfo } from '../types';

/** Publish intermediate updates at most once per paint. Phase changes and completion are immediate. */
export function useProgressDisplay() {
  let current: ProgressInfo | null = null;
  let frame: number | undefined;
  function cancel() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
  }
  onScopeDispose(cancel);
  return customRef<ProgressInfo | null>((track, trigger) => ({
    get() { track(); return current; },
    set(next) {
      const immediate = !next || next.phase !== current?.phase || next.current >= next.total;
      current = next;
      if (immediate || typeof requestAnimationFrame !== 'function') {
        cancel();
        trigger();
      } else {
        frame ??= requestAnimationFrame(() => { frame = undefined; trigger(); });
      }
    },
  }));
}
