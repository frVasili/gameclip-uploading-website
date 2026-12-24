// Whose job is next (server/queue.js)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { place } from '../server/queue.js';

const run = (jobs, running = null) => { const q = []; for (const j of jobs) place(q, running, j); return q.map((j) => j.n).join(' '); };
const job = (owner, n, kind = 'render') => ({ owner, n, kind });
test('one person’s jobs stay in order', () => assert.equal(run([job('a', 1), job('a', 2), job('a', 3)]), '1 2 3'));
test('people take turns: nobody waits behind all of someone’s exports', () => {
  assert.equal(run([job('a', 'a1'), job('a', 'a2'), job('a', 'a3'), job('b', 'b1'), job('c', 'c1'), job('b', 'b2')]), 'a1 b1 c1 a2 b2 a3');
  assert.equal(run([job('a', 'a2'), job('a', 'a3'), job('b', 'b1')], job('a', 'a1')), 'b1 a2 a3', 'the running one counts');
});
test('preparing an upload goes before converting previews', () => {
  assert.equal(run([job('a', 'v1', 'preview'), job('b', 'v2', 'preview'), job('b', 'p1', 'prepare')]), 'p1 v1 v2');
});
