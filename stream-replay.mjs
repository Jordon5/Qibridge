import { randomBytes } from 'node:crypto';

// This cache owns upstream follows, never browser interaction ownership.
export function createStreamReplay({ follow, observe = () => {}, graceMs = 10000, maxFrames = 256, maxBytes = 2 * 1024 * 1024, maxSessions = 8, maxTotalBytes = 16 * 1024 * 1024 } = {}) {
  const entries = new Map();
  let totalBytes = 0, closed = false;
  const reset = 'event:reset-required\ndata:{"error":{"code":"reset_required","message":"Session replay unavailable"}}\n\n';
  function evict(entry, control) {
    if (entry.closed) return;
    entry.closed = true;
    clearTimeout(entry.timer);
    if (entries.get(entry.sessionId) === entry) entries.delete(entry.sessionId);
    totalBytes -= entry.bytes;
    entry.bytes = 0; entry.frames = [];
    try { entry.cancel?.(); } catch {}
    for (const sink of [...entry.clients]) { if (control) sink.write(control); sink.end(); }
    entry.clients.clear();
  }
  function idle(entry) {
    if (!entry.closed && !entry.clients.size && !entry.timer) {
      entry.timer = setTimeout(() => evict(entry), graceMs); entry.timer.unref?.();
    }
  }
  function fail(entry) {
    evict(entry, 'event:failure\ndata:{"error":{"code":"dsh_stream","message":"Session event stream unavailable"}}\n\n');
  }
  function append(entry, frame) {
    if (entry.closed) return;
    try {
      // The upstream snapshot establishes the cut; it must be the first frame.
      if (!entry.latest && frame?.type !== 'snapshot' || entry.latest && frame?.type === 'snapshot') return fail(entry);
      observe(entry.sessionId, frame);
      const counter = entry.latest + 1;
      const token = `${entry.epoch}.${counter}`;
      const wire = `id:${token}\nevent:frame\ndata:${JSON.stringify(frame)}\n\n`;
      const bytes = Buffer.byteLength(wire);
      entry.latest = counter;
      entry.frames.push({ counter, token, wire, bytes }); entry.bytes += bytes; totalBytes += bytes;
      while (entry.frames.length > maxFrames || entry.bytes > maxBytes || totalBytes > maxTotalBytes) {
        const first = entry.frames.shift();
        entry.bytes -= first.bytes; totalBytes -= first.bytes;
      }
      for (const sink of [...entry.clients]) sink.write(wire);
    } catch { fail(entry); }
  }
  function open(sessionId, after, sink) {
    if (closed) { sink.write(reset); sink.end(); return () => {}; }
    let entry = entries.get(sessionId);
    if (after !== undefined) {
      const match = typeof after === 'string' && /^([A-Za-z0-9_-]{32})\.([1-9][0-9]*)$/.exec(after);
      const counter = match ? Number(match[2]) : NaN;
      const earliest = entry?.frames[0]?.counter ?? (entry?.latest + 1);
      if (!entry || !match || match[1] !== entry.epoch || !Number.isSafeInteger(counter) || counter < earliest - 1 || counter > entry.latest) {
        sink.write(reset); sink.end(); return () => {};
      }
      clearTimeout(entry.timer); entry.timer = undefined;
      entry.clients.add(sink);
      sink.write(`event:resumed\ndata:${JSON.stringify({ cursor: after })}\n\n`);
      for (const frame of entry.frames) if (frame.counter > counter) sink.write(frame.wire);
    } else {
      if (entry && !entry.clients.size) { evict(entry); entry = undefined; }
      if (entry && entry.latest && entry.frames[0]?.counter !== 1) { sink.write(reset); sink.end(); return () => {}; }
      if (!entry) {
        while (entries.size >= maxSessions) {
          const idleEntry = [...entries.values()].find(value => !value.clients.size);
          if (!idleEntry) { sink.write(reset); sink.end(); return () => {}; }
          evict(idleEntry);
        }
        entry = { sessionId, epoch: randomBytes(24).toString('base64url'), latest: 0, frames: [], bytes: 0, clients: new Set(), closed: false };
        entries.set(sessionId, entry);
        // Attach before following: implementations may deliver snapshot synchronously.
        Promise.resolve().then(() => entry.closed ? undefined : follow(sessionId, frame => append(entry, frame), () => fail(entry))).then(cancel => {
          entry.cancel = cancel;
          if (entry.closed) { try { cancel?.(); } catch {} }
        }, () => fail(entry));
      }
      clearTimeout(entry.timer); entry.timer = undefined;
      entry.clients.add(sink);
      for (const frame of entry.frames) sink.write(frame.wire);
    }
    let detached = false;
    return () => {
      if (detached) return; detached = true;
      entry.clients.delete(sink); idle(entry);
    };
  }
  return { open, close() { closed = true; for (const entry of [...entries.values()]) evict(entry); } };
}
