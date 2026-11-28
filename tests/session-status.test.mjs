import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSessionStatus } from '../server/session-status.mjs';

const row = (sessionId, running, turn = 1, seq = 1) => ({ sessionId, running, projections: { values: { turnOutline: [{ turn, seq }] } } });
const ingest = (status, items, children = []) => status.ingest(items, new Set(children));

test('root admission is finite without eviction and later child discovery removes admitted roots', () => {
  const status = createSessionStatus({ epoch: 'test' });
  ingest(status, Array.from({ length: 1025 }, (_, i) => row(`r${i}`, true)));
  assert.equal(status.snapshot().items.length, 1024);
  const first = status.snapshot().items[0];
  ingest(status, [row('extra', true), row('r0', false)]);
  assert.equal(status.snapshot().items.length, 1024);
  assert.equal(status.snapshot().items[0].sessionId, 'r0');
  assert.deepEqual(status.snapshot().items[0].activity, { state: 'ended' });
  assert.notEqual(status.snapshot().items[0].version, first.version);
  ingest(status, [], ['r0']);
  assert.equal(status.snapshot().items.length, 1023);
  ingest(status, [row('extra', true)], ['r0']);
  assert.equal(status.snapshot().items.length, 1024);
  assert.ok(!status.snapshot().items.some(item => item.sessionId === 'r0'));
});

test('listing-only completion is generic, first idle is no completion, and repeated cycles get new versions', () => {
  const status = createSessionStatus({ epoch: 'test' });
  ingest(status, [row('idle', false), row('root', true)]);
  assert.equal(status.snapshot().items[0].activity, undefined);
  ingest(status, [row('root', false)]);
  const terminal = status.snapshot().items[1];
  assert.deepEqual(terminal.activity, { state: 'ended' });
  ingest(status, [row('root', true, 2, 4)]);
  const next = status.snapshot().items[1];
  assert.equal(next.activity, undefined);
  assert.notEqual(next.version, terminal.version);
  ingest(status, [row('root', false, 2, 4)]);
  const end = status.snapshot().items[1];
  assert.notEqual(end.version, terminal.version);
  assert.equal(end.runKey, 'turn:2');
  const revision = status.snapshot().revision;
  ingest(status, [{ ...row('root', false, 2, 4), updatedAt: 1000, title: 'private' }]);
  assert.equal(status.snapshot().revision, revision);
});

test('precise events pin unchanged listing watermarks and old history cannot end a newer turn', () => {
  const status = createSessionStatus({ epoch: 'test' });
  ingest(status, [row('root', true, 1, 10)]);
  status.observe('root', { state: 'ended', seq: 11, reason: 'completed' });
  const terminal = status.snapshot();
  ingest(status, [{ ...row('root', true, 1, 10), updatedAt: 999 }]);
  assert.deepEqual(status.snapshot(), terminal);
  ingest(status, [row('root', true, 2, 20)]);
  assert.equal(status.snapshot().items[0].running, true);
  status.observe('root', { state: 'ended', seq: 12, reason: 'completed' });
  assert.equal(status.snapshot().items[0].running, true);
  status.observe('root', { state: 'stopped', seq: 21, reason: 'aborted' });
  assert.equal(status.snapshot().items[0].activity.reason, 'aborted');
});


test('a later already-ended lifecycle never inherits an earlier precise success reason', () => {
  const status = createSessionStatus({ epoch: 'test' });
  ingest(status, [row('root', true)]);
  status.observe('root', { state: 'ended', seq: 2, reason: 'completed' });
  const first = status.snapshot().items[0];
  ingest(status, [row('root', false, 2, 4)]);
  const next = status.snapshot().items[0];
  assert.deepEqual(next.activity, { state: 'ended' });
  assert.equal(next.runKey, 'turn:2');
  assert.notEqual(next.version, first.version);
});


test('a listing catching up with an observed new turn retains its precise end', () => {
  const status = createSessionStatus({ epoch: 'test' });
  ingest(status, [row('root', true, 1, 1)]);
  status.observe('root', { state: 'ended', seq: 2, reason: 'completed' });
  status.observe('root', { state: 'running', seq: 3 });
  status.observe('root', { state: 'stopped', seq: 4, reason: 'aborted' });
  const terminal = status.snapshot();
  ingest(status, [row('root', true, 2, 3)]);
  assert.deepEqual(status.snapshot(), terminal);
  ingest(status, [row('root', false, 2, 4)]);
  assert.deepEqual(status.snapshot(), terminal);
});


