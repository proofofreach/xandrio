/**
 * Listening positions saved while offline, sent when the server is back.
 */

import { apiSend } from '../api.js';
import { readJSON, writeJSON } from '../util/storage.js';
import { offlineScopeId } from './offline-store.mjs';

const PENDING_POSITIONS_KEY = 'xandrio_pending_positions';
const PERMANENT_POSITION_REJECTIONS = new Set([400, 404, 422]);
export const pendingPositionFlushes = new Map();
export const pendingPositionFlushControllers = new Map();

function pendingPositionsKey(scopeId = offlineScopeId()) {
  return `${PENDING_POSITIONS_KEY}:${scopeId}`;
}

export function removePendingPositionsForBook(bookId, scopeId = offlineScopeId()) {
  for (const key of [pendingPositionsKey(scopeId), PENDING_POSITIONS_KEY]) {
    const pending = readJSON(key, []);
    if (Array.isArray(pending)) {
      writeJSON(key, pending.filter(position => String(position?.bookId || '') !== String(bookId)));
    }
  }
}

function readPendingPositions(scopeId) {
  const key = pendingPositionsKey(scopeId);
  const scoped = readJSON(key, null);
  const existing = Array.isArray(scoped) ? scoped : [];

  // The old queue had no account partition. Migrate only records whose saved
  // identity proves they belong to this scope. Unknown and other-account rows
  // stay quarantined instead of being replayed through the active session.
  const legacy = readJSON(PENDING_POSITIONS_KEY, []);
  if (!Array.isArray(legacy) || legacy.length === 0) return existing;
  const owned = legacy.filter(position => String(position?.userId || '') === String(scopeId));
  const quarantined = legacy.filter(position => String(position?.userId || '') !== String(scopeId));
  if (owned.length === 0) return existing;
  const merged = [...existing, ...owned].slice(-100);
  if (!writeJSON(key, merged)) return existing;
  if (quarantined.length > 0) writeJSON(PENDING_POSITIONS_KEY, quarantined.slice(-100));
  else localStorage.removeItem(PENDING_POSITIONS_KEY);
  return merged;
}

function pendingPositionId() {
  return globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`;
}

export function queuePendingPosition(payload, scopeId = offlineScopeId()) {
  const scope = String(scopeId || offlineScopeId());
  const pending = readPendingPositions(scope);
  if (!Array.isArray(pending)) return false;
  pending.push({ ...payload, __pendingQueueId: pendingPositionId(), __pendingQueueScope: scope });
  return writeJSON(pendingPositionsKey(scope), pending.slice(-100));
}

export function flushPendingPositions() {
  if (!navigator.onLine) return;
  const scope = offlineScopeId();
  if (pendingPositionFlushes.has(scope)) return pendingPositionFlushes.get(scope);
  const flush = (async () => {
    const key = pendingPositionsKey(scope);
    const pending = readPendingPositions(scope);
    if (!Array.isArray(pending) || pending.length === 0) return;
    const durable = pending.map(position => ({
      ...position,
      __pendingQueueId: position?.__pendingQueueId || pendingPositionId()
    }));
    if (!writeJSON(key, durable)) return;
    const controller = new AbortController();
    pendingPositionFlushControllers.set(scope, controller);
    const eligible = [];
    for (const position of durable) {
      const owner = String(position?.__pendingQueueScope || position?.userId || '');
      if (!owner || owner === scope) eligible.push(position);
    }
    for (const position of eligible) {
      if (offlineScopeId() !== scope || controller.signal.aborted) {
        break;
      }
      try {
        const { __pendingQueueId, __pendingQueueScope, ...payload } = position;
        await apiSend('POST', '/api/position', payload, { signal: controller.signal });
        // Read the current queue after acknowledgement. A new position or
        // removal during the request must retain its own result.
        const current = readJSON(key, []);
        if (Array.isArray(current)) {
          writeJSON(key, current.filter(item => item?.__pendingQueueId !== __pendingQueueId));
        }
      } catch (error) {
        // Failed and aborted requests remain durable for a later retry. A
        // position the server rejects as invalid, or for a book it no longer
        // has, can never succeed, so it is dropped rather than retried forever.
        if (PERMANENT_POSITION_REJECTIONS.has(error?.status)) {
          const current = readJSON(key, []);
          if (Array.isArray(current)) {
            writeJSON(key, current.filter(item => item?.__pendingQueueId !== position.__pendingQueueId));
          }
        }
      }
    }
  })().finally(() => {
    pendingPositionFlushControllers.delete(scope);
    pendingPositionFlushes.delete(scope);
  });
  pendingPositionFlushes.set(scope, flush);
  return flush;
}
