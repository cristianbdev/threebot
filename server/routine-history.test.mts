import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { consecutiveObservedFailures, createRoutineHistory, createRoutineHistoryRoutes, type RoutineHistoryRow } from './routine-history.mts';
import { isRoutineRunning, reportedRoutineRunStatus } from '../shared/routine-status.mts';
import { createDatabase } from './db.mts';
const task = { id: 'task-1', projectId: 'project', threadId: 'thread', lastRunAt: '2026-10-31T12:00:00Z', lastRunStatus: 'succeeded', runCount: 12 };
const projection = (status = 'completed') => ({ messages: [{ id: 'scheduled-task-message:task-1:123:manual', scheduledTaskId: 'task-1', text: 'PRIVATE PROMPT AND TOKEN' }], runs: [{ id: 'run-1', threadId: 'thread', userMessageId: 'scheduled-task-message:task-1:123:manual', requestedAt: '2026-10-31T12:00:00Z', startedAt: '2026-10-31T12:00:01Z', status }] });
async function fixture(t: TestContext, options: { now?: () => string; limit?: number } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'routine-history-test-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const file = join(root, 'history.json');
  return { file, history: createRoutineHistory({ file, ...options }) };
}
test('initial summary is not fabricated history; subsequent dispatch differs from execution', async (t) => {
  const { history, file } = await fixture(t);
  await history.consumeTasks([task]); assert.deepEqual((await history.get(task.id)).rows, []);
  await history.consumeTasks([{ ...task, lastRunAt: '2026-10-31T13:00:00Z', runCount: 13 }]);
  let rows = (await history.get(task.id)).rows; assert.equal(rows[0].status, 'dispatched'); assert.equal(rows[0].source, 'dispatch'); assert.equal(rows[0].runId, null);
  await history.consumeProjection(projection('running'), new Set([task.id]));
  await history.consumeProjection(projection(), new Set([task.id]));
  rows = (await history.get(task.id)).rows; assert.equal(rows.length, 2); assert.equal(rows[1].status, 'completed'); assert.equal(rows[1].trigger, 'manual'); assert.equal(rows[1].runId, 'run-1');
  assert.ok(!(await readFile(file, 'utf8')).includes('PRIVATE'));
  assert.deepEqual(await createRoutineHistory({ file }).get(task.id), await history.get(task.id));
});
test('a completed run whose reply ends in (pass) is recorded as passed, with no reply text kept', async (t) => {
  const { history, file } = await fixture(t);
  const pass = { ...projection('completed'), turnItems: [{ type: 'assistant_message', runId: 'run-1', text: 'Nothing new. (pass)' }] };
  await history.consumeProjection(pass, new Set([task.id]));
  let rows = (await history.get(task.id)).rows;
  assert.equal(rows.length, 1); assert.equal(rows[0].status, 'passed'); assert.equal(rows[0].source, 'execution');
  assert.ok(!(await readFile(file, 'utf8')).includes('Nothing new'), 'the reply itself is never stored');
  // A later read of the same run without its reply keeps the pass it already observed.
  await history.consumeProjection(projection('completed'), new Set([task.id]));
  rows = (await history.get(task.id)).rows;
  assert.equal(rows.length, 1); assert.equal(rows[0].status, 'passed');
  // A status line ending in the word is still a report and stays completed.
  await history.consumeProjection({ ...projection('completed'), runs: [{ ...projection().runs[0], id: 'run-2' }], turnItems: [{ type: 'assistant_message', runId: 'run-2', text: '- lint (pass)' }] }, new Set([task.id]));
  rows = (await history.get(task.id)).rows;
  assert.ok(rows.some((row) => row.runId === 'run-2' && row.status === 'completed'));
});
test('run references require explicit scheduledTaskId and matching userMessageId', async (t) => {
  const { history } = await fixture(t);
  const p = projection(); p.messages[0].scheduledTaskId = 'other-task';
  await history.consumeProjection(p, new Set([task.id])); assert.equal((await history.get(task.id)).rows.length, 0);
  p.messages[0].scheduledTaskId = task.id; p.runs[0].userMessageId = 'unrelated';
  await history.consumeProjection(p, new Set([task.id])); assert.equal((await history.get(task.id)).rows.length, 0);
});
test('concurrent writes merge, bound retention per task and keep skipped/failed/cancelled distinct', async (t) => {
  const { history } = await fixture(t, { limit: 2 });
  await Promise.all(['completed','failed','cancelled'].map((status, n) => { const p = projection(status); p.runs[0].id += n; p.runs[0].startedAt = `2026-10-31T12:0${n}:01Z`; return history.consumeProjection(p, new Set([task.id])); }));
  const result = await history.get(task.id); assert.equal(result.incomplete, true); assert.deepEqual(result.rows.map(r=>r.status), ['cancelled','failed']);
  // Never infer a skipped timer or agent completion from a counter alone.
  await history.consumeTasks([task]); await history.consumeTasks([{...task, runCount: 99}]); assert.equal((await history.get(task.id)).rows.length, 2);
  await history.remove(task.id); assert.equal((await history.get(task.id)).rows.length, 0);
});
test('gateway handler subscribes read-only, records linked executions and rejects invalid requests', async (t) => {
  const { file } = await fixture(t); const calls: string[] = []; const listeners = new Map<string, (event: unknown) => void>();
  const client = {
    stream(tag: string, payload: unknown, onItem: (event: unknown) => void) { calls.push(tag); listeners.set(tag, onItem); queueMicrotask(() => onItem(tag === 'scheduledTasks.subscribe' ? { tasks: [task] } : { kind: 'snapshot', snapshot: { threads: [{ id: 'thread', projectId: 'project', updatedAt: 'now' }] } })); return { cancel() {}, done: new Promise(() => {}) }; },
    async call(tag: string) { calls.push(tag); assert.equal(tag, 'orchestration.getThreadProjection'); return projection(); },
  };
  const routes = createRoutineHistoryRoutes({ rpc: async () => client, file });
  const server = http.createServer(async (req,res) => { if (!(await routes.handle(req,res,new URL(req.url!,'http://localhost')))) { res.writeHead(404); res.end(); } }); server.listen(0,'127.0.0.1'); await once(server,'listening');
  t.after(() => { routes.close(); server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/routine-history`;
  assert.equal((await fetch(url)).status, 400); assert.equal((await fetch(url+'?task=task-1',{method:'POST'})).status, 405);
  let response = await fetch(url+'?task=task-1'); assert.equal(response.status, 200);
  response = await fetch(url+'?task=task-1'); const result = await response.json(); assert.equal(result.rows[0].status,'completed');
  assert.equal((await fetch(url+'?task=missing')).status,404);
  assert.deepEqual([...new Set(calls)].sort(), ['orchestration.getThreadProjection','orchestration.subscribeShell','scheduledTasks.subscribe']);
  assert.ok(!JSON.stringify(result).includes('PRIVATE'));
});
test('a T3 disconnect with projection reads still queued does not throw from the read queue', async (t) => {
  const { file } = await fixture(t);
  const unhandled: unknown[] = []; const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled); t.after(() => { process.off('unhandledRejection', onUnhandled); });
  const reads: (() => void)[] = []; let dropShell!: () => void;
  const threads = ['a', 'b', 'c'].map((id) => ({ id, projectId: 'project', updatedAt: 'now' }));
  const client = {
    stream(tag: string, payload: unknown, onItem: (event: unknown) => void) {
      queueMicrotask(() => onItem(tag === 'scheduledTasks.subscribe' ? { tasks: [task] } : { kind: 'snapshot', snapshot: { threads } }));
      const done = tag === 'orchestration.subscribeShell' ? new Promise<void>((resolve) => { dropShell = resolve; }) : new Promise<void>(() => {});
      return { cancel() {}, done };
    },
    // Two reads run at once; the third waits in the queue.
    call() { return new Promise((resolve) => { reads.push(() => resolve(projection())); }); },
  };
  const routes = createRoutineHistoryRoutes({ rpc: async () => client, file });
  t.after(() => routes.close());
  const server = http.createServer(async (req, res) => { if (!(await routes.handle(req, res, new URL(req.url!, 'http://localhost')))) { res.writeHead(404); res.end(); } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => { server.closeAllConnections(); server.close(); });
  assert.equal((await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/routine-history?task=task-1`)).status, 200);
  await t.waitFor(() => assert.equal(reads.length, 2));
  dropShell(); await new Promise((resolve) => setTimeout(resolve, 10)); // T3 goes away
  reads.shift()!(); await new Promise((resolve) => setTimeout(resolve, 50)); // a read finishes after that
  assert.deepEqual(unhandled, []);
});

