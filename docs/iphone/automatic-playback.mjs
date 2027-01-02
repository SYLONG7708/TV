// A session owns lookups, retries and timers. Closing/changing a movie cancels all of them.
export function createAutomaticPlayback({ rank, resolve, start, exhausted, selectVod, searching = () => {}, discover = async () => [],
  waiting = () => {}, online = () => globalThis.navigator?.onLine !== false,
  now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let generation = 0, session = null;
  const close = () => {
    generation++; session?.controller.abort(); clearTimer(session?.timer); session = null;
  };
  const current = (value, token) => value === session && token === generation && !value.controller.signal.aborted;
  function schedule(value, reason) {
    if (value !== session || value.timer) return;
    const delay = reason === 'offline' ? 5000 : Math.min(300000, 30000 * 2 ** Math.min(4, value.round++));
    waiting({ reason, retryMs: delay });
    value.timer = setTimer(() => {
      value.timer = null;
      if (value !== session) return;
      if (!online()) { schedule(value, 'offline'); return; }
      void retry(value.position);
    }, delay);
    value.timer?.unref?.();
  }
  function lookup(value, token) {
    if (!current(value, token) || value.discovered) return value.lookup;
    value.discovered = true;
    const controller = value.controller;
    value.lookup = (async () => {
      try {
        const found = await discover(value.options, controller.signal);
        if (!current(value, token) || controller !== value.controller) return;
        value.candidates = rank([...value.candidates, ...found]);
        value.queue = rank([...value.queue, ...found.filter(row => !value.rejected.has(row.itemId))]);
      } catch { if (!controller.signal.aborted) value.detailFailures++; }
    })();
    return value.lookup;
  }
  function standby(entry) {
    const value = session, token = generation;
    if (!value || value.attemptId !== entry?.attemptId || !value.options.originalItem || !selectVod
        || value.preparing || value.prepared || value.paused || !online()) return;
    const controller = value.controller;
    const refresh = () => lookup(value, token);
    value.preparing = (async () => {
      if (!value.queue.length) await refresh();
      if (!current(value, token) || controller !== value.controller || !value.queue.length) return;
      const alternate = await selectVod(value, controller.signal, refresh);
      if (!current(value, token) || controller !== value.controller || !alternate) return;
      value.prepared = alternate;
    })().catch(() => {}).finally(() => {
      if (controller === value.controller) value.preparing = null;
    });
  }
  function launch(value, token, next) {
    value.attempts++; value.recoveryAttempts++;
    value.attemptId = token + ':' + value.attempts;
    start({ ...next, attemptId: value.attemptId }, { ...value.options, position: value.position, attempt: value.attempts });
  }
  async function advance(position = 0) {
    const value = session, token = generation;
    if (!value || value.loading || value.paused || value.blocked) return;
    value.position = Math.max(0, Number(position) || 0);
    if (!online()) { schedule(value, 'offline'); return; }
    value.loading = true;
    try {
      while (value.recoveryAttempts < 6 && now() - value.startedAt < 60000) {
        if (value.options.originalItem && selectVod) {
          searching(value);
          const refresh = () => lookup(value, token);
          if (value.preparing) await value.preparing;
          if (!current(value, token) || value.paused) return;
          if (value.prepared) {
            const next = value.prepared; value.prepared = null;
            value.seen.add(next.url); launch(value, token, next); return;
          }
          if (!value.queue.length) await refresh();
          if (!current(value, token) || value.paused) return;
          const count = value.queue.length;
          if (!count) break;
          const next = await selectVod(value, value.controller.signal, refresh);
          if (!current(value, token) || value.paused) return;
          if (!online()) { schedule(value, 'offline'); return; }
          if (next) {
            value.seen.add(next.url);
            launch(value, token, next);
            return;
          }
          await refresh();
          if (!current(value, token) || !value.queue.length) break;
          continue;
        }
        if (!value.queue.length && !value.discovered) await lookup(value, token);
        if (!current(value, token)) return;
        if (!value.queue.length) break;
        const candidate = rank([...value.queue])[0];
        if (!candidate) break;
        value.queue.splice(value.queue.indexOf(candidate), 1);
        let entries = [];
        try { entries = await resolve(candidate, value.controller.signal); } catch { value.detailFailures++; }
        if (!current(value, token)) return;
        const fresh = rank(entries).filter(entry => {
          const key = entry.url || entry.embedUrl;
          if (!key || value.seen.has(key)) return false;
          value.seen.add(key); return true;
        });
        if (!fresh.length) continue;
        const next = fresh.shift();
        value.queue.unshift(...fresh.map(entry => ({ ...entry, resolved: true })));
        for (const entry of fresh) value.seen.delete(entry.url || entry.embedUrl);
        launch(value, token, next);
        return;
      }
      if (!current(value, token)) return;
      exhausted({ attempts: value.attempts, detailFailures: value.detailFailures }, {
        options: value.options,
        urls: [...value.seen, ...value.rejected].filter(url => /^https?:\/\//i.test(url)),
        complete: value.discovered && !value.queue.length && !value.prepared && !value.preparing,
        signal: value.controller.signal,
      });
      schedule(value, 'sources');
    } finally { if (value === session) value.loading = false; }
  }
  async function retry(position = session?.position || 0) {
    const value = session;
    if (!value || value.loading || value.paused) return;
    clearTimer(value.timer); value.timer = null; value.attemptId = '';
    value.blocked = false;
    value.controller.abort(); value.controller = new AbortController();
    value.queue = [...value.candidates]; value.seen.clear(); value.rejected.clear();
    value.discovered = false; value.lookup = null; value.prepared = value.preparing = null;
    value.recoveryAttempts = 0; value.startedAt = now(); value.playedAt = 0;
    return advance(position);
  }
  return {
    open(candidates, options = {}) {
      close(); session = { candidates: [...candidates], queue: [...candidates], seen: new Set(), rejected: new Set(), attempts: 0,
        recoveryAttempts: 0, detailFailures: 0, startedAt: now(), loading: false, options,
        controller: new AbortController(), discovered: false, position: options.position || 0, round: 0 };
      return advance(options.position || 0);
    },
    async failed(entry, position = 0, detail = {}) {
      const value = session, token = generation;
      if (value?.attemptId !== entry?.attemptId) return;
      value.attemptId = ''; value.position = position;
      if (detail.terminal) {
        // A private/removed/non-embeddable video needs user or source action.
        // Keep its explanation on screen, without repeatedly requesting it.
        value.blocked = true;
        clearTimer(value.timer); value.timer = null;
        return;
      }
      if (value.hasPlayed) {
        value.startedAt = now();
        if (now() - value.playedAt >= 90000) { value.recoveryAttempts = 0; value.round = 0; }
        value.hasPlayed = false;
      }
      if (!online()) { schedule(value, 'offline'); return; }
      // Search the cloud index even when the home page loaded only one provider.
      const pending = lookup(value, token);
      if (!value.queue.length && !value.prepared && !value.preparing) await pending;
      if (current(value, token)) return advance(position);
    },
    succeeded(entry) {
      if (session?.attemptId !== entry?.attemptId) return;
      session.hasPlayed = true; session.playedAt = now();
      clearTimer(session.timer); session.timer = null;
    },
    retry, standby,
    hasStandby(entry) { return Boolean(session?.prepared && session.attemptId === entry?.attemptId); },
    intent(action) {
      if (!session) return;
      const wasPaused = session.paused;
      session.paused = action === 'pause';
      if (session.paused) { clearTimer(session.timer); session.timer = null; }
      else if (wasPaused && !session.attemptId && !session.blocked) void retry(session.position);
    },
    reconnect() { if (session?.timer && online()) return retry(session.position); },
    close,
    snapshot: () => session ? { attempts: session.attempts, remaining: session.queue.length,
      checked: session.rejected.size + session.seen.size, loading: session.loading, waiting: Boolean(session.timer), blocked: Boolean(session.blocked) } : null,
  };
}
