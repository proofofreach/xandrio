/**
 * Keeps the screen awake while a download runs.
 */

let downloadWakeLock = null;
let downloadWakeLockRequest = null;
let downloadWakeLockActive = false;
let downloadWakeLockVisibilityHandler = null;

function requestDownloadWakeLock() {
  if (downloadWakeLock) return Promise.resolve(true);
  if (downloadWakeLockRequest) return downloadWakeLockRequest;
  if (!downloadWakeLockActive || !navigator.wakeLock?.request || document.hidden) {
    return Promise.resolve(false);
  }
  const pending = (async () => {
    try {
      const sentinel = await navigator.wakeLock.request('screen');
      if (!downloadWakeLockActive) {
        if (sentinel.release) await sentinel.release().catch(() => {});
        return false;
      }
      downloadWakeLock = sentinel;
      sentinel.addEventListener?.('release', () => {
        if (downloadWakeLock === sentinel) downloadWakeLock = null;
      });
      return true;
    } catch {
      return false;
    }
  })().finally(() => {
    if (downloadWakeLockRequest === pending) downloadWakeLockRequest = null;
  });
  downloadWakeLockRequest = pending;
  return pending;
}

export async function holdDownloadWakeLock() {
  if (!navigator.wakeLock?.request) return false;
  downloadWakeLockActive = true;
  if (!downloadWakeLockVisibilityHandler) {
    downloadWakeLockVisibilityHandler = () => {
      if (document.hidden) {
        const sentinel = downloadWakeLock;
        downloadWakeLock = null;
        void sentinel?.release?.().catch(() => {});
      } else if (downloadWakeLockActive && !downloadWakeLock) {
        void requestDownloadWakeLock();
      }
    };
    document.addEventListener('visibilitychange', downloadWakeLockVisibilityHandler);
  }
  return requestDownloadWakeLock();
}

export async function releaseDownloadWakeLock() {
  downloadWakeLockActive = false;
  if (downloadWakeLockVisibilityHandler) {
    document.removeEventListener('visibilitychange', downloadWakeLockVisibilityHandler);
    downloadWakeLockVisibilityHandler = null;
  }
  // A request still open lets go by itself once it is answered.
  const sentinel = downloadWakeLock;
  downloadWakeLock = null;
  if (!sentinel?.release) return;
  await sentinel.release().catch(() => {});
}