test('a new-thread routine finds its conversation from the last dispatch, newest threads first', async (t) => {
  const { file } = await fixture(t);
  const newThreadTask = { id: 'task-new', projectId: 'project', threadId: null, lastRunAt: '2026-10-31T12:00:00Z', lastRunStatus: 'succeeded', runCount: 3 };
  const calls: string[] = [];
  const listeners = new Map<string, (event: unknown) => void>();
  const client = {
    stream(tag: string, _payload: unknown, onItem: (event: unknown) => void) {
      calls.push(tag); listeners.set(tag, onItem);
      queueMicrotask(() => onItem(tag === 'scheduledTasks.subscribe' ? { tasks: [newThreadTask] } : {
        kind: 'snapshot',
        snapshot: { threads: [
          { id: 'later-user-thread', projectId: 'project', updatedAt: '2026-10-31T12:02:00Z' },
          { id: 'routine-thread', projectId: 'project', updatedAt: '2026-10-31T12:00:05Z' },
          { id: 'old-thread', projectId: 'project', updatedAt: '2026-09-01T00:00:00Z' },
          { id: 'other-project', projectId: 'elsewhere', updatedAt: '2026-10-31T12:00:05Z' },
        ] },
      }));
      return { cancel() {}, done: new Promise(() => {}) };
    },
    async call(tag: string, payload: { threadId: string }) {
      calls.push(`${tag}:${payload.threadId}`);
      // The routine's message and run live in routine-thread; the other recent thread is a manual one.
      if (payload.threadId === 'routine-thread') return {
        messages: [{ id: 'scheduled-task-message:task-new:123:manual', scheduledTaskId: 'task-new', text: 'PRIVATE PROMPT AND TOKEN' }],
        runs: [{ id: 'run-1', threadId: 'routine-thread', userMessageId: 'scheduled-task-message:task-new:123:manual', requestedAt: '2026-10-31T12:00:00Z', startedAt: '2026-10-31T12:00:01Z', status: 'completed' }],
      };
      return { messages: [{ id: 'manual', runId: 'manual-run', text: 'hello' }], runs: [{ id: 'manual-run', threadId: payload.threadId, userMessageId: 'manual', requestedAt: '2026-10-31T12:02:00Z', startedAt: '2026-10-31T12:02:01Z', status: 'completed' }] };
    },
  };
  const routes = createRoutineHistoryRoutes({ rpc: async () => client, file });
  const server = http.createServer(async (req, res) => { if (!(await routes.handle(req, res, new URL(req.url!, 'http://localhost')))) { res.writeHead(404); res.end(); } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { routes.close(); server.closeAllConnections(); server.close(); });
  const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/routine-history?task=task-new`);
  assert.equal(response.status, 200);
  const result = await response.json();
  const execution = result.rows.find((row: { source: string }) => row.source === 'execution');
  assert.equal(execution.threadId, 'routine-thread');
  assert.equal(execution.runId, 'run-1');
  assert.ok(!calls.includes('orchestration.getThreadProjection:other-project'), 'a thread in another project is never read');
  assert.ok(calls.filter((call) => call.startsWith('orchestration.getThreadProjection:')).length <= 8, 'the backfill is bounded');
  assert.ok(!JSON.stringify(result).includes('PRIVATE'));
});


test('persisted executions answer the latest thread per task without starting T3 streams', async (t) => {
  const { file, history } = await fixture(t);
  await history.consumeProjection(projection('completed'), new Set([task.id]));
  const calls: string[] = [];
  const client = { stream(tag: string) { calls.push(tag); return { cancel() {}, done: new Promise(() => {}) }; }, async call() { calls.push('call'); return {}; } };
  const routes = createRoutineHistoryRoutes({ rpc: async () => client, file });
  const server = http.createServer(async (req, res) => { if (!(await routes.handle(req, res, new URL(req.url!, 'http://localhost')))) { res.writeHead(404); res.end(); } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { routes.close(); server.closeAllConnections(); server.close(); });
  const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/routine-history/latest?tasks=${encodeURIComponent(task.id)},missing`);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(result.tasks[task.id], { threadId: 'thread', runId: 'run-1', at: '2026-10-31T12:00:01Z', status: 'completed', consecutiveFailures: 0 });
  assert.equal(result.tasks.missing, undefined);
  assert.deepEqual(calls, [], 'a persisted lookup must not open T3 streams');
  assert.equal((await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/routine-history/latest?tasks=`)).status, 400);
});

test('removed threads and authoritative snapshots evict stale thread caches, queued work, and in-flight stamps', async (t) => {
  const { file } = await fixture(t);
  const listeners = new Map<string, (event: unknown) => void>();
  const reads: string[] = [];
  const pendingReads = new Map<string, () => void>();
  const client = {
    stream(tag: string, _payload: unknown, onItem: (event: unknown) => void) {
      listeners.set(tag, onItem);
      queueMicrotask(() => onItem(
        tag === 'scheduledTasks.subscribe'
          ? { tasks: [task] }
          : { kind: 'snapshot', snapshot: { threads: [] } },
      ));
      return { cancel() {}, done: new Promise(() => {}) };
    },
    call(_tag: string, payload: Record<string, unknown>) {
      const threadId = String(payload.threadId);
      reads.push(threadId);
      if (threadId === 'inflight' || threadId === 'blocker') {
        return new Promise((resolve) => { pendingReads.set(threadId, () => resolve(projection())); });
      }
      return Promise.resolve(projection());
    },
  };
  const routes = createRoutineHistoryRoutes({ rpc: async () => client, file });
  const server = http.createServer(async (req, res) => { if (!(await routes.handle(req, res, new URL(req.url!, 'http://localhost')))) { res.writeHead(404); res.end(); } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { routes.close(); server.closeAllConnections(); server.close(); });

  assert.equal((await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/routine-history?task=task-1`)).status, 200);
  const emitShell = listeners.get('orchestration.subscribeShell')!;
  const emitTasks = listeners.get('scheduledTasks.subscribe')!;

  // Threads in another project sit in `threads` until a task matches their project.
  emitShell({ kind: 'thread.updated', thread: { id: 'removed-event', projectId: 'project-b', updatedAt: 'u1' } });
  emitShell({ kind: 'thread.updated', thread: { id: 'removed-snapshot', projectId: 'project-b', updatedAt: 'u1' } });
  emitShell({ kind: 'thread.removed', threadId: 'removed-event' });
  // Authoritative snapshot replaces the roster, evicting removed-snapshot while keeping surviving.
  emitShell({ kind: 'snapshot', snapshot: { threads: [{ id: 'surviving', projectId: 'project-b', updatedAt: 'u1' }] } });
  // A project-only enrichment snapshot (empty threads + resolvedRepositoryIdentityRoots) must not wipe surviving.
  emitShell({ kind: 'snapshot', resolvedRepositoryIdentityRoots: {}, snapshot: { threads: [] } });

  // Fill both worker slots (inflight, blocker) and queue a third thread (queued), then remove queued and inflight.
  emitShell({ kind: 'thread.updated', thread: { id: 'inflight', projectId: 'project', updatedAt: 'u1' } });
  emitShell({ kind: 'thread.updated', thread: { id: 'blocker', projectId: 'project', updatedAt: 'u1' } });
  emitShell({ kind: 'thread.updated', thread: { id: 'queued', projectId: 'project', updatedAt: 'u1' } });
  emitShell({ kind: 'thread.removed', threadId: 'queued' });
  emitShell({ kind: 'thread.removed', threadId: 'inflight' });

  pendingReads.get('inflight')!();
  pendingReads.get('blocker')!();
  await new Promise((resolve) => setTimeout(resolve, 25));

  assert.ok(!reads.includes('queued'), 'removing a queued thread must cancel its pending projection read');

  // Re-adding `inflight` with the same updatedAt must trigger a read (proving the completed in-flight read did not restore a stale stamp).
  const beforeReadd = reads.filter((id) => id === 'inflight').length;
  emitShell({ kind: 'thread.updated', thread: { id: 'inflight', projectId: 'project', updatedAt: 'u1' } });
  await new Promise((resolve) => setTimeout(resolve, 25));
  pendingReads.get('inflight')?.();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(reads.filter((id) => id === 'inflight').length, beforeReadd + 1, 'in-flight read after removal must not restore stamp');

  // Adding a task for project-b enqueues every retained thread in project-b.
  emitTasks({ tasks: [task, { ...task, id: 'task-b', projectId: 'project-b' }] });
  await t.waitFor(() => assert.ok(reads.includes('surviving'), 'enrichment snapshot must preserve surviving thread'));
  // Yield to the mock projection, then wait behind its serialized file write
  // before the fixture attempts to remove the directory.
  await new Promise<void>(resolve => setImmediate(resolve));
  await routes.history.get(task.id);

  assert.ok(!reads.includes('removed-event'), 'thread.removed must evict thread from cache');
  assert.ok(!reads.includes('removed-snapshot'), 'authoritative snapshot must evict absent threads');
});

