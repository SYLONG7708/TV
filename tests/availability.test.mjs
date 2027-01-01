import test from 'node:test';
import assert from 'node:assert/strict';
import { createAvailability, withHistory, AVAILABILITY_KEY, SIX_HOURS } from '../docs/iphone/availability.mjs';
import { episodeIdentity, signalKey, createSignalPriority } from '../docs/iphone/signal-priority.mjs';
import { createAutomaticPlayback } from '../docs/iphone/automatic-playback.mjs';

const at = Date.parse('2027-01-01T00:00:00Z');
const episode = { name: '第01集', url: 'https://example.org/test.m3u8?token=private' };
const film = { title: '測試', id: 'film', year: 2026, kind: 'movie', episodes: [episode] };
const series = { ...film, id: 'series', kind: 'series', episodes: [episode, { ...episode, name: '第02集' }] };
const failure = { item: film, episode, index: 0, online: true, exhausted: true, urls: [episode.url] };
const failed = { status: 'failed', verified: false, httpStatus: 404 };
const input = (time, signal = failed, api = 'failed') => ({ schemaVersion: 1,
  checkedAt: new Date(time).toISOString(), sources: { a: { api } }, signals: { [signalKey(episode.url)]: signal } });
function fixture() {
  const map = new Map(), storage = { getItem: k => map.get(k), setItem: (k, v) => map.set(k, v) };
  let time = at;
  const load = () => createAvailability({ storage, workId: r => [r.kind, r.title, r.year].join('/'),
    episodeId: episodeIdentity, hash: signalKey, now: () => time });
  return { a: load(), load, map, tick: ms => { time += ms; } };
}

test('one missed probe, a manual rerun or a stale report cannot suppress a playable title', () => {
  const { a } = fixture();
  const report = withHistory(input(at), input(at - SIX_HOURS));
  assert.equal(report.sources.a.apiFailures, 2);
  for (const previous of [null, input(at - 1), input(at - 80 * 3600000)]) {
    const next = withHistory(input(at), previous);
    assert.equal(next.sources.a.apiFailures, 1);
    const view = fixture().a; view.cloud(next); assert.equal(view.hiddenWork(film), false);
  }
  a.cloud({ ...report, checkedAt: new Date(at - 40 * 3600000).toISOString() });
  assert.equal(a.hiddenWork(film), false);
  a.cloud(report); assert.equal(a.hiddenWork(film), true);
  const recovered = withHistory(input(at + 1, { verified: true, status: 'ok' }, 'ok'), report);
  a.cloud(recovered); assert.equal(recovered.sources.a.apiFailures, 0);
  assert.equal(a.hiddenWork(film), false);
});

test('only confirmed missing URLs qualify and working or unknown alternatives always stay visible', () => {
  const { a, tick } = fixture();
  for (const httpStatus of [403, 500, 429, 206, 0]) {
    const bad = { ...failed, httpStatus };
    const view = fixture().a; view.cloud(withHistory(input(at, bad), input(at - SIX_HOURS, bad)));
    assert.equal(view.hiddenWork(film), false);
  }
  a.cloud(withHistory(input(at, { ...failed, httpStatus: 410 }), input(at - SIX_HOURS)));
  const peer = { ...film, episodes: [{ ...episode, url: 'https://example.org/other' }] };
  assert.equal(a.hiddenWork(film, [film, peer]), false);
  assert.equal(a.hiddenWork(film, [film, undefined]), false);
  assert.equal(a.hiddenWork({ ...film, episodes: [{ ...episode, variants: peer.episodes }] }), false);
  assert.equal(a.hiddenWork(film), true);
  tick(36 * 3600000); a.prune(); assert.equal(a.hiddenWork(film), false);
});

test('offline, unfinished search, no attempted URL and cancellation never mark a title', async () => {
  const { a } = fixture();
  for (const overrides of [{ online: false }, { exhausted: false }, { urls: [] }, { urls: ['bad'] }])
    assert.equal(a.failed({ ...failure, ...overrides }), false);
  let done;
  const playback = createAutomaticPlayback({ rank: r => r, resolve: async () => [], start: assert.fail,
    exhausted: assert.fail, selectVod: () => new Promise(resolve => { done = resolve; }) });
  const run = playback.open([film], { originalItem: film });
  playback.close(); done(null); await run;
  assert.equal(a.active(), false);
});

