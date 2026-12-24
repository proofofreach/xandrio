/**
 * What the offline modules share while the page is open.
 */

export const session = {
  // Hooks the app passes to initOffline: the open book and the loading panel.
  app: {},
  // Block-storage coordinator (offline-device.mjs), once it has loaded.
  device: null,
  // Titles the coordinator is transferring.
  deviceActivities: new Map(),
  // The one full download this page runs without the coordinator.
  downloadAbort: null,
  downloadBookId: '',
  downloadCompletion: null,
  // Audio kept around the chapter in play.
  rollingAbort: null,
  rollingRequestKey: '',
  rollingCompletions: new Map()
};