// ---- consecutive observed failures -------------------------------------------------------------
let rowSeq = 0;
const execution = (at: string, status: string, extra: Partial<RoutineHistoryRow> = {}): RoutineHistoryRow => ({
  id: `execution:t:${++rowSeq}`, taskId: 'task-fail', at, status, trigger: 'scheduled', threadId: 'thread', runId: `run-${rowSeq}`, source: 'execution', ...extra,
});
const dispatch = (at: string, status: string, extra: Partial<RoutineHistoryRow> = {}): RoutineHistoryRow => ({
  id: `dispatch:t:${at}`, taskId: 'task-fail', at, status, trigger: 'scheduled', threadId: null, runId: null, source: 'dispatch', ...extra,
});

test('a streak counts consecutive failed executions and stops at any other outcome', () => {
  assert.equal(consecutiveObservedFailures([]), 0, 'no rows is no streak');
  assert.equal(consecutiveObservedFailures([dispatch('2026-11-01T10:00:00Z', 'dispatched')]), 0, 'a dispatch is not an outcome');
  assert.equal(consecutiveObservedFailures([execution('2026-11-01T10:00:00Z', 'failed')]), 1);
  const three = [execution('2026-11-01T10:00:00Z', 'failed'), execution('2026-11-01T10:01:00Z', 'failed'), execution('2026-11-01T10:02:00Z', 'failed')];
  assert.equal(consecutiveObservedFailures(three), 3);
  assert.equal(consecutiveObservedFailures([...three, dispatch('2026-11-01T10:02:30Z', 'dispatched')]), 3, 'a dispatch between runs adds nothing and hides nothing');
  for (const status of ['completed', 'passed', 'cancelled', 'interrupted', 'rolled_back', 'queued', 'preparing', 'starting', 'running', 'waiting', 'unknown']) {
    assert.equal(consecutiveObservedFailures([execution('2026-11-01T10:03:00Z', status), ...three]), 0, `${status} ends a streak`);
    assert.equal(consecutiveObservedFailures([execution('2026-11-01T10:03:00Z', 'failed'), execution('2026-11-01T10:02:00Z', 'failed'), execution('2026-11-01T10:01:00Z', status), execution('2026-11-01T10:00:00Z', 'failed')]), 2, `${status} stops the count where it was`);
  }
});

