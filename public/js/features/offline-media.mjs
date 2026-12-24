/**
 * What the page is playing, as far as downloads care: iOS keeps a page behind
 * the lock screen running only while it plays, and streamed audio needs the
 * connection more than a download does.
 */

import { OFFLINE_SCOPE_PARAM } from './offline-store.mjs';

const HAVE_FUTURE_DATA = 3;

export function isLocalOfflineMedia(media) {
  try {
    const source = new URL(media?.currentSrc || media?.src || '', globalThis.location?.href);
    return source.pathname.startsWith('/__xandrio_offline__/audio/') || source.searchParams.has(OFFLINE_SCOPE_PARAM);
  } catch {
    return false;
  }
}

/** { playing, streaming, buffering } over every media element in the page. */
export function mediaActivity() {
  const activity = { playing: false, streaming: false, buffering: false };
  for (const media of globalThis.document?.querySelectorAll?.('audio, video') || []) {
    if (media.paused !== false || media.ended) continue;
    const local = isLocalOfflineMedia(media);
    if (!local) activity.streaming = true;
    if (media.readyState >= HAVE_FUTURE_DATA) activity.playing = true;
    else if (!local) activity.buffering = true;
  }
  return activity;
}

/** A hidden page that is silent is about to be frozen by the system. */
export function canTransferNow() {
  return !globalThis.document?.hidden || mediaActivity().playing;
}