test('global events capture a quick run, preserve fatal errors and resist stale list cuts', () => {
  const status = createSessionStatus({ epoch: 'test' });
  ingest(status, [row('root', false)]);
  const baseline = status.snapshot();
  status.observeGlobalStatus('root', true);
  assert.equal(status.snapshot().items[0].running, true);
  status.observeError('root', 'provider rejected request');
  const failed = status.snapshot();
  assert.equal(failed.items[0].activity.detail, 'provider rejected request');
  status.observeGlobalStatus('root', false);
  ingest(status, [row('root', false), row('root', true)]);
  assert.deepEqual(status.snapshot(), failed);
  ingest(status, [row('root', false, 2, 3)]);
  assert.deepEqual(status.snapshot(), failed, 'list catching up with pushed run preserves its error');
  status.observeGlobalStatus('root', true);
  assert.equal(status.snapshot().items[0].activity, undefined);
  status.observeGlobalStatus('root', false);
  const ended = status.snapshot();
  assert.deepEqual(ended.items[0].activity, { state: 'ended' });
  assert.notEqual(ended.revision, baseline.revision);
  assert.notEqual(ended.items[0].runKey, failed.items[0].runKey);
  status.observeGlobalStatus('root', false);
  assert.deepEqual(status.snapshot(), ended);
});

test('global events admit no unknown or child sessions and bounded error details survive precise errors', () => {
  const status = createSessionStatus({ epoch: 'test' });
  ingest(status, [row('root', true), row('child', true)], ['child']);
  status.observeGlobalStatus('unknown', true);
  status.observeError('child', 'not a root');
  status.observeError('root', 'x'.repeat(5000));
  status.observe('root', { state: 'error', seq: 2, reason: 'error' });
  assert.equal(status.snapshot().items.length, 1);
  assert.equal(status.snapshot().items[0].activity.detail.length, 4000);
  status.observe('root', { state: 'running', seq: 3 });
  assert.equal(status.snapshot().items[0].activity, undefined);
});


test('bounded startup hints wait for root admission and discard child errors', () => {
  const status = createSessionStatus({ epoch: 'test', limit: 2 });
  status.observeGlobalStatus('root', true);
  status.observeError('root', 'startup failure');
  status.observeGlobalStatus('root', false);
  status.observeError('child', 'private child failure');
  status.observeError('over-budget', 'not retained');
  assert.deepEqual(status.snapshot().items, []);
  ingest(status, [row('root', false), row('child', false)], ['child']);
  assert.equal(status.snapshot().items.length, 1);
  assert.equal(status.snapshot().items[0].activity.detail, 'startup failure');
  ingest(status, [row('over-budget', false)]);
  assert.equal(status.snapshot().items[1].activity, undefined);
});

test('a startup restart replaces earlier error before admission', () => {
  const status = createSessionStatus({ epoch: 'test' });
  status.observeError('root', 'old error');
  status.observeGlobalStatus('root', true);
  status.observeGlobalStatus('root', false);
  ingest(status, [row('root', false)]);
  assert.deepEqual(status.snapshot().items[0].activity, { state: 'ended' });
});


test('connection loss releases unsequenced live pins so the list recovers missed endings', () => {
  const status = createSessionStatus({ epoch: 'test' });
  ingest(status, [row('root', false)]);
  status.observeGlobalStatus('root', true);
  ingest(status, [row('root', false, 2, 3)]);
  assert.equal(status.snapshot().items[0].running, true);
  status.releaseGlobalPins();
  ingest(status, [row('root', false, 2, 3)]);
  assert.equal(status.snapshot().items[0].running, false);
  assert.deepEqual(status.snapshot().items[0].activity, { state: 'ended' });
});


test('historical completed snapshot cannot erase a newer out-of-turn global error', () => {
  const status = createSessionStatus({ epoch: 'test' });
  ingest(status, [row('root', false, 4, 10)]);
  status.observeError('root', 'activation failed after earlier successful turn');
  const failed = status.snapshot();
  status.observe('root', { state: 'ended', seq: 15, reason: 'completed' }, { baseline: true });
  assert.deepEqual(status.snapshot(), failed);
  status.observe('root', { state: 'running', seq: 16 });
  assert.equal(status.snapshot().items[0].running, true);
  assert.equal(status.snapshot().items[0].activity, undefined);
});