test('a tie on the same instant is one observation, and a mixed tie stops before it', () => {
  const tied = [execution('2026-11-01T10:00:00Z', 'failed', { id: 'execution:t:a' }), execution('2026-11-01T10:00:00Z', 'failed', { id: 'execution:t:b' })];
  assert.equal(consecutiveObservedFailures(tied), 2, 'two runs that started at one instant are two failures');
  const mixed = [execution('2026-11-01T10:00:00Z', 'failed', { id: 'execution:t:a' }), execution('2026-11-01T10:00:00Z', 'completed', { id: 'execution:t:b' }), execution('2026-11-01T09:00:00Z', 'failed', { id: 'execution:t:c' })];
  assert.equal(consecutiveObservedFailures(mixed), 0, 'the tie is not read as one outcome or the other');
  assert.equal(consecutiveObservedFailures([...mixed.map((row) => ({ ...row, taskId: 'task-tie' })), execution('2026-11-01T11:00:00Z', 'failed', { id: 'execution:t:new' })]), 1, 'a proven failure after the tie still counts');
  assert.equal(consecutiveObservedFailures([execution('2026-11-01T10:00:00Z', 'failed'), execution('2026-11-01T10:00:00.000Z', 'failed'), execution('2026-11-01T09:00:00Z', 'failed')]), 3, 'the same instant written two ways is still one instant, and both runs count');
});

test('a dispatch that failed after the newest execution invalidates the streak it cannot prove', () => {
  const failed = execution('2026-11-01T10:00:00Z', 'failed');
  assert.equal(consecutiveObservedFailures([failed, dispatch('2026-11-01T10:00:10Z', 'dispatch_failed')]), 0, 'the last attempt never ran, so no streak is proven');
  assert.equal(consecutiveObservedFailures([failed, dispatch('2026-11-01T10:00:05Z', 'dispatch_failed')]), 1, 'within the same five seconds it is still the same attempt');
  assert.equal(consecutiveObservedFailures([failed, dispatch('2026-11-01T09:59:00Z', 'dispatch_failed')]), 1, 'an older failed dispatch says nothing about the newer run');
});

test('the gateway reports the same streak in the history and in the latest run, across a SQLite reread', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'routine-history-failures-'));
  const file = join(root, 'history.json');
  const db = createDatabase(join(root, 'threebot.db'));
  // The database is closed before the folder goes: Windows cannot remove an open file, and t.after runs in order.
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  const saved = createRoutineHistory({ file, db });
  for (const [index, status] of ['failed', 'failed', 'failed', 'completed'].entries()) {
    const p = projection(status);
    p.runs[0].id = `run-${index}`;
    p.runs[0].startedAt = `2026-10-31T12:0${index}:01Z`;
    await saved.consumeProjection(p, new Set([task.id]));
  }
  const expected = { threadId: 'thread', runId: 'run-3', at: '2026-10-31T12:03:01Z', status: 'completed', consecutiveFailures: 0 };
  const inMemory = await saved.latest([task.id]);
  assert.deepEqual(inMemory[task.id], expected);
  assert.equal((await saved.get(task.id)).consecutiveFailures, 0, 'a completed run ends the streak in the same answer');
  // The count is computed from what was persisted, not from this process's memory.
  const reread = createRoutineHistory({ file, db });
  assert.deepEqual(await reread.latest([task.id]), inMemory);
  const history = (await reread.get(task.id)).consecutiveFailures;
  assert.equal(history, 0);
  // Two failed runs after the completed one are a proven streak of two, on top of the one it ended.
  for (const index of [4, 5]) {
    const p = projection('failed');
    p.runs[0].id = `run-${index}`;
    p.runs[0].startedAt = `2026-10-31T12:0${index}:01Z`;
    await reread.consumeProjection(p, new Set([task.id]));
  }
  const third = createRoutineHistory({ file, db });
  assert.equal((await third.get(task.id)).consecutiveFailures, 2);
  assert.deepEqual((await third.latest([task.id]))[task.id], { threadId: 'thread', runId: 'run-5', at: '2026-10-31T12:05:01Z', status: 'failed', consecutiveFailures: 2 });
});

test('long runs whose triggering message fell out of projection.messages still record executions from userMessageId', async (t) => {
  const { history } = await fixture(t);
  const colonTask = 'scheduled-task:command:mcp:550e8400-e29b-41d4-a716-446655440000:schedule-task:nightly';
  await history.consumeProjection({
    messages: [],
    runs: [
      { id: 'run-sched', threadId: 'thread', userMessageId: `scheduled-task-message:${colonTask}:1733800000000:scheduled`, requestedAt: '2026-12-10T01:00:00Z', startedAt: '2026-12-10T01:00:01Z', status: 'completed' },
      { id: 'run-hook', threadId: 'thread', userMessageId: `scheduled-task-message:${colonTask}:webhook:delivery:relay:abc-123`, requestedAt: '2026-12-10T02:00:00Z', startedAt: '2026-12-10T02:00:01Z', status: 'completed' },
      { id: 'run-manual-user', threadId: 'thread', userMessageId: 'plain-user-msg', requestedAt: '2026-12-10T03:00:00Z', startedAt: '2026-12-10T03:00:01Z', status: 'completed' },
    ],
    turnItems: [
      { type: 'assistant_message', runId: 'run-sched', text: 'Nothing to do. (pass)' },
      { type: 'assistant_message', runId: 'run-hook', text: 'Handled event.' },
    ],
  }, new Set([colonTask]));
  const rows = (await history.get(colonTask)).rows;
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => [r.runId, r.trigger, r.status]), [
    ['run-hook', 'webhook', 'completed'],
    ['run-sched', 'scheduled', 'passed'],
  ]);
});

