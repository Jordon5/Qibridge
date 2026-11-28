/* Classic script: concatenate before the application; no module loader required. */
;(function (root) {
  'use strict';

  root.createRequestScheduler = function createRequestScheduler({
    now = () => performance.now(), setTimer = setTimeout, clearTimer = clearTimeout,
    maxReads = 2, maxBackground = 1, maxHeavy = 1, maxQueue = 64, onSample
  } = {}) {
    for (const [name, value] of Object.entries({ maxReads, maxBackground, maxHeavy, maxQueue })) {
      if (!Number.isInteger(value) || value < (name === 'maxQueue' ? 0 : 1)) {
        throw new RangeError(name + ' must be an integer >= ' + (name === 'maxQueue' ? 0 : 1));
      }
    }
    const queue = [], active = new Set(), pending = new Set(), samples = [];
    let reads = 0, background = 0, heavy = 0, sequence = 0, ageTimer;
    const error = (name, message) => Object.assign(new Error(message), { name });
    const abortError = () => error('AbortError', 'Request cancelled');
    const clock = () => now();
    const eligible = item => reads < maxReads && (item.priority !== 3 || background < maxBackground)
      && (item.priority !== 2 || heavy < maxHeavy);

    function sample(item, outcome) {
      if (item.sampled) return;
      item.sampled = true;
      const end = clock();
      const value = { queueMs: Math.max(0, (item.startedAt ?? end) - item.enqueuedAt),
        serviceMs: item.startedAt === undefined ? 0 : Math.max(0, end - item.startedAt),
        priority: item.priority, outcome };
      samples.push(value);
      if (samples.length > 100) samples.shift();
      if (typeof onSample === 'function') {
        try {
          const result = onSample({ ...value });
          if (result && typeof result.then === 'function') Promise.resolve(result).catch(() => {});
        } catch (_) { /* Diagnostics never affect requests. */ }
      }
    }
    function settle(item, outcome, value) {
      if (item.settled) return;
      item.settled = true;
      pending.delete(item);
      if (item.signal && item.abortListener) item.signal.removeEventListener('abort', item.abortListener);
      sample(item, outcome);
      if (outcome === 'fulfilled') item.resolve(value);
      else item.reject(value);
    }
    function scheduleAge() {
      if (ageTimer !== undefined) clearTimer(ageTimer);
      ageTimer = undefined;
      const time = clock();
      const next = queue.reduce((min, item) => {
        const delay = item.enqueuedAt + 30000 - time;
        return delay > 0 ? Math.min(min, delay) : min;
      }, Infinity);
      if (next !== Infinity) ageTimer = setTimer(() => { ageTimer = undefined; drain(); }, next);
    }
    function drain() {
      const time = clock();
      queue.sort((a, b) => {
        const aAged = time - a.enqueuedAt >= 30000, bAged = time - b.enqueuedAt >= 30000;
        if (aAged !== bAged) return aAged ? -1 : 1;
        return (aAged ? 0 : a.priority - b.priority) || a.id - b.id;
      });
      for (let i = 0; i < queue.length;) {
        if (eligible(queue[i])) start(queue.splice(i, 1)[0]);
        else i++;
      }
      scheduleAge();
    }
    function cancel(item) {
      if (item.settled || (item.write && item.startedAt !== undefined)) return;
      const index = queue.indexOf(item);
      if (index !== -1) queue.splice(index, 1);
      // Settle first: a task's synchronous abort handler may reenter the scheduler.
      settle(item, 'aborted', abortError());
      item.controller.abort();
    }
    function start(item) {
      item.startedAt = clock();
      active.add(item);
      if (!item.bypass) {
        reads++;
        if (item.priority === 3) background++;
        if (item.priority === 2) heavy++;
      }
      let result;
      // Invocation must stay synchronous, including the first fetch in task().
      try { result = item.task(item.controller.signal); }
      catch (cause) { complete(item, false, cause); return; }
      Promise.resolve(result).then(value => complete(item, true, value), cause => complete(item, false, cause));
    }
    function complete(item, success, value) {
      active.delete(item);
      if (!item.bypass) {
        reads--;
        if (item.priority === 3) background--;
        if (item.priority === 2) heavy--;
      }
      settle(item, success ? 'fulfilled' : value?.name === 'AbortError' ? 'aborted' : 'rejected', value);
      drain();
    }
    function run(task, { priority = 1, key, signal, scope, write = false } = {}) {
      if (typeof task !== 'function') return Promise.reject(new TypeError('task must be a function'));
      if (!Number.isInteger(priority) || priority < 0 || priority > 3) {
        return Promise.reject(new RangeError('priority must be 0, 1, 2 or 3'));
      }
      if (signal?.aborted) return Promise.reject(abortError());
      // Mutations are never coalesced. Signal identity prevents shared-abort hazards.
      if (!write && key !== undefined) {
        for (const item of pending) {
          if (!item.write && item.key === key && item.scope === scope && item.priority === priority && item.signal === signal) {
            return item.promise;
          }
        }
      }
      const item = { id: ++sequence, task, priority, key, signal, scope, write,
        bypass: write || priority === 0, controller: new AbortController(), enqueuedAt: clock() };
      item.promise = new Promise((resolve, reject) => { item.resolve = resolve; item.reject = reject; });
      pending.add(item);
      if (signal) {
        item.abortListener = () => { cancel(item); drain(); };
        signal.addEventListener('abort', item.abortListener, { once: true });
      }
      // Previously queued work has already been drained; any remainder is ineligible.
      if (item.bypass || eligible(item)) start(item);
      else {
        if (queue.length >= maxQueue) {
          const oldestBackground = queue.filter(entry => entry.priority === 3).reduce((oldest, entry) =>
            !oldest || entry.id < oldest.id ? entry : oldest, undefined);
          if (oldestBackground) cancel(oldestBackground);
          else {
            settle(item, priority === 3 ? 'aborted' : 'rejected', priority === 3 ? abortError()
              : error('CapacityError', 'Request scheduler queue capacity exceeded'));
            return item.promise;
          }
        }
        queue.push(item);
        drain();
      }
      return item.promise;
    }
    function cancelScope(scope) {
      for (const item of Array.from(pending)) if (item.scope === scope && !item.write) cancel(item);
      drain();
    }
    function snapshot() {
      return { activeReads: reads, activeBackground: background, activeHeavy: heavy,
        activeWrites: Array.from(active).filter(item => item.write).length,
        activeSafetyReads: Array.from(active).filter(item => !item.write && item.priority === 0).length,
        queued: queue.length, queuedByPriority: [0, 1, 2, 3].map(priority => queue.filter(item => item.priority === priority).length),
        limits: { maxReads, maxBackground, maxHeavy, maxQueue, starvationMs: 30000, maxSamples: 100 },
        samples: samples.map(value => ({ ...value })) };
    }
    return { run, cancelScope, snapshot };
  };
})(globalThis);
