import test from 'node:test';
import assert from 'node:assert/strict';
import {dockerTime, pruneHours, pruneBuildCache, PRUNED_TYPES} from '../cluster-service/build-cache.mjs';

const HOUR = 60 * 60 * 1000;

test('Docker times read from the Engine API and the CLI', () => {
  assert.equal(dockerTime('2026-11-19T01:42:14.854020467Z'), Date.UTC(2026, 10, 19, 1, 42, 14, 854));
  assert.equal(dockerTime('2026-11-15 04:24:09.504495422 +0000 UTC'), Date.UTC(2026, 10, 15, 4, 24, 9, 504));
  assert.equal(dockerTime('2026-11-15 04:24:09 -0800 PST'), Date.UTC(2026, 10, 15, 12, 24, 9));
  assert.ok(Number.isNaN(dockerTime('3 weeks ago')));
  assert.ok(Number.isNaN(dockerTime(undefined)));
});

test('the prune keeps a day of activity: a day plus the idle time since the newest use', () => {
  const now = Date.UTC(2026, 11, 11, 21, 0, 0);
  const at = hoursAgo => new Date(now - hoursAgo * HOUR).toISOString();
  // Busy: the newest use was minutes ago, so entries unused for a day go.
  assert.equal(pruneHours([{LastUsedAt: at(0.1)}, {LastUsedAt: at(500)}], now), 25);
  // Quiet for five days: nothing used in the day before the quiet goes.
  assert.equal(pruneHours([{LastUsedAt: at(120)}, {LastUsedAt: at(130)}], now), 144);
  assert.equal(pruneHours([{LastUsedAt: '3 weeks ago'}], now), null);
  assert.equal(pruneHours([], now), null);
});

test('the prune names the layer and source types and never the cache mounts', () => {
  const now = Date.UTC(2026, 11, 11, 21, 0, 0);
  const calls = [];
  const list = () => [{Type: 'exec.cachemount', LastUsedAt: new Date(now - 200 * HOUR).toISOString()}, {Type: 'regular', LastUsedAt: new Date(now - 2 * HOUR).toISOString()}];
  assert.equal(pruneBuildCache({now, list, prune: args => calls.push(args)}), 26);
  assert.deepEqual(calls, PRUNED_TYPES.map(type => ['builder', 'prune', '--force', '--filter', `type=${type}`, '--filter', 'until=26h']));
  assert.ok(!PRUNED_TYPES.includes('exec.cachemount'));
});

test('a failed listing or prune leaves the cache and lets the build go on', () => {
  assert.equal(pruneBuildCache({list: () => { throw new Error('daemon away'); }, prune: () => assert.fail('no prune')}), null);
  assert.equal(pruneBuildCache({list: () => [{LastUsedAt: new Date().toISOString()}], prune: () => { throw new Error('prune refused'); }}), null);
});
