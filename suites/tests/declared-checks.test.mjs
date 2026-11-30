import test from 'node:test';
import assert from 'node:assert/strict';
import {command, onPlatform, parseChecks} from '../default/checks.mjs';
import {nativeJob} from '../fingerprints.mjs';
import {plan} from '../check.mjs';

const valid = {store: {run: ['python', 'tools/check.py', '--base', '${BASE}'], platform: 'linux'}, tmux: {run: ['bash', 'setup/tmux/test.sh'], platform: 'windows'}};

test('a declared check is a named command on linux or windows, and nothing else', () => {
  assert.deepEqual(parseChecks(JSON.stringify(valid)), valid);
  for (const [bad, why] of [
    [[], /object of checks/],
    [{Store: valid.store}, /not a check name/],
    [{store: {...valid.store, cwd: 'x'}}, /unknown field cwd/],
    [{store: {...valid.store, platform: 'macos'}}, /linux or windows/],
    [{store: {...valid.store, run: 'python check.py'}}, /list of arguments/],
    [{store: {...valid.store, run: []}}, /list of arguments/],
    [{store: {...valid.store, run: ['echo', '${HEAD}']}}, /one substitution/],
  ]) assert.throws(() => parseChecks(JSON.stringify(bad)), why);
  assert.deepEqual(onPlatform(valid, 'linux'), ['store']);
  assert.deepEqual(onPlatform(valid, 'windows'), ['tmux']);
});

test('${BASE} is the exact base commit, and a check without it needs none', () => {
  const base = 'a'.repeat(40);
  assert.deepEqual(command(valid.store, base), ['python', 'tools/check.py', '--base', base]);
  assert.throws(() => command(valid.store, 'main'), /exact PR base commit/);
  assert.deepEqual(command(valid.tmux, undefined), ['bash', 'setup/tmux/test.sh']);
});

test('each declared check is a job of its platform matrix, which pull-request check runs', () => {
  assert.equal(nativeJob('default.extra', 'store', undefined, 'linux'), 'check-extra-linux (store)');
  assert.equal(nativeJob('default.extra', 'tmux', undefined, 'windows'), 'check-extra-windows (tmux)');
  assert.throws(() => nativeJob('default.extra', 'store'), /needs its platform/);
  const outputs = {'extra-linux': 'true', 'extra-linux-checks': '{"check":["store"]}', 'extra-windows': 'true', 'extra-windows-checks': '{"check":["tmux"]}'};
  // Each runs on its own platform; the other's are the pull request's.
  for (const [platform, runs, skipped] of [['win32', 'tmux', 'store'], ['linux', 'store', 'tmux']]) {
    const jobs = plan('default', outputs, {}, platform).filter(job => job.name.startsWith('default/check-extra'));
    const job = jobs.find(job => job.name.endsWith(`(${runs})`));
    assert.equal(job.steps.at(-1).args.at(-1).replaceAll('\\', '/').endsWith('suites/default/checks.mjs'), true);
    assert.deepEqual(job.steps.at(-1).env, {CHECK: runs});
    assert.match(jobs.find(job => job.name.endsWith(`(${skipped})`)).skip, /^runs on /);
  }
  assert.deepEqual(plan('default', {...outputs, 'extra-linux': 'false', 'extra-windows': 'false'}, {}, 'win32').filter(job => job.name.startsWith('default/check-extra')), []);
});
