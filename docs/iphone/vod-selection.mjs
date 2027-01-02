// A manifest is a routing hint, never proof of audio or video. During failover
// check a short range of the next transport before tearing down the old one.
export const isPlaylist = url => /\.m3u8(?:[?#]|$)/i.test(url || '');
function publicChild(raw, base) {
  try {
    const u = new URL(raw, base);
    if (u.protocol !== 'https:' || u.username || u.password || u.port || !u.hostname.includes('.')
        || /(?:^|\.)localhost$|\.local$|^\d+\.\d+\.\d+\.\d+$/i.test(u.hostname)) return '';
    return u.href;
  } catch { return ''; }
}
export async function inspectPlaylist(url, signal, request = fetch, timeout = 3200, sample = false) {
  const controller = new AbortController();
  if (signal.aborted) return 'cancelled';
  const cancel = () => controller.abort();
  signal.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(cancel, timeout);
  const options = { signal: controller.signal, credentials: 'omit', referrerPolicy: 'strict-origin-when-cross-origin' };
  let samplingSegment = false;
  async function read(target, depth) {
    const res = await request(target, options);
    if (!res.ok) return [400, 401, 403, 404, 410, 451].includes(res.status) ? 'failed' : 'uncertain';
    if (res.url && !/^https:\/\//i.test(res.url)) return 'failed';
    if (!res.body?.getReader) return 'uncertain';
    const reader = res.body.getReader();
    let prefix = '';
    const decoder = new TextDecoder();
    try {
      while (prefix.length < 16384) {
        const { done, value } = await reader.read();
        if (done) break;
        prefix += decoder.decode(value.subarray(0, 16384 - prefix.length), { stream: true });
        if (!/^\s*#EXTM3U(?:\s|$)/.test(prefix)) {
          if (prefix.trimStart().length > 8) return 'failed';
          continue;
        }
        if (!sample) return 'playlist';
        if (/(?:^|\n)[^#\r\n][^\r\n]*[\r\n]/.test(prefix)) break;
      }
    } finally { void reader.cancel().catch(() => {}); }
    if (!/^\s*#EXTM3U(?:\s|$)/.test(prefix)) return 'failed';
    const media = prefix.split(/\r?\n/).map(v => v.trim()).find(v => v && !v.startsWith('#'));
    const child = media && publicChild(media, res.url || target);
    if (!child) return 'uncertain';
    if (/#EXT-X-STREAM-INF:/i.test(prefix)) return depth < 1 ? read(child, depth + 1) : 'uncertain';
    // No keys, credentials or decrypted content are inspected. The HLS engine
    // handles the actual playback. A Range-incompatible server may still work.
    if (!/#EXTINF:/i.test(prefix) || /#EXT-X-BYTERANGE/i.test(prefix)) return 'uncertain';
    samplingSegment = true;
    const test = await request(child, { ...options, headers: { Range: 'bytes=0-511' } });
    try {
      if ([401, 403, 404, 410, 451].includes(test.status)) return 'failed';
      if (!test.ok || !test.body?.getReader) return 'uncertain';
      if (/text\/html|application\/json/i.test(test.headers.get('content-type') || '')) return 'failed';
      const data = test.body.getReader();
      try { return (await data.read()).value?.byteLength ? 'transport' : 'uncertain'; }
      finally { void data.cancel().catch(() => {}); }
    } finally { if (!test.body?.locked) void test.body?.cancel().catch(() => {}); }
  }
  try { return await read(url, 0); }
  catch {
    if (signal.aborted) return 'cancelled';
    return controller.signal.aborted || samplingSegment ? 'uncertain' : 'unreachable';
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
    controller.abort();
  }
}

// Prefer the best ranked row, then hedge with at most two other metadata
// requests. A cancelled worker cannot mutate the queue of a new episode.
export async function firstReady(rows, load, parent, { width = 3, stagger = 130 } = {}) {
  if (!rows.length || parent.aborted) return null;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  parent.addEventListener('abort', cancel, { once: true });
  let cursor = 0;
  const worker = async slot => {
    if (slot && stagger) await new Promise(done => {
      const wake = () => { clearTimeout(timer); controller.signal.removeEventListener('abort', wake); done(); };
      const timer = setTimeout(wake, slot * stagger);
      controller.signal.addEventListener('abort', wake, { once: true });
    });
    while (!controller.signal.aborted && cursor < rows.length) {
      const row = rows[cursor++];
      const result = await load(row, controller.signal);
      if (result && !controller.signal.aborted) return result;
    }
    throw new Error('no-candidate');
  };
  try {
    return await Promise.any(Array.from({ length: Math.min(width, rows.length) }, (_, i) => worker(i)));
  } catch { return null; }
  finally { cancel(); parent.removeEventListener('abort', cancel); }
}

export function candidateId(row) {
  return row.url || row.embedUrl || row.itemId || row.item?.id || '';
}

export function createVodSelector({ rank, resolve, probe, onMiss = () => {}, onProbe = () => {} }) {
  return async function choose(value, parent) {
    const blocked = value.rejected;
    const eligible = row => !blocked.has(candidateId(row)) && !value.seen.has(candidateId(row));
    const rows = rank(value.queue.filter(eligible)).slice(0, 24);
    const working = new Set(), uncertain = [], finished = new Set(), extra = [];
    if (!rows.length) { value.queue = []; return null; }
    const check = async (candidate, signal) => {
      let entries;
      try { entries = candidate.resolved ? [candidate] : await resolve(candidate, signal); }
      catch {
        if (!signal.aborted) { value.detailFailures++; finished.add(candidate); onMiss(); }
        return null;
      }
      if (signal.aborted) return null;
      const choices = rank(entries).filter(entry => entry.url && eligible(entry));
      finished.add(candidate);
      // Every variant remains eligible even if its sibling wins this race.
      extra.push(...choices);
      if (!choices.length) onMiss();
      for (const entry of choices) {
        if (signal.aborted) return null;
        if (working.has(entry.url)) continue;
        working.add(entry.url);
        let verdict;
        try { verdict = await probe(entry, signal); } catch { verdict = 'uncertain'; }
        if (signal.aborted || verdict === 'cancelled') return null;
        if (verdict === 'uncertain') { uncertain.push(entry); continue; }
        if (verdict === 'failed' || verdict === 'unreachable') {
          blocked.add(entry.url);
          onProbe(entry, verdict); onMiss(); continue;
        }
        return entry;
      }
      return null;
    };
    const winner = await firstReady(rows, check, parent);
    if (parent.aborted) return null;
    const selected = winner || (value.preparing ? null : rank(uncertain)[0]) || null;
    for (const candidate of finished) if (candidate.itemId && !candidate.resolved) blocked.add(candidate.itemId);
    value.queue = rank([...value.queue.filter(row => !finished.has(row)), ...extra]
      .filter(row => eligible(row) && (!selected || candidateId(row) !== selected.url)));
    return selected;
  };
}