test('reportedRoutineRunStatus and isRoutineRunning match T3 reportedScheduledRunStatus precedence', () => {
  assert.equal(reportedRoutineRunStatus({ lastRunStatus: 'succeeded', lastRunInProgress: true }), 'running');
  assert.equal(isRoutineRunning({ lastRunStatus: 'succeeded', lastRunInProgress: true }), true);
  assert.equal(reportedRoutineRunStatus({ lastRunStatus: 'succeeded', lastRunQueued: true, lastRunInProgress: true }), 'queued');
  assert.equal(isRoutineRunning({ lastRunStatus: 'succeeded', lastRunQueued: true, lastRunInProgress: true }), false);
  assert.equal(reportedRoutineRunStatus({ lastRunStatus: 'succeeded', lastRunQueued: false, lastRunInProgress: true }), 'running');
  assert.equal(reportedRoutineRunStatus({ lastRunStatus: 'succeeded', lastRunInProgress: false }), 'succeeded');
  assert.equal(isRoutineRunning({ lastRunStatus: 'succeeded', lastRunInProgress: false }), false);
  assert.equal(reportedRoutineRunStatus({ lastRunStatus: 'succeeded' }), 'succeeded');
  assert.equal(reportedRoutineRunStatus({ lastRunStatus: 'running', lastRunQueued: true }), 'running');
  assert.equal(isRoutineRunning({ lastRunStatus: 'running', lastRunQueued: true }), true);
  assert.equal(reportedRoutineRunStatus({ lastRunStatus: null, lastRunInProgress: true, lastRunQueued: true }), null);
  assert.equal(reportedRoutineRunStatus({ lastRunInProgress: true, lastRunQueued: true }), undefined);
  for (const status of ['failed', 'never'] as const) {
    assert.equal(reportedRoutineRunStatus({ lastRunStatus: status, lastRunInProgress: true, lastRunQueued: true }), status);
    assert.equal(isRoutineRunning({ lastRunStatus: status, lastRunInProgress: true }), false);
  }
});

test('consumeTasks records lastRunInProgress and lastRunQueued transitions without duplicating rows', async (t) => {
  const { history } = await fixture(t);
  await history.consumeTasks([{ ...task, lastRunInProgress: false }]);
  assert.deepEqual((await history.get(task.id)).rows, []);

  // Queued dispatch -> running turn -> finished turn on the same lastRunAt updates one dispatch row in place.
  const at = '2026-10-31T13:00:00Z';
  await history.consumeTasks([{ ...task, lastRunAt: at, lastRunStatus: 'succeeded', lastRunQueued: true, lastRunInProgress: true, runCount: 13 }]);
  let rows = (await history.get(task.id)).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'queued');

  await history.consumeTasks([{ ...task, lastRunAt: at, lastRunStatus: 'succeeded', lastRunQueued: false, lastRunInProgress: true, runCount: 13 }]);
  rows = (await history.get(task.id)).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'dispatching');

  await history.consumeTasks([{ ...task, lastRunAt: at, lastRunStatus: 'succeeded', lastRunQueued: false, lastRunInProgress: false, runCount: 13 }]);
  rows = (await history.get(task.id)).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'dispatched');
});

