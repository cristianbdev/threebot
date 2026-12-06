import assert from 'node:assert/strict';
import { test } from 'node:test';
import { detectStuckThread } from './watchdog.mts';

const now = Date.parse('2026-12-06T12:00:00Z');
const old = '2026-12-06T09:00:00Z';
const run = { id: 'r', status: 'running', startedAt: old };
const tool = (n: number, patch = {}) => ({ id: String(n), runId: 'r', ordinal: n, type: 'dynamic_tool', toolName: 'search', input: { q: 'same' }, output: 'same', status: 'completed', updatedAt: old, ...patch });
const projection = (items: object[], requests: object[] = []) => ({ runs: [run], turnItems: items, runtimeRequests: requests });

test('flags identical calls and results but not changing inputs or outputs', () => {
  assert.equal(detectStuckThread(projection(Array.from({length: 6}, (_, n) => tool(n))), now)?.signal, 'looping');
  assert.notEqual(detectStuckThread(projection(Array.from({length: 6}, (_, n) => tool(n, { output: String(n), updatedAt: new Date(now).toISOString() }))), now)?.signal, 'looping');
});
test('flags five failures and clears when the run ends or tools progress', () => {
  const items = Array.from({length: 5}, (_, n) => tool(n, {status: 'failed', output: String(n)}));
  assert.equal(detectStuckThread(projection(items), now)?.signal, 'failing');
  assert.equal(detectStuckThread({ runs: [{...run, status: 'completed'}], turnItems: items }, now), null);
  assert.equal(detectStuckThread(projection([...items, tool(6, {status: 'running', updatedAt: new Date(now).toISOString()})]), now), null);
});
test('idle excludes active tools and unanswered cards; overdue cards are distinct', () => {
  assert.equal(detectStuckThread(projection([]), now)?.signal, 'quiet');
  assert.equal(detectStuckThread(projection([tool(1, {status:'running'})]), now), null);
  const card = { id:'card', runId:'r', ordinal:1, type:'user_input_request', requestId:'q', status:'waiting', startedAt: old, updatedAt:old };
  assert.equal(detectStuckThread(projection([card], [{id:'q', status:'pending'}]), now)?.signal, 'card');
  assert.equal(detectStuckThread(projection([{...card, startedAt: new Date(now - 60_000).toISOString()}], [{id:'q', status:'pending'}]), now), null);
});
