import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {deliverHomeSync} from '../release/home-sync.mjs';
import {machines as pcs} from '../release/deliver.mjs';

const server = 'https://f.example';
const list = `${server}/romaine-life/pipeline-templates/raw/branch/main/home-sync/checked-out.json`;
// The destination follows the options; a PC's call adds the release's time.
const dest = args => args.find(a => a.includes('@'));
const silent = [255, 'ssh: connect to host pc port 22: Connection timed out'];
// An answer list is used in order, its last answer repeating. failures: what the delivery
// returns; error: a delivery that can't start.
const cases = [
  {name: 'every PC delivers', answers: {'nelson@nelsonpc': [[0, 'step: tools\nup to date\n']]}, wakes: 0,
    logs: [/nelsonpc: step: tools/, /nelsonpc: up to date/]},
  {name: 'a silent PC that is not checked out fails the release', answers: {'upstairspc@upstairspc': [silent]}, wakes: 0,
    failures: [/upstairspc: not reachable, and it isn't checked out/]},
  {name: 'a checked-out silent PC is left for later', away: ['nelsonlaptop'], answers: {'nelsonlaptopuser@100.100.110.91': [silent]}, wakes: 0,
    logs: [/nelsonlaptop: checked out and not reachable/]},
  {name: 'a checked-out PC that answers still takes the release', away: ['nelsonlaptop'], answers: {}, wakes: 0},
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
      else assert.match(command.join(' '), /^since \d{4}-\d\d-\d\dT[\d:.]+Z$/, `${current.name}: the release's time`);
      for (const option of ['ConnectionAttempts=1', 'StrictHostKeyChecking=yes', 'BatchMode=yes', 'ServerAliveInterval=15']) assert.ok(args.includes(option), `${current.name}: ${option}`);
    }
    for (const pattern of current.logs ?? []) assert.match(logs.join('\n'), pattern, current.name);
  }
});