test('only the failed movie year is hidden, persists without plaintext and expires after six hours', () => {
  const { a, load, map, tick } = fixture();
  assert.equal(a.failed(failure), true);
  assert.doesNotMatch(map.get(AVAILABILITY_KEY), /example|private|測試/);
  const b = load();
  assert.equal(b.hiddenWork(film), true);
  assert.equal(b.hiddenWork({ ...film, episodes: [], episodeCount: 1 }), true);
  assert.equal(b.hiddenWork({ ...film, year: 2027 }), false);
  assert.equal(b.hiddenWork(series), false);
  assert.equal(b.nextExpiry(), at + SIX_HOURS);
  tick(SIX_HOURS); b.prune(); assert.equal(b.hiddenWork(film), false);
  assert.equal(load().hiddenWork(film), false);
});

test('episode IDs survive sorting without confusing other days, editions or the whole series', () => {
  const { a } = fixture();
  a.failed({ ...failure, item: series });
  assert.equal(a.hiddenWork(series), false);
  assert.equal(a.hiddenEpisode(series, { name: 'EP1' }, 9), true);
  assert.equal(a.hiddenEpisode(series, series.episodes[1], 1), false);
  const item = { ...series, kind: 'variety' };
  a.failed({ ...failure, item, episode: { name: '第20220103(微女人)期' } });
  assert.equal(a.hiddenEpisode(item, { name: '2022-01-03（微女人）' }, 0), true);
  assert.equal(a.hiddenEpisode(item, { name: '20220103' }, 0), false);
  assert.equal(a.hiddenEpisode(item, { name: '20220104(微女人)' }, 0), false);
});

test('successful retry wins over a late network probe and a fresh positive check restores availability', () => {
  const { a, load, tick } = fixture();
  a.failed(failure); tick(25);
  assert.equal(a.played(film, episode, 0), true);
  assert.equal(a.failed({ ...failure, at }), false);
  assert.equal(load().hiddenWork(film), false);
  tick(25); a.failed(failure);
  a.cloud(input(at - 1, { verified: true })); assert.equal(a.hiddenWork(film), true);
  a.cloud(input(at + 100, { verified: true })); assert.equal(a.hiddenWork(film), false);
  assert.equal(load().hiddenWork(film), false);
});

test('recurring API failure changes priority without dropping a proven stream', () => {
  const ranker = createSignalPriority({ now: () => at });
  const report = withHistory(input(at), input(at - SIX_HOURS));
  ranker.setCloud(report);
  const a = { sourceId: 'a', url: 'https://example.org/a' }, b = { sourceId: 'b', url: 'https://example.org/b' };
  assert.deepEqual(ranker.rank([a, b]), [b, a]);
  ranker.record(a, 'playing');
  assert.deepEqual(ranker.rank([a, b]), [a, b]);
});

test('a previously played URL stays visible after reopening with an older missing report', () => {
  const view = createAvailability({ workId: row => row.id, episodeId: episodeIdentity,
    hash: signalKey, lastSuccess: () => at + 1, now: () => at + 2 });
  const report = withHistory(input(at), input(at - SIX_HOURS));
  view.cloud(report); assert.equal(view.hiddenWork(film), false);
  assert.equal(view.cloud(report), false);
  assert.equal(withHistory(input(at), report).sources.a.apiFailures, 2);
  view.cloud(withHistory(input(at + 2), report)); assert.equal(view.hiddenWork(film), true);
});

test('hitting the attempt limit with untried alternatives is not exhaustion evidence', async () => {
  let context, active;
  const playback = createAutomaticPlayback({ rank: r => r, resolve: async () => [],
    start: row => { active = row; }, exhausted: (_, evidence) => { context = evidence; },
    selectVod: async value => value.queue.shift(), discover: async () => [] });
  await playback.open(Array.from({ length: 7 }, (_, i) => ({ url: 'https://example.org/' + i })), { originalItem: film });
  for (let i = 0; i < 6; i++) await playback.failed(active);
  assert.equal(context.complete, false);
  assert.equal(context.urls.length, 6);
  playback.close();
});