test('concurrent history backfill shares in-flight fresh read and never regresses terminal rows to running', async (t) => {
  const { file, history } = await fixture(t);
  // Direct history merge guard: an older active projection must never regress a terminal execution.
  await history.consumeProjection(projection('completed'), new Set([task.id]));
  await history.consumeProjection(projection('running'), new Set([task.id]));
  assert.equal((await history.get(task.id)).rows[0].status, 'completed');

  const listeners = new Map<string, (event: unknown) => void>();
  let resolveFresh!: (value: unknown) => void;
  let coalescedCalls = 0;
  let directCalls = 0;
  const newTask = { ...task, id: 'task-race', threadId: null, lastRunStatus: 'succeeded', lastRunInProgress: true };
  const proj = (status: string) => ({
    messages: [{ id: 'scheduled-task-message:task-race:1:scheduled', scheduledTaskId: 'task-race' }],
    runs: [{ id: 'run-race', threadId: 'thread-race', userMessageId: 'scheduled-task-message:task-race:1:scheduled', requestedAt: '2026-10-31T12:00:00Z', startedAt: '2026-10-31T12:00:01Z', status }],
  });
  const client = {
    stream(tag: string, _payload: unknown, onItem: (event: unknown) => void) {
      listeners.set(tag, onItem);
      queueMicrotask(() => onItem(
        tag === 'scheduledTasks.subscribe'
          ? { tasks: [newTask] }
          : { kind: 'snapshot', snapshot: { threads: [{ id: 'thread-race', projectId: 'project', updatedAt: 'same-stamp' }] } },
      ));
      return { cancel() {}, done: new Promise(() => {}) };
    },
    call() {
      directCalls += 1;
      return new Promise((resolve) => { resolveFresh = resolve; });
    },
  };
  const readProjection = () => {
    coalescedCalls += 1;
    return Promise.resolve(proj('running'));
  };

  const routes = createRoutineHistoryRoutes({ rpc: async () => client, readProjection, file });
  const server = http.createServer(async (req, res) => { if (!(await routes.handle(req, res, new URL(req.url!, 'http://localhost')))) { res.writeHead(404); res.end(); } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { routes.close(); server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  await fetch(`${base}/api/routine-history?task=task-race`);
  await t.waitFor(() => assert.equal(coalescedCalls, 1));
  assert.equal((await routes.history.latest(['task-race']))['task-race']?.status, 'running');

  // Completion starts a direct fresh read on thread-race; while it is in flight, GET /api/routine-history arrives.
  listeners.get('scheduledTasks.subscribe')!({ tasks: [{ ...newTask, lastRunInProgress: false }] });
  await t.waitFor(() => assert.equal(directCalls, 1));
  const pendingHttp = fetch(`${base}/api/routine-history?task=task-race`);
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(coalescedCalls, 1, 'findRunThread must await the in-flight fresh read instead of starting a coalesced read');

  resolveFresh(proj('completed'));
  const body = await (await pendingHttp).json();
  assert.equal(body.rows.find((row: RoutineHistoryRow) => row.source === 'execution')?.status, 'completed');
});

test('bound routine history re-reads when the first completion refresh still returns running with unchanged shell timestamp', async (t) => {
  const { file } = await fixture(t);
  const listeners = new Map<string, (event: unknown) => void>();
  let calls = 0;
  const boundTask = { ...task, id: 'task-lag-first', threadId: 'thread-lag-first', lastRunStatus: 'succeeded', lastRunInProgress: true };
  const proj = (status: string) => ({
    messages: [{ id: 'scheduled-task-message:task-lag-first:1:scheduled', scheduledTaskId: 'task-lag-first' }],
    runs: [{ id: 'run-lag-first', threadId: 'thread-lag-first', userMessageId: 'scheduled-task-message:task-lag-first:1:scheduled', requestedAt: '2026-10-31T12:00:00Z', startedAt: '2026-10-31T12:00:01Z', status }],
  });
  const client = {
    stream(tag: string, _payload: unknown, onItem: (event: unknown) => void) {
      listeners.set(tag, onItem);
      queueMicrotask(() => onItem(
        tag === 'scheduledTasks.subscribe'
          ? { tasks: [boundTask] }
          : { kind: 'snapshot', snapshot: { threads: [{ id: 'thread-lag-first', projectId: 'project', updatedAt: 'same-stamp' }] } },
      ));
      return { cancel() {}, done: new Promise(() => {}) };
    },
    async call() {
      calls += 1;
      // 1st read (initial running), 2nd read (completion refresh still sees running), 3rd read (settled completed).
      return proj(calls <= 2 ? 'running' : 'completed');
    },
  };
  const routes = createRoutineHistoryRoutes({ rpc: async () => client, file });
  const server = http.createServer(async (req, res) => { if (!(await routes.handle(req, res, new URL(req.url!, 'http://localhost')))) { res.writeHead(404); res.end(); } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { routes.close(); server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  await fetch(`${base}/api/routine-history?task=task-lag-first`);
  await t.waitFor(() => assert.equal(calls, 1));

  // Completion event triggers refresh #2, which still sees 'running' and stamps 'same-stamp'.
  listeners.get('scheduledTasks.subscribe')!({ tasks: [{ ...boundTask, lastRunInProgress: false }] });
  await t.waitFor(() => assert.equal(calls, 2));
  await new Promise((resolve) => setTimeout(resolve, 15));

  // Subsequent GET /api/routine-history with the same shell timestamp must re-read and observe 'completed'.
  const res = await (await fetch(`${base}/api/routine-history?task=task-lag-first`)).json();
  assert.equal(calls, 3);
  assert.equal(res.rows.find((row: RoutineHistoryRow) => row.source === 'execution')?.status, 'completed');
});

test('GET /api/routine-history/latest recovers from a stale running row with unchanged shell timestamp', async (t) => {
  const { file } = await fixture(t);
  const listeners = new Map<string, (event: unknown) => void>();
  let calls = 0;
  const boundTask = { ...task, id: 'task-latest-recover', threadId: 'thread-latest-recover', lastRunStatus: 'succeeded', lastRunInProgress: true };
  const proj = (status: string) => ({
    messages: [{ id: 'scheduled-task-message:task-latest-recover:1:scheduled', scheduledTaskId: 'task-latest-recover' }],
    runs: [{ id: 'run-latest-recover', threadId: 'thread-latest-recover', userMessageId: 'scheduled-task-message:task-latest-recover:1:scheduled', requestedAt: '2026-10-31T12:00:00Z', startedAt: '2026-10-31T12:00:01Z', status }],
  });
  const client = {
    stream(tag: string, _payload: unknown, onItem: (event: unknown) => void) {
      listeners.set(tag, onItem);
      queueMicrotask(() => onItem(
        tag === 'scheduledTasks.subscribe'
          ? { tasks: [boundTask] }
          : { kind: 'snapshot', snapshot: { threads: [{ id: 'thread-latest-recover', projectId: 'project', updatedAt: 'same-stamp' }] } },
      ));
      return { cancel() {}, done: new Promise(() => {}) };
    },
    async call() {
      calls += 1;
      return proj(calls <= 2 ? 'running' : 'completed');
    },
  };
  const routes = createRoutineHistoryRoutes({ rpc: async () => client, file });
  const server = http.createServer(async (req, res) => { if (!(await routes.handle(req, res, new URL(req.url!, 'http://localhost')))) { res.writeHead(404); res.end(); } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { routes.close(); server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // Open streams and seed running + lagging first completion read (#2).
  await fetch(`${base}/api/routine-history?task=task-latest-recover`);
  await t.waitFor(() => assert.equal(calls, 1));
  listeners.get('scheduledTasks.subscribe')!({ tasks: [{ ...boundTask, lastRunInProgress: false }] });
  await t.waitFor(() => assert.equal(calls, 2));
  await new Promise((resolve) => setTimeout(resolve, 15));

  // Polling /latest alone (without opening full history) must refresh and return 'completed'.
  const latest = await (await fetch(`${base}/api/routine-history/latest?tasks=task-latest-recover`)).json();
  assert.equal(calls, 3);
  assert.equal(latest.tasks['task-latest-recover']?.status, 'completed');
});

test('GET /api/routine-history/latest refreshes a persisted running row after gateway restart without prior stream connection', async (t) => {
  const { file, history } = await fixture(t);
  const restartTask = { ...task, id: 'task-restart', threadId: 'thread-restart', lastRunStatus: 'succeeded' };
  const proj = (status: string) => ({
    messages: [{ id: 'scheduled-task-message:task-restart:1:scheduled', scheduledTaskId: 'task-restart' }],
    runs: [{ id: 'run-restart', threadId: 'thread-restart', userMessageId: 'scheduled-task-message:task-restart:1:scheduled', requestedAt: '2026-10-31T12:00:00Z', startedAt: '2026-10-31T12:00:01Z', status }],
  });
  // Persist a running row on disk before the restarted route handler ever connects.
  await history.consumeProjection(proj('running'), new Set(['task-restart']));

  let streamOpens = 0;
  let projectionCalls = 0;
  const client = {
    stream(tag: string, _payload: unknown, onItem: (event: unknown) => void) {
      streamOpens += 1;
      queueMicrotask(() => onItem(
        tag === 'scheduledTasks.subscribe'
          ? { tasks: [restartTask] }
          : { kind: 'snapshot', snapshot: { threads: [{ id: 'thread-restart', projectId: 'project', updatedAt: 'u1' }] } },
      ));
      return { cancel() {}, done: new Promise(() => {}) };
    },
    async call() {
      projectionCalls += 1;
      return proj('failed');
    },
  };
  const routes = createRoutineHistoryRoutes({ rpc: async () => client, file });
  const server = http.createServer(async (req, res) => { if (!(await routes.handle(req, res, new URL(req.url!, 'http://localhost')))) { res.writeHead(404); res.end(); } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { routes.close(); server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const res = await (await fetch(`${base}/api/routine-history/latest?tasks=task-restart`)).json();
  assert.ok(streamOpens >= 1, 'persisted active row must connect to observe current task status');
  assert.ok(projectionCalls >= 1, 'terminal task with persisted active row must refresh projection');
  assert.equal(res.tasks['task-restart']?.status, 'failed');
  assert.equal(res.tasks['task-restart']?.consecutiveFailures, 1);
});

test('settleThread drains 65+ sequential shell updates followed by a completion read without stopping early', async (t) => {
  const { file } = await fixture(t);
  const listeners = new Map<string, (event: unknown) => void>();
  const resolvers: Array<(value: unknown) => void> = [];
  const boundTask = { ...task, id: 'task-long-chain', threadId: 'thread-long-chain', lastRunStatus: 'succeeded', lastRunInProgress: true };
  const proj = (status: string) => ({
    messages: [{ id: 'scheduled-task-message:task-long-chain:1:scheduled', scheduledTaskId: 'task-long-chain' }],
    runs: [{ id: 'run-long-chain', threadId: 'thread-long-chain', userMessageId: 'scheduled-task-message:task-long-chain:1:scheduled', requestedAt: '2026-10-31T12:00:00Z', startedAt: '2026-10-31T12:00:01Z', status }],
  });
  const client = {
    stream(tag: string, _payload: unknown, onItem: (event: unknown) => void) {
      listeners.set(tag, onItem);
      queueMicrotask(() => onItem(
        tag === 'scheduledTasks.subscribe'
          ? { tasks: [boundTask] }
          : { kind: 'snapshot', snapshot: { threads: [{ id: 'thread-long-chain', projectId: 'project', updatedAt: 'u0' }] } },
      ));
      return { cancel() {}, done: new Promise(() => {}) };
    },
    call() {
      return new Promise((resolve) => { resolvers.push(resolve); });
    },
  };
  const routes = createRoutineHistoryRoutes({ rpc: async () => client, file });
  const server = http.createServer(async (req, res) => { if (!(await routes.handle(req, res, new URL(req.url!, 'http://localhost')))) { res.writeHead(404); res.end(); } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { routes.close(); server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  let settled = false;
  const httpPromise = fetch(`${base}/api/routine-history?task=task-long-chain`).then(async (r) => { settled = true; return r.json(); });
  await t.waitFor(() => assert.equal(resolvers.length, 1));

  const UPDATES = 66;
  for (let i = 0; i < UPDATES; i += 1) {
    listeners.get('orchestration.subscribeShell')!({ kind: 'thread.updated', thread: { id: 'thread-long-chain', projectId: 'project', updatedAt: `u${i + 1}` } });
    resolvers[i]!(proj('running'));
    await t.waitFor(() => assert.equal(resolvers.length, i + 2));
  }
  listeners.get('scheduledTasks.subscribe')!({ tasks: [{ ...boundTask, lastRunInProgress: false }] });
  resolvers[UPDATES]!(proj('running'));
  await t.waitFor(() => assert.equal(resolvers.length, UPDATES + 2));
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(settled, false, 'settleThread must keep draining past 64 passes');

  resolvers[UPDATES + 1]!(proj('completed'));
  const body = await httpPromise;
  assert.equal(body.rows.find((row: RoutineHistoryRow) => row.source === 'execution')?.status, 'completed');
});

test('concurrent cold /latest requests wait for initial task snapshot, archived fallback reads survive shell snapshot pruning, and disconnect unblocks settleThread immediately', async (t) => {
  // 1. Two concurrent cold /latest requests + archived thread absent from shell snapshot.
  const { file, history } = await fixture(t);
  const archivedTask = { ...task, id: 'task-archived', threadId: 'thread-archived', lastRunStatus: 'succeeded' };
  const proj = (status: string) => ({
    messages: [{ id: 'scheduled-task-message:task-archived:1:scheduled', scheduledTaskId: 'task-archived' }],
    runs: [{ id: 'run-archived', threadId: 'thread-archived', userMessageId: 'scheduled-task-message:task-archived:1:scheduled', requestedAt: '2026-10-31T12:00:00Z', startedAt: '2026-10-31T12:00:01Z', status }],
  });
  await history.consumeProjection(proj('running'), new Set(['task-archived']));

  let emitTasks!: (event: unknown) => void;
  let emitShell!: (event: unknown) => void;
  let resolveProj!: (value: unknown) => void;
  let projCalls = 0;
  const client = {
    stream(tag: string, _payload: unknown, onItem: (event: unknown) => void) {
      if (tag === 'scheduledTasks.subscribe') emitTasks = onItem;
      else emitShell = onItem;
      return { cancel() {}, done: new Promise(() => {}) };
    },
    call() {
      projCalls += 1;
      return new Promise((resolve) => { resolveProj = resolve; });
    },
  };
  const routes = createRoutineHistoryRoutes({ rpc: async () => client, file });
  const server = http.createServer(async (req, res) => { if (!(await routes.handle(req, res, new URL(req.url!, 'http://localhost')))) { res.writeHead(404); res.end(); } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { routes.close(); server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // Launch two concurrent cold /latest requests before the first task snapshot arrives.
  const [req1, req2] = [
    fetch(`${base}/api/routine-history/latest?tasks=task-archived`),
    fetch(`${base}/api/routine-history/latest?tasks=task-archived`),
  ];
  await t.waitFor(() => assert.ok(emitTasks));
  emitTasks({ tasks: [archivedTask] });
  await t.waitFor(() => assert.equal(projCalls, 1));
  await t.waitFor(() => assert.ok(emitShell));
  // Shell snapshot arrives omitting archived thread-archived while its fallback projection read is in flight.
  emitShell({ kind: 'snapshot', snapshot: { threads: [] } });
  resolveProj(proj('completed'));

  const [body1, body2] = await Promise.all([req1.then((r) => r.json()), req2.then((r) => r.json())]);
  assert.equal(body1.tasks['task-archived']?.status, 'completed');
  assert.equal(body2.tasks['task-archived']?.status, 'completed');
  assert.equal(projCalls, 1);

  // 2. Stalled unary RPC during settleThread unblocks immediately on stream disconnect (without waiting for timeoutMs).
  const { file: file2 } = await fixture(t);
  let dropTasks!: () => void;
  let stalledCalls = 0;
  const stalledClient = {
    stream(tag: string, _payload: unknown, onItem: (event: unknown) => void) {
      queueMicrotask(() => onItem(
        tag === 'scheduledTasks.subscribe'
          ? { tasks: [{ ...archivedTask, id: 'task-stall', threadId: 'thread-stall', lastRunInProgress: true }] }
          : { kind: 'snapshot', snapshot: { threads: [{ id: 'thread-stall', projectId: 'project', updatedAt: 'u1' }] } },
      ));
      const done = tag === 'scheduledTasks.subscribe' ? new Promise<void>((resolve) => { dropTasks = resolve; }) : new Promise<void>(() => {});
      return { cancel() {}, done };
    },
    call() {
      stalledCalls += 1;
      return new Promise(() => {});
    },
  };
  const routes2 = createRoutineHistoryRoutes({ rpc: async () => stalledClient, file: file2, timeoutMs: 15_000 });
  const server2 = http.createServer(async (req, res) => { if (!(await routes2.handle(req, res, new URL(req.url!, 'http://localhost')))) { res.writeHead(404); res.end(); } });
  server2.listen(0, '127.0.0.1'); await once(server2, 'listening');
  t.after(() => { routes2.close(); server2.closeAllConnections(); server2.close(); });
  const base2 = `http://127.0.0.1:${(server2.address() as AddressInfo).port}`;

  const startedAt = Date.now();
  const stalledReq = fetch(`${base2}/api/routine-history?task=task-stall`);
  await t.waitFor(() => assert.equal(stalledCalls, 1));
  dropTasks();
  const stalledRes = await stalledReq;
  assert.equal(stalledRes.status, 200);
  assert.ok(Date.now() - startedAt < 2_000, 'disconnect must unblock settleThread immediately without waiting for timeoutMs');

  // 3. Replacing the RPC client while a unary read is stalled also unblocks settleThread immediately.
  const { file: file3 } = await fixture(t);
  let stalledCalls3 = 0;
  let activeClient = {
    stream(tag: string, _payload: unknown, onItem: (event: unknown) => void) {
      queueMicrotask(() => onItem(
        tag === 'scheduledTasks.subscribe'
          ? { tasks: [{ ...archivedTask, id: 'task-swap', threadId: 'thread-swap', lastRunInProgress: true }] }
          : { kind: 'snapshot', snapshot: { threads: [{ id: 'thread-swap', projectId: 'project', updatedAt: 'u1' }] } },
      ));
      return { cancel() {}, done: new Promise<void>(() => {}) };
    },
    call() {
      stalledCalls3 += 1;
      return new Promise(() => {});
    },
  };
  const nextClient = {
    stream(tag: string, _payload: unknown, onItem: (event: unknown) => void) {
      queueMicrotask(() => onItem(
        tag === 'scheduledTasks.subscribe'
          ? { tasks: [{ ...archivedTask, id: 'task-swap', threadId: 'thread-swap', lastRunInProgress: false }] }
          : { kind: 'snapshot', snapshot: { threads: [] } },
      ));
      return { cancel() {}, done: new Promise<void>(() => {}) };
    },
    async call() { return {}; },
  };
  const routes3 = createRoutineHistoryRoutes({ rpc: async () => activeClient, file: file3, timeoutMs: 15_000 });
  const server3 = http.createServer(async (req, res) => { if (!(await routes3.handle(req, res, new URL(req.url!, 'http://localhost')))) { res.writeHead(404); res.end(); } });
  server3.listen(0, '127.0.0.1'); await once(server3, 'listening');
  t.after(() => { routes3.close(); server3.closeAllConnections(); server3.close(); });
  const base3 = `http://127.0.0.1:${(server3.address() as AddressInfo).port}`;

  const swapStart = Date.now();
  const reqOld = fetch(`${base3}/api/routine-history?task=task-swap`);
  await t.waitFor(() => assert.equal(stalledCalls3, 1));
  activeClient = nextClient;
  const reqNew = fetch(`${base3}/api/routine-history?task=task-swap`);
  const [resOld, resNew] = await Promise.all([reqOld, reqNew]);
  assert.equal(resOld.status, 200);
  assert.equal(resNew.status, 200);
  assert.ok(Date.now() - swapStart < 2_000, 'replacing RPC client must unblock settleThread immediately');
});

test('runs with the same start time keep their order after a restart, whatever was saved last', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'routine-ties-')); const file = join(root, 'history.json');
  const db = createDatabase(join(root, 'threebot.db'));
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  const history = createRoutineHistory({ file, db });
  const at = '2026-01-01T00:00:00.000Z';
  const feed = (...runs: Array<[string, string]>) => history.consumeProjection({
    messages: runs.map(([id]) => ({ id: `message-${id}`, scheduledTaskId: 'a' })),
    runs: runs.map(([id, status]) => ({ id, threadId: 'thread', userMessageId: `message-${id}`, requestedAt: at, startedAt: at, status })),
  } as any, new Set(['a']));
  for (const last of ['r1', 'r2']) {
    await feed(['r1', 'running'], ['r2', 'running']);
    await feed([last, 'completed']);
    assert.deepEqual((await createRoutineHistory({ file, db }).get('a')).rows, (await history.get('a')).rows);
  }
});

test('saving to SQLite writes only what changed, and a reread equals memory after edits, trims, removal and a failed save', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'routine-writes-')); const file = join(root, 'history.json');
  const db = createDatabase(join(root, 'threebot.db'));
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  const changes = () => (db.raw.prepare('SELECT total_changes() AS n').get() as { n: number }).n;
  const writes = async (work: () => Promise<unknown>) => { const before = changes(); await work(); return changes() - before; };
  const history = createRoutineHistory({ file, db, limit: 3 });
  const run = (task: string, n: number, status = 'completed') => ({ id: `${task}-${n}`, threadId: `thread-${task}`, userMessageId: `message-${task}-${n}`, requestedAt: `2026-01-0${n}T00:00:00.000Z`, startedAt: `2026-01-0${n}T00:00:00.000Z`, status });
  const projection = (task: string, runs: ReturnType<typeof run>[]) => ({ messages: runs.map((r) => ({ id: r.userMessageId, scheduledTaskId: task })), runs }) as any;
  const feed = (task: string, ...runs: ReturnType<typeof run>[]) => history.consumeProjection(projection(task, runs), new Set([task]));
  const same = async () => {
    for (const task of ['a', 'b']) assert.deepEqual((await createRoutineHistory({ file, db, limit: 3 }).get(task)).rows, (await history.get(task)).rows);
  };

  await feed('a', run('a', 1), run('a', 2), run('a', 3, 'running'));
  await feed('b', run('b', 1));
  await same();
  const summary = [{ id: 'a', lastRunAt: '2026-01-03T00:00:00.000Z', lastRunStatus: 'completed' }] as any;
  assert.equal(await writes(() => history.consumeTasks(summary)), 0, 'an event that changes nothing writes nothing');
  assert.equal(await writes(() => feed('a', run('a', 1), run('a', 2), run('a', 3, 'running'))), 0);
  assert.equal(await writes(() => feed('a', run('a', 3))) <= 2, true, 'one run that finished is one row');
  await same();
  await feed('a', run('a', 4)); // The oldest run falls off the limit.
  assert.equal((await history.get('a')).rows.length, 3);
  await same();

  db.raw.exec("CREATE TRIGGER refuse BEFORE INSERT ON routine_history BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  await assert.rejects(feed('b', run('b', 2)), /disk full/);
  db.raw.exec('DROP TRIGGER refuse');
  await history.consumeTasks(summary);
  await same();
  await history.remove('a');
  assert.equal((await history.get('a')).rows.length, 0);
  await same();
});
