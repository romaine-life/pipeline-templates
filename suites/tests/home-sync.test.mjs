import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {deliverHomeSync, runMode} from '../release/home-sync.mjs';
import {machines as pcs} from '../release/deliver.mjs';

const server = 'https://f.example';
const list = `${server}/romaine-life/pipeline-templates/raw/branch/main/home-sync/checked-out.json`;
// The destination follows the options; a PC's call adds the merge's time.
const dest = args => args.find(a => a.includes('@'));
const silent = [255, 'ssh: connect to host pc port 22: Connection timed out'];
// An answer list is used in order, its last answer repeating. failures: what the delivery
// returns; error: a delivery that can't start.
const cases = [
  {name: 'every PC delivers', answers: {'nelson@nelsonpc': [[0, 'step: tools\nup to date\n']]}, wakes: 0,
    logs: [/nelsonpc: step: tools/, /nelsonpc: up to date/]},
  {name: 'a silent PC that is not checked out fails the run', answers: {'upstairspc@upstairspc': [silent]}, wakes: 0,
    failures: [/upstairspc: not reachable, and it isn't checked out/]},
  {name: 'a checked-out silent PC is left for later', away: ['nelsonlaptop'], answers: {'nelsonlaptopuser@100.100.110.91': [silent]}, wakes: 0,
    logs: [/nelsonlaptop: checked out and not reachable/]},
  {name: 'a checked-out PC that answers still runs', away: ['nelsonlaptop'], answers: {}, wakes: 0},
  {name: 'the treadmill is woken and delivered to once it answers', answers: {'nelsontreadmill@treadmill': [silent, silent, [0, 'up to date']]}, wakes: 1,
    tries: {treadmill: 3}, logs: [/treadmill: asleep, so it was sent a wake packet/, /treadmill: up to date/]},
  {name: 'a treadmill that never answers fails after its tries', answers: {'nelsontreadmill@treadmill': [silent]}, wakes: 1,
    tries: {treadmill: 13}, failures: [/treadmill: still not reachable 3 minutes after its wake packet/]},
  {name: 'a refused key', answers: {'nelson@nelsonpc': [[255, 'Permission denied (publickey).']]}, wakes: 0, failures: [/nelsonpc: SSH exit 255/]},
  {name: 'the treadmill refuses its host key and is not woken', answers: {'nelsontreadmill@treadmill': [[255, 'Host key verification failed.']]}, wakes: 0, failures: [/treadmill: SSH exit 255/]},
  {name: 'a PC whose home-sync run fails', answers: {'upstairspc@upstairspc': [[1, 'error: step tools failed']]}, wakes: 0, failures: [/upstairspc: SSH exit 1/]},
  {name: 'a failed wake', answers: {'nelsontreadmill@treadmill': [[255, 'No route to host']], 'Nelson@nas': [[1, 'synonet failed']]}, wakes: 1, failures: [/treadmill wake .*: SSH exit 1/]},
  {name: 'an unknown checked-out PC', away: ['oldpc'], answers: {}, wakes: 0, tries: {all: 0}, error: /checked-out.json names oldpc/},
  {name: 'the checked-out list cannot be read', listStatus: 500, answers: {}, wakes: 0, tries: {all: 0}, error: /checked-out PCs: HTTP 500/},
];

test("each PC's home-sync run waits for its result, and only a checked-out PC may be absent", async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'home-sync-test-'));
  t.after(() => fs.rmSync(temp, {recursive: true, force: true}));
  const key = path.join(temp, 'id_ed25519'), hosts = path.join(temp, 'known_hosts');
  fs.writeFileSync(key, 'key');
  fs.writeFileSync(hosts, 'hosts');
  for (const current of cases) {
    const calls = [], logs = [], used = {};
    const spawn = (command, args) => {
      assert.equal(command, 'ssh');
      assert.equal(args[args.indexOf('-i') + 1], key);
      assert.ok(args.includes(`UserKnownHostsFile=${hosts}`));
      calls.push(args);
      const destination = dest(args);
      const answers = current.answers[destination] ?? [[0, '']];
      const n = used[destination] = (used[destination] ?? 0) + 1;
      const [status, text] = answers[Math.min(n, answers.length) - 1];
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      setImmediate(() => { if (text) (status ? child.stderr : child.stdout).emit('data', Buffer.from(text)); child.emit('close', status); });
      return child;
    };
    const fetch = async url => {
      assert.equal(url, list);
      return {ok: !current.listStatus, status: current.listStatus ?? 200, json: async () => current.away ?? []};
    };
    let failures, error;
    try {
      failures = await deliverHomeSync({server, key, hosts, spawn, fetch, pause: async () => {}, log: line => logs.push(line)});
    } catch (caught) { error = caught; }
    if (current.error) assert.match(error?.message ?? '', current.error, current.name);
    else {
      assert.equal(error, undefined, current.name);
      assert.equal(failures.length, (current.failures ?? []).length, `${current.name}: ${failures.join('\n')}`);
      for (const pattern of current.failures ?? []) assert.ok(failures.some(message => pattern.test(message)), `${current.name}: ${pattern}`);
    }
    const wakes = calls.filter(args => dest(args) === 'Nelson@nas');
    assert.equal(wakes.length, current.wakes, `${current.name}: wake packets`);
    for (const pc of pcs) {
      const reached = calls.filter(args => dest(args) === `${pc.user}@${pc.host ?? pc.name}`);
      assert.equal(reached.length, current.tries?.[pc.name] ?? current.tries?.all ?? 1, `${current.name}: ${pc.name} tries`);
      // A PC reached at another address still has its host key checked under its name.
      for (const args of reached) assert.equal(args.includes(`HostKeyAlias=${pc.name}`), !!pc.host, `${current.name}: ${pc.name} host key`);
    }
    if (wakes.length) assert.ok(calls.indexOf(wakes[0]) > calls.findIndex(args => dest(args) === 'nelsontreadmill@treadmill'), 'a wake follows the silent attempt');
    for (const args of calls) {
      const command = args.slice(args.indexOf(dest(args)) + 1);
      if (dest(args) === 'Nelson@nas') assert.equal(command.length, 0, 'the wake sends no command');
      else assert.match(command.join(' '), /^since \d{4}-\d\d-\d\dT[\d:.]+Z$/, `${current.name}: the merge's time`);
      for (const option of ['ConnectionAttempts=1', 'StrictHostKeyChecking=yes', 'BatchMode=yes', 'ServerAliveInterval=15']) assert.ok(args.includes(option), `${current.name}: ${option}`);
    }
    for (const pattern of current.logs ?? []) assert.match(logs.join('\n'), pattern, current.name);
  }
});

