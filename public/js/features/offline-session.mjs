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
  // How often each title's download was asked for, cancelled or removed. An
  // answer to a question asked before the last change is out of date.
  intents: new Map(),
  // Titles whose record no longer fits on this device, with the bytes needed.
  // Kept here because the device could not store it.
  storageStops: new Map(),
  // Audio kept around the chapter in play.
  rollingAbort: null,
  rollingRequestKey: '',
  rollingCompletions: new Map()
};
