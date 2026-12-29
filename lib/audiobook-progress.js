'use strict';

function transferProgress(item, age = 0) {
  const state = String(item.download_state || '');
  const fraction = Number(item.progress);
  const percentage = fraction > 0 && fraction <= 1
    ? fraction < 0.01 ? '<1%' : Math.floor(fraction * 100) + '%' : '';
  const speed = Number(item.download_speed);
  const moving = Number.isFinite(speed) && speed > 0;
  if (/queued/i.test(state)) return { label: 'Queued on TorBox' };
  if (/paused|stopped/i.test(state)) return { label: 'Paused on TorBox', percentage };
  if (item.download_finished || fraction === 1) return { label: 'Finishing on TorBox', percentage, finishing: true };
  const noSeeds = /stalled.*no seeds/i.test(state);
  const looking = /stalled|waiting|metadata|metadl/i.test(state) || (/checking/i.test(state) && item.size <= 0);
  if (looking && !moving) {
    const empty = !item.download_present && item.seeds === 0 &&
      item.total_downloaded === 0 && item.progress === 0 && item.download_speed === 0;
    // Only active transfers can ask TorBox for more peers. Losing the last
    // peer can make an empty transfer inactive while it still says checking.
    const noPeers = item.active === true && empty && item.peers === 0;
    const noSource = item.active === true
      ? item.availability === 0 || (item.availability == null && (noPeers || noSeeds))
      : item.active === false && item.peers === 0 && item.availability === 0;
    if (age >= 5 * 60_000 && empty && noSource) {
      return { label: 'No complete source found', detail: 'TorBox has received 0 bytes. We’ll keep checking.',
        percentage, noPeers, sourceUnavailable: true };
    }
    return {
      label: noSeeds ? 'Waiting for someone to share' : 'Looking for sources on TorBox',
      detail: noSeeds ? 'TorBox hasn’t found anyone sharing a complete copy yet. We’ll keep checking.' : '',
      percentage, noPeers
    };
  }
  if (/checking/i.test(state)) return { label: 'Checking files on TorBox', percentage };
  if (!moving && !percentage) return { label: 'Requested on TorBox' };
  const detail = moving ? speed >= 1024 ** 2
    ? (speed / 1024 ** 2).toFixed(1) + ' MiB/s' : Math.max(1, Math.round(speed / 1024)) + ' KiB/s' : '';
  return { label: 'Downloading on TorBox', percentage, detail,
    moving: moving || /downloading/i.test(state),
    finishing: (fraction >= 0.95 && fraction < 1) || (moving && item.eta > 0 && item.eta <= 10) };
}

// Back off while waiting for sources. A transfer which starts after hours
// of waiting should get the same fast pickup as one that starts at once.
function pollDelay(status, previous, age, unchanged = 0) {
  const limit = status.finishing && unchanged < 120000 ? 2000 : status.moving ? 8000
    : age < 600000 ? 30000 : age < 3600000 ? 60000 : 120000;
  return Math.min(limit, previous ? previous * 2 : 2000);
}

module.exports = { transferProgress, pollDelay };