test('a Claude config merge asks each PC for the Claude config run alone', async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'home-sync-test-'));
  t.after(() => fs.rmSync(temp, {recursive: true, force: true}));
  const key = path.join(temp, 'id_ed25519'), hosts = path.join(temp, 'known_hosts');
  fs.writeFileSync(key, 'key');
  fs.writeFileSync(hosts, 'hosts');
  const commands = [];
  const spawn = (command, args) => {
    commands.push(args.slice(args.indexOf(dest(args)) + 1).join(' '));
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    setImmediate(() => child.emit('close', 0));
    return child;
  };
  const fetch = async () => ({ok: true, status: 200, json: async () => []});
  const failures = await deliverHomeSync({server, mode: 'claude', key, hosts, spawn, fetch, pause: async () => {}, log: () => {}});
  assert.deepEqual(failures, []);
  assert.equal(commands.length, pcs.length);
  for (const command of commands) assert.match(command, /^claude since \d{4}-\d\d-\d\dT[\d:.]+Z$/);
});

// A run in the repository's listing, as Forgejo's API gives it.
const run = (id, fields = {}) => ({id, workflow_id: 'home-sync.yml', event: 'push', status: 'success', commit_sha: `${id}`.padStart(40, 'a'), ...fields});

test('only a merge whose every file since the last delivered push is Claude config is a Claude config run', async () => {
  const cases = [
    {name: 'Claude config alone', files: ['claude/topics/a.md', 'claude/skills/x/SKILL.md'], mode: 'claude', from: run(8).commit_sha},
    {name: 'a folder without its slash', folder: 'setup/claude', files: ['setup/claude/CLAUDE.md'], mode: 'claude'},
    {name: 'a file outside the folder', files: ['claude/topics/a.md', 'machine/state.json'], mode: '', says: /1 file\(s\) changed outside claude\/, first machine\/state.json/},
    {name: 'a folder that only starts the same', files: ['claude-notes.md'], mode: ''},
    {name: 'nothing changed', files: [], mode: ''},
    {name: 'a dispatch, with no folder', folder: '', files: ['claude/a.md'], mode: '', reads: 0},
    // The last run cancelled or failed: its files are in the range, from the run before it.
    {name: 'an earlier run cancelled', runs: [run(10), run(9, {status: 'cancelled'}), run(8)], files: ['claude/a.md'], mode: 'claude', from: run(8).commit_sha},
    {name: 'an earlier run failed', runs: [run(10), run(9, {status: 'failure'}), run(7)], files: ['claude/a.md'], mode: 'claude', from: run(7).commit_sha},
    {name: 'another workflow and a pull request are not deliveries', runs: [run(10), run(9, {workflow_id: 'checks.yml'}), run(8, {event: 'pull_request'}), run(6)], files: ['claude/a.md'], mode: 'claude', from: run(6).commit_sha},
    {name: 'a later run is not the last delivery', runs: [run(11), run(10), run(8)], files: ['claude/a.md'], mode: 'claude', from: run(8).commit_sha},
    {name: 'no earlier delivery', runs: [run(10), run(9, {status: 'cancelled'})], files: ['claude/a.md'], mode: '', says: /no earlier push run of home-sync.yml succeeded/},
    {name: 'this run not listed', runs: [run(9)], files: ['claude/a.md'], mode: '', says: /isn't among/},
    {name: 'a dispatched run', runs: [run(10, {event: 'workflow_dispatch'}), run(8)], files: ['claude/a.md'], mode: ''},
  ];
  for (const c of cases) {
    const runs = c.runs ?? [run(10), run(8)];
    let reads = 0, ranged;
    const logs = [];
    const get = async part => {
      reads++;
      assert.match(part, /^actions\/runs\?limit=50&page=1$/, c.name);
      return {workflow_runs: runs};
    };
    const diff = (from, to) => { ranged = [from, to]; return c.files; };
    const mode = await runMode({folder: c.folder ?? 'claude/', sha: 'head', runId: '10', get, diff, log: line => logs.push(line)});
    assert.equal(mode, c.mode, c.name);
    if (c.reads !== undefined) assert.equal(reads, c.reads, c.name);
    if (c.from) assert.deepEqual(ranged, [c.from, 'head'], c.name);
    if (c.says) assert.match(logs.join('\n'), c.says, c.name);
    assert.equal(logs.length, c.reads === 0 ? 0 : 1, `${c.name}: says why, once`);
  }
});

test('the runs are read a page at a time until a short page', async () => {
  const pages = [Array.from({length: 50}, (_, i) => run(200 - i)), [run(100), run(90)]];
  let read = 0;
  const get = async part => { assert.equal(part, `actions/runs?limit=50&page=${read + 1}`); return {workflow_runs: pages[read++]}; };
  const mode = await runMode({folder: 'claude/', sha: 'head', runId: '100', get, diff: () => ['claude/a.md'], log: () => {}});
  assert.equal(mode, 'claude');
  assert.equal(read, 2);
});

test("a push's home-sync run: none when no file the PCs take changed, Claude config alone, or full (PIPT-85)", async () => {
  const {homeSyncPaths, pushMode, claudeFolder} = await import('../default/home-sync-push.mjs');
  const runs = {workflow_runs: [{id: 9, workflow_id: 'default/ci.yml', event: 'push', status: 'success', commit_sha: 'b'.repeat(40)}, {id: 10, workflow_id: 'default/ci.yml', event: 'push', status: 'running', commit_sha: 'h'}]};
  const mode = (changed, paths, folder = 'claude/') => pushMode({folder, paths, sha: 'h', runId: '10', get: async () => runs, diff: () => changed, log: () => {}});
  const menus = homeSyncPaths('{"paths": ["trees/*-menu.json", "!trees/profile-*-menu.json"]}');
  assert.equal(await mode(['trees/bookmarks.json', 'trees/profile-3-menu.json'], menus), 'none');
  assert.equal(await mode(['trees/home-menu.json'], menus, ''), 'full');
  assert.equal(await mode(['claude/CLAUDE.md'], null), 'claude');
  assert.equal(await mode(['claude/CLAUDE.md', 'pwsh/profile.ps1'], null), 'full');
  assert.equal(await pushMode({folder: '', paths: null, sha: 'h', runId: '10', get: async () => ({workflow_runs: []}), diff: () => [], log: () => {}}), 'full');
  assert.equal(claudeFolder(['setup/claude/CLAUDE.md', 'setup/init.sh']), 'setup/claude/');
  assert.equal(claudeFolder(['README.md']), '');
  assert.throws(() => homeSyncPaths('{"paths": [], "x": 1}'), /paths alone/);
  assert.throws(() => homeSyncPaths('{"paths": []}'), /list of globs/);
});
