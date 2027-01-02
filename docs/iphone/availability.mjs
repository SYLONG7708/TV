// The daily job and the cloud player share one evidence policy. A catalog API
// outage alone says nothing about an individual episode already on a CDN.
export const AVAILABILITY_KEY = 'yingshi:unavailable:v1';
export const SIX_HOURS = 6 * 3600000;
const missing = row => row?.status === 'failed' && !row.verified && [404, 410].includes(Number(row.httpStatus));
export function withHistory(current, previous) {
  const gap = Date.parse(current?.checkedAt) - Date.parse(previous?.checkedAt);
  const comparable = previous?.schemaVersion === 1 && gap >= 0 && gap <= 72 * 3600000;
  const streak = (old, field, same) => !comparable || !same ? 1 :
    Math.min(30, Math.max(1, Number(old?.[field]) || 1) + (gap >= SIX_HOURS ? 1 : 0));
  const sources = {}, signals = {};
  for (const [id, row] of Object.entries(current.sources || {})) {
    const old = previous?.sources?.[id];
    sources[id] = { ...row, apiFailures: row.api === 'failed' ? streak(old, 'apiFailures', old?.api === 'failed') : 0 };
  }
  for (const [key, row] of Object.entries(current.signals || {})) {
    const old = previous?.signals?.[key];
    const { missingChecks, ...rest } = row;
    signals[key] = missing(row) ? { ...rest, missingChecks: streak(old, 'missingChecks', missing(old)) } : rest;
  }
  return { ...current, sources, signals };
}

export function createAvailability({ storage, workId, episodeId, hash, lastSuccess = () => 0, now = Date.now }) {
  const local = new Map(), successful = new Map();
  let report = null, expires = 0, missingKeys = new Set();
  const id = value => hash('https://local.invalid/' + encodeURIComponent(JSON.stringify(String(value))));
  const single = item => item?.kind === 'movie' && (item.episodes?.length || Number(item.episodeCount)) === 1;
  const work = item => id(workId(item) || item.id);
  const key = (item, ep, index) => work(item) + '-' + (single(item) ? 'film' :
    id(ep?.name ? episodeId(ep.name) : item.id + '#' + index));
  try {
    for (const [k, row] of JSON.parse(storage.getItem(AVAILABILITY_KEY) || '[]').slice(-160)) {
      if (/^[a-f0-9]{8}-(film|[a-f0-9]{8})$/.test(k) && row?.until > now() && row.until <= now() + SIX_HOURS
          && Array.isArray(row.signals) && row.signals.every(v => /^[a-f0-9]{8}$/.test(v))) local.set(k, row);
    }
  } catch {}
  function save() {
    while (local.size > 160) local.delete(local.keys().next().value);
    try { storage.setItem(AVAILABILITY_KEY, JSON.stringify([...local])); } catch {}
  }
  function prune() {
    const time = now();
    for (const [k, row] of local) {
      if (row.until <= time || row.until > time + SIX_HOURS ||
          (Date.parse(report?.checkedAt) > row.at && row.signals.some(v => report?.signals?.[v]?.verified === true))) local.delete(k);
    }
    if (time >= expires) { missingKeys.clear(); report = null; }
  }
  function cloud(data) {
    const checked = Date.parse(data?.checkedAt), age = now() - checked;
    if (data?.schemaVersion !== 1 || !Number.isFinite(age) || age < -300000 || age >= 36 * 3600000 ||
        checked <= Date.parse(report?.checkedAt)) return false;
    report = data; expires = checked + 36 * 3600000;
    missingKeys = new Set(Object.entries(data.signals || {}).filter(([, row]) => missing(row) && row.missingChecks >= 2).map(([k]) => k));
    const size = local.size;
    prune();
    if (size !== local.size) save();
    return true;
  }
  function failed({ item, episode, index, urls, online, exhausted, at = now() }) {
    if (!online || !exhausted || !item || !episode || !urls?.length) return false;
    const k = key(item, episode, index);
    if ((successful.get(k) ?? -1) >= at) return false;
    const signals = [...new Set(urls.map(hash).filter(Boolean))].slice(0, 32);
    if (!signals.length) return false;
    successful.delete(k);
    local.delete(k);
    local.set(k, { at, until: at + SIX_HOURS, signals }); save();
    return true;
  }
  function played(item, episode, index) {
    if (!item || !episode) return false;
    const k = key(item, episode, index);
    const recovered = !successful.has(k) && missingKeys.has(hash(episode.url));
    successful.set(k, now());
    if (successful.size > 160) successful.delete(successful.keys().next().value);
    if (local.delete(k)) { save(); return true; }
    return recovered;
  }
  function hiddenEpisode(item, ep, index, peers = [item]) {
    if (!ep || (!local.size && !missingKeys.size)) return false;
    if (!local.size && !missingKeys.has(hash(ep.url))) return false;
    const k = key(item, ep, index);
    if ((local.get(k)?.until || 0) > now()) return true;
    if (!missingKeys.size || now() >= expires || successful.has(k) || !missingKeys.has(hash(ep.url))) return false;
    // An unhydrated alternate or an unsampled URL is a reason to keep the
    // episode available. Only repeated, explicit missing responses count.
    return peers.length > 0 && peers.every(row => {
      if (!row?.episodes?.length || workId(row) !== workId(item)) return false;
      const matches = single(item) && single(row) ? row.episodes :
        row.episodes.filter(e => e.name && ep.name && episodeId(e.name) === episodeId(ep.name));
      return matches.length > 0 && matches.every(e => {
        const all = [e.url, ...(e.variants || []).map(v => v.url)].filter(Boolean);
        return all.length > 0 && all.every(u => missingKeys.has(hash(u)) && !(lastSuccess(u) >= Date.parse(report.checkedAt)));
      });
    });
  }
  function hiddenWork(item, peers) {
    if (!local.size && !missingKeys.size) return false;
    if (local.size && single(item) && (local.get(work(item) + '-film')?.until || 0) > now()) return true;
    // Never discard a whole series just because its first loaded episode failed.
    if (!single(item) || !item.episodes?.length) return false;
    return hiddenEpisode(item, item.episodes[0], 0, peers);
  }
  function nextExpiry() {
    return Math.min(...[...local.values()].map(row => row.until), missingKeys.size ? expires : Infinity);
  }
  return { cloud, failed, played, hiddenWork, hiddenEpisode, prune, nextExpiry,
    active: () => Boolean(local.size || missingKeys.size) };
}
