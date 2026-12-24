/**
 * Deadlines for audio transfers. A connection that died while the phone slept
 * never reports it: the read waits for ever, and the waiting download keeps
 * every other one out.
 */

const HEADER_TIMEOUT_MS = 20_000;
const STALL_TIMEOUT_MS = 30_000;
// A page that comes back from being frozen ran no timers. Any wait longer
// than this is then taken as a dead connection.
const RETURN_STALL_MS = 5_000;
const waits = new Set();

export function transferStalledError() {
  return Object.assign(new Error('The connection stopped responding'), { code: 'TRANSFER_STALLED' });
}

/**
 * Watch one request. `waiting()` starts a wait for bytes and `arrived()` ends
 * it, so time spent writing to storage never counts against the connection.
 */
export function watchTransfer(parentSignal) {
  const controller = new AbortController();
  const watch = { since: Date.now(), limit: HEADER_TIMEOUT_MS, active: true, timer: null, stalled: false };
  const onParentAbort = () => controller.abort(parentSignal.reason);
  if (parentSignal?.aborted) onParentAbort();
  else parentSignal?.addEventListener?.('abort', onParentAbort, { once: true });
  const arm = () => {
    clearTimeout(watch.timer);
    watch.timer = setTimeout(() => watch.expire(), Math.max(0, watch.since + watch.limit - Date.now()));
  };
  watch.expire = () => {
    if (!watch.active) return;
    watch.active = false;
    watch.stalled = true;
    clearTimeout(watch.timer);
    controller.abort(transferStalledError());
  };
  waits.add(watch);
  arm();
  return {
    signal: controller.signal,
    waiting() {
      if (watch.stalled) return;
      Object.assign(watch, { active: true, since: Date.now(), limit: STALL_TIMEOUT_MS });
      arm();
    },
    arrived() {
      watch.active = false;
      clearTimeout(watch.timer);
    },
    /** The stall that ended this request, whatever error the browser made of it. */
    explain: error => watch.stalled ? transferStalledError() : error,
    finish() {
      watch.active = false;
      clearTimeout(watch.timer);
      waits.delete(watch);
      parentSignal?.removeEventListener?.('abort', onParentAbort);
    }
  };
}

/** The page is in front again: give up the connections that died meanwhile. */
export function retireStalledTransfers() {
  for (const watch of waits) {
    if (watch.active && Date.now() - watch.since > RETURN_STALL_MS) watch.expire();
  }
}
