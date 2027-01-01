import test from 'node:test';
import assert from 'node:assert/strict';
import { firstReady, inspectPlaylist, createVodSelector } from '../docs/iphone/vod-selection.mjs';
import { createAutomaticPlayback } from '../docs/iphone/automatic-playback.mjs';
import { createSignalPriority, startupVariants } from '../docs/iphone/signal-priority.mjs';

const url = 'https://media.example/dir/main.m3u8';
const probe = (request, sample = false) => inspectPlaylist(url, new AbortController().signal, request, 600, sample);
const tick = () => new Promise(done => setImmediate(done));

test('playlist check rejects an HTML error with HTTP 200, missing or unreachable streams', async () => {
  assert.equal(await probe(async () => new Response('<html>expired</html>')), 'failed');
  assert.equal(await probe(async () => new Response('', { status: 404 })), 'failed');
  assert.equal(await probe(async () => { throw new TypeError('network'); }, true), 'unreachable');
  assert.equal(await probe(async () => new Response('#EXTM3U\n#EXTINF:5,\nfilm.ts')), 'playlist');
});

test('fallback checks master, rendition and first segment, without reading keys or claiming decoded playback', async () => {
  const calls = [];
  const outcome = await probe(async (u, options) => {
    calls.push([u, options.headers?.Range, options.credentials]);
    if (u === url) return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=850000\nlow/level.m3u8\n');
    if (u.endsWith('level.m3u8')) return new Response('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="private.key"\n#EXTINF:3,\nfirst.ts\n');
    return new Response(new Uint8Array(512), { status: 206 });
  }, true);
  assert.equal(outcome, 'transport');
  assert.deepEqual(calls.map(row => row[0]), [url, 'https://media.example/dir/low/level.m3u8', 'https://media.example/dir/low/first.ts']);
  assert.equal(calls.at(-1)[1], 'bytes=0-511');
  assert.ok(calls.every(row => row[2] === 'omit'));
});

test('opaque routes are not probed with extra requests and Range refusal can fall back to the actual player', async () => {
  for (const raw of ['http://media.example/file.ts', 'https://127.0.0.1/file.ts', 'https://u:p@media.example/file.ts']) {
    let calls = 0;
    const result = await probe(async () => { calls++; return new Response('#EXTM3U\n#EXTINF:4,\n' + raw + '\n'); }, true);
    assert.equal(result, 'uncertain'); assert.equal(calls, 1);
  }
  assert.equal(await probe(async u => u === url ? new Response('#EXTM3U\n#EXTINF:5,\nfile.ts\n') : new Response('', { status: 416 }), true), 'uncertain');
});

test('hung detail cannot hold up a working alternate and its request is cancelled', async () => {
  let aborted = false;
  const first = await firstReady(['slow', 'ok'], async (row, signal) => {
    if (row === 'ok') return row;
    return new Promise(done => signal.addEventListener('abort', () => { aborted = true; done(null); }, { once: true }));
  }, new AbortController().signal, { stagger: 0 });
  assert.equal(first, 'ok'); assert.equal(aborted, true);
});

const entry = i => ({ itemId: 'row' + i, url: 'https://test.example/' + i + '.m3u8', resolved: true });
function fixture({ probe, discover = async () => [] }) {
  const started = [], rank = rows => rows, resolve = async e => [e];
  const player = createAutomaticPlayback({ rank, resolve, discover, exhausted() {},
    start: (row, info) => started.push({ ...row, info }),
    selectVod: (value, signal, onMiss) => createVodSelector({ rank, resolve, probe, onMiss })(value, signal) });
  return { player, started };
}
test('ten failed manifests do not consume the six actual playback attempts', async () => {
  const { player, started } = fixture({ probe: async e => e.url === entry(10).url ? 'playlist' : 'failed' });
  await player.open(Array.from({ length: 11 }, (_, i) => entry(i)), { originalItem: {} });
  assert.equal(started.length, 1); assert.equal(started[0].url, entry(10).url);
  assert.equal(player.snapshot().attempts, 1);
  player.close();
});

test('visible backup starts even while remote lookup is pending, preserving exact requested time', async () => {
  let finish;
  const { player, started } = fixture({ probe: async () => 'playlist', discover: () => new Promise(r => { finish = r; }) });
  await player.open([entry(1), entry(2)], { originalItem: {} });
  await player.failed(started[0], 38.25);
  assert.equal(started[1].url, entry(2).url); assert.equal(started[1].info.position, 38.25);
  player.close(); finish([entry(3)]); await tick(); assert.equal(started.length, 2);
});

test('a warmed backup never interrupts playback by itself, and an uncertain probe cannot force early teardown', async () => {
  for (const verdict of ['transport', 'uncertain']) {
    const { player, started } = fixture({ probe: async e => e.url === entry(2).url ? verdict : 'playlist' });
    await player.open([entry(1), entry(2)], { originalItem: {} });
    player.standby(started[0]); await tick();
    assert.equal(player.hasStandby(started[0]), verdict === 'transport'); assert.equal(started.length, 1);
    await player.failed(started[0], 43.75);
    assert.equal(started[1].url, entry(2).url);
    assert.equal(started[1].info.position, 43.75);
    player.close();
  }
});

test('an expired primary can find a cloud-only option and aborted probes cannot restart a closed movie', async () => {
  const { player, started } = fixture({ probe: async e => e.url === entry(1).url ? 'failed' : 'playlist', discover: async () => [entry(9)] });
  await player.open([entry(1)], { originalItem: {} });
  assert.equal(started[0].url, entry(9).url); player.close();
  let unblock;
  const other = fixture({ probe: () => new Promise(done => { unblock = done; }) });
  const pending = other.player.open([entry(1)], { originalItem: {} }); await tick();
  other.player.close(); unblock('playlist'); await pending; assert.equal(other.started.length, 0);
});

test('keep the original URL behind replacement variants, and scope endpoint history to a short time window', () => {
  assert.deepEqual(startupVariants({ url, variants: [{ url: entry(1).url }] }).map(row => row.url), [entry(1).url, url]);
  let now = Date.UTC(2027, 0, 1); const priority = createSignalPriority({ now: () => now });
  priority.record(entry(1), 'unreachable');
  const other = { url }; assert.equal(priority.rank([entry(2), other])[0], other);
  now += 6 * 60e3; assert.equal(priority.rank([entry(2), other])[0].url, entry(2).url);
});
