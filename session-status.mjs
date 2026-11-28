import { randomUUID } from 'node:crypto';

// Bounded, process-local lifecycle projection. It owns no upstream reads or timers.
export function createSessionStatus({ epoch = randomUUID(), limit = 1024 } = {}) {
  const roots = new Map();
  const pending = new Map();
  let counter = 0;
  const version = () => `${epoch}.${++counter}`;
  let revision = `${epoch}.0`;
  const signature = entry => JSON.stringify([entry.running, entry.activity?.state, entry.activity?.reason, entry.activity?.detail, entry.runKey]);
  function change(entry, update) {
    const before = signature(entry);
    update();
    if (!entry.version || signature(entry) !== before) entry.version = revision = version();
  }
  function observe(sessionId, activity, { baseline = false } = {}) {
    const entry = roots.get(sessionId);
    if (!entry || !activity || !Number.isSafeInteger(activity.seq) || activity.seq <= (entry.localSeq ?? -1) || activity.seq < (entry.seq ?? -1)) return;
    // A historical baseline cannot order a live failure outside durable turns.
    if (baseline && entry.globalPinned && entry.activity?.state === 'error' && entry.activity.detail) return;
    entry.localSeq = activity.seq;
    entry.localMarker = entry.marker;
    change(entry, () => {
      const running = activity.state === 'running';
      if (running && !entry.running) {
        entry.generation++;
        entry.runKey = `${epoch}:${sessionId}:${entry.generation}`;
      }
      const terminal = { state: activity.state, seq: activity.seq, ...(activity.reason ? { reason: activity.reason } : {}), ...(activity.detail ? { detail: activity.detail } : {}) };
      if (!running && terminal.state === 'error' && !terminal.detail && entry.activity?.detail) terminal.detail = entry.activity.detail;
      if (running) entry.activity = undefined;
      else if (entry.running || entry.activity?.state !== terminal.state || entry.activity?.reason !== terminal.reason || entry.activity?.detail !== terminal.detail) entry.activity = terminal;
      entry.running = running;
    });
  }
  // Global notifications have no event sequence. Pin them against unchanged
  // list cuts; a newer turn can supersede the live lifecycle.
  function observeGlobalStatus(sessionId, running) {
    const entry = roots.get(sessionId);
    if (typeof running !== 'boolean') return;
    if (!entry) {
      if (!pending.has(sessionId) && pending.size >= limit) return;
      const hint = pending.get(sessionId) ?? {};
      if (running) { hint.started = true; hint.error = undefined; }
      hint.running = running;
      pending.set(sessionId, hint);
      return;
    }
    const starting = running && !entry.running;
    if (!entry.globalPinned || starting) entry.globalTurn = starting && entry.turn !== undefined ? entry.turn + 1 : entry.turn;
    entry.globalPinned = true;
    change(entry, () => {
      if (starting) {
        entry.generation++;
        entry.runKey = `${epoch}:${sessionId}:${entry.generation}`;
        entry.activity = undefined;
      } else if (!running && entry.running) entry.activity ??= { state: 'ended' };
      entry.running = running;
    });
  }
  function observeError(sessionId, message) {
    const entry = roots.get(sessionId);
    if (typeof message !== 'string' || !message.trim()) return;
    if (!entry) {
      if (!pending.has(sessionId) && pending.size >= limit) return;
      const hint = pending.get(sessionId) ?? {};
      hint.running = false; hint.error = message.slice(0, 4000);
      pending.set(sessionId, hint);
      return;
    }
    if (!entry.globalPinned) entry.globalTurn = entry.turn;
    entry.globalPinned = true;
    change(entry, () => {
      entry.running = false;
      entry.activity = { state: 'error', reason: 'error', detail: message.slice(0, 4000) };
    });
  }
  function ingest(items, knownChildIds, activities = new Map()) {
    for (const id of pending.keys()) if (knownChildIds.has(id)) pending.delete(id);
    for (const id of roots.keys()) if (knownChildIds.has(id)) { roots.delete(id); revision = version(); }
    for (const item of items) {
      const sessionId = item?.sessionId ?? item?.id;
      if (typeof sessionId !== 'string' || !sessionId || knownChildIds.has(sessionId) || typeof item.running !== 'boolean') continue;
      const outline = item.projections?.values?.turnOutline;
      const last = Array.isArray(outline) ? outline.at(-1) : undefined;
      const turn = Number.isSafeInteger(last?.turn) ? last.turn : undefined;
      const seq = Number.isSafeInteger(last?.seq) ? last.seq : undefined;
      const marker = JSON.stringify([turn, seq, item.updatedAt]);
      let entry = roots.get(sessionId);
      if (!entry) {
        // Retain admitted roots without eviction, including terminal state.
        if (roots.size >= limit) continue;
        entry = { sessionId, marker, turn, seq, running: item.running, generation: 1 };
        entry.runKey = turn === undefined ? `${epoch}:${sessionId}:1` : `turn:${turn}`;
        roots.set(sessionId, entry);
        change(entry, () => {});
        const activity = activities.get(sessionId)?.activity;
        if (activity && (seq === undefined || activity.seq >= seq)) observe(sessionId, activity);
        const hint = pending.get(sessionId);
        if (hint) {
          pending.delete(sessionId);
          if (hint.started) observeGlobalStatus(sessionId, true);
          if (hint.error) observeError(sessionId, hint.error);
          else observeGlobalStatus(sessionId, hint.running);
          // This first listing may already include the hinted run's boundary.
          entry.globalTurn = entry.turn;
        }
        continue;
      }
      const older = (turn !== undefined && entry.turn !== undefined && turn < entry.turn)
        || (turn === entry.turn && seq !== undefined && entry.seq !== undefined && seq < entry.seq);
      if (older) continue;
      const newerTurn = turn !== undefined && entry.turn !== undefined && turn > entry.turn;
      // A precise event pins its lifecycle until the listing supplies newer evidence.
      const locallyPinned = entry.localSeq !== undefined
        && (seq !== undefined ? seq <= entry.localSeq : !newerTurn && (marker === entry.localMarker || marker === entry.marker));
      const globallyPinned = entry.globalPinned && !(turn !== undefined && (entry.globalTurn === undefined || turn > entry.globalTurn));
      if (!locallyPinned && !globallyPinned) {
        entry.globalPinned = false;
        change(entry, () => {
          if (newerTurn || (item.running && !entry.running)) {
            entry.generation++;
            entry.runKey = turn === undefined ? `${epoch}:${sessionId}:${entry.generation}` : `turn:${turn}`;
            entry.activity = item.running ? undefined : { state: 'ended' };
          }
          if (!item.running && entry.running) entry.activity = { state: 'ended' };
          entry.running = item.running;
        });
      }
      entry.marker = marker;
      if (turn !== undefined) entry.turn = turn;
      if (seq !== undefined) entry.seq = seq;
    }
  }
  function releaseGlobalPins() {
    for (const entry of roots.values()) entry.globalPinned = false;
  }
  function snapshot() {
    return { revision, items: [...roots.values()].map(entry => ({ sessionId: entry.sessionId, running: entry.running, ...(entry.activity ? { activity: { ...entry.activity } } : {}), version: entry.version, runKey: entry.runKey })) };
  }
  return { ingest, observe, observeGlobalStatus, observeError, releaseGlobalPins, snapshot, running: () => [...roots.values()].some(entry => entry.running) };
}
