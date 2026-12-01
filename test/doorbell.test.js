import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Doorbell } from '../src/doorbell.js';

test('ring(key) wakes only the waiters of that key; ring() wakes only unkeyed waiters', async () => {
  const bell = new Doorbell();
  const a = bell.wait(500, 'o:1001');
  const b = bell.wait(500, 'o:1002');
  const all = bell.wait(500);
  bell.ring('o:1001');
  assert.equal(await a.promise, true);
  bell.ring();
  assert.equal(await all.promise, true);
  assert.equal(await b.promise, false, 'order 1002 was never rung -> timed out');
});

test('close() releases every waiter immediately', async () => {
  const bell = new Doorbell();
  const waiters = [bell.wait(5000, 'x'), bell.wait(5000)];
  bell.close();
  assert.deepEqual(await Promise.all(waiters.map((w) => w.promise)), [false, false]);
  assert.equal(await bell.wait(1000).promise, false);
});
