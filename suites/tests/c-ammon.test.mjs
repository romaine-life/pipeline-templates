import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {ammonSource} from '../c/ammon.mjs';

const ammonModule = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'c', 'ammon.mjs')).href;

// One job on the runner: it waits for the others to be ready, fetches the pinned source (a stand-in
// fetch that takes a while, so the jobs overlap), then builds from it, reading its files for a
// while, as clang does. It prints the folder it got, or fails.
const job = `
import fs from 'node:fs';
import path from 'node:path';
const {ammonSource} = await import(process.env.AMMON_MODULE);
const go = process.env.GO, pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
fs.writeFileSync(go + '.' + process.pid, '');
while (!fs.existsSync(go)) pause(5);
const fetchInto = folder => {
  for (let i = 0; i < 20; i++) fs.writeFileSync(path.join(folder, 'src' + i + '.c'), 'int x' + i + ';\\n');
  pause(50 + Math.floor(Math.random() * 100));
  fs.writeFileSync(path.join(folder, 'ammon.c'), '#include "src0.c"\\n');
};
const dir = ammonSource({pin: {repository: 'romaine-life/ammon', commit: 'a'.repeat(40)}, token: '', fetchInto});
const until = Date.now() + 600;
while (Date.now() < until) {
  const fd = fs.openSync(path.join(dir, 'ammon.c'), 'r');
  fs.readFileSync(path.join(dir, 'src7.c'));
  pause(10);
  fs.closeSync(fd);
}
process.stdout.write(dir);
`;

function runJob(env) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', job], {env, stdio: ['ignore', 'pipe', 'pipe']});
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('close', code => resolve({code, out, err}));
  });
}

test('jobs fetching a new Ammon pin at once each build from one whole copy, none removed under another (ORD-911)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ammon-source-'));
  try {
    const go = path.join(root, 'go'), n = 4;
    const env = {...process.env, CI_CACHE_ROOT: path.join(root, 'cache'), AMMON_MODULE: ammonModule, GO: go};
    const jobs = Array.from({length: n}, () => runJob(env));
    const deadline = Date.now() + 30000;
    while (fs.readdirSync(root).filter(name => name.startsWith('go.')).length < n && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
    fs.writeFileSync(go, '');
    const results = await Promise.all(jobs);
    for (const r of results) assert.equal(r.code, 0, r.err);
    const dirs = new Set(results.map(r => r.out));
    assert.equal(dirs.size, 1, `the jobs got different folders: ${[...dirs].join(', ')}`);
    const [dir] = dirs;
    assert.ok(fs.existsSync(path.join(dir, 'ammon.c')));
    assert.equal(fs.readdirSync(dir).length, 21);
    // No job's own copy is left beside it.
    assert.deepEqual(fs.readdirSync(path.dirname(dir)), ['source']);
  } finally { fs.rmSync(root, {recursive: true, force: true}); }
});

test('a fetch that gives no ammon.c fails and leaves no folder in the place', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ammon-source-'));
  const saved = process.env.CI_CACHE_ROOT;
  process.env.CI_CACHE_ROOT = path.join(root, 'cache');
  try {
    const pin = {repository: 'romaine-life/ammon', commit: 'b'.repeat(40)};
    assert.throws(() => ammonSource({pin, token: '', fetchInto: folder => fs.writeFileSync(path.join(folder, 'README.md'), '')}), /has no ammon\.c/);
    assert.deepEqual(fs.readdirSync(path.join(root, 'cache', 'c', 'ammon-source', pin.commit)), []);
  } finally {
    if (saved === undefined) delete process.env.CI_CACHE_ROOT; else process.env.CI_CACHE_ROOT = saved;
    fs.rmSync(root, {recursive: true, force: true});
  }
});
