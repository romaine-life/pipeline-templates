import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {publishMade} from '../rust/build.mjs';

// A build like ordos's: its repository's hand-written at-app.toml (ORD-57) and the files it
// names in the executable's folder under Cargo's build-dir, the executable itself already in
// dist under its triple.
const appToml = `schema = 1
[apps.ordos]
entry = 'ordos.exe'
handoff = { installed = ['install'] }
[apps.ordos.assets]
'ordos-windows-amd64.exe' = 'ordos.exe'
'ordos-wer.dll' = 'ordos-wer.dll'
'ordos-data.zip' = 'data'
'conpty.dll' = 'conpty.dll'
`;

function world(manifest = appToml, name = 'at-app.toml') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-made-'));
  const target = 'x86_64-pc-windows-msvc', dir = path.join(root, 'build', target, 'release'), dist = path.join(root, 'dist');
  fs.mkdirSync(path.join(dir, 'data', 'tuner'), {recursive: true});
  fs.mkdirSync(dist);
  fs.writeFileSync(path.join(dir, 'ordos-wer.dll'), 'wer');
  fs.writeFileSync(path.join(dir, 'data', 'tuner', 'model.onnx'), 'model');
  fs.writeFileSync(path.join(dist, `ordos-${target}.exe`), 'exe');
  const repoManifest = path.join(root, name);
  if (manifest !== null) fs.writeFileSync(repoManifest, manifest);
  return {root, target, dist, repoManifest, folders: [path.join(root, 'build'), path.join(root, 'target')]};
}

test('a made build publishes the files its committed at-app.toml names, the data folder zipped', () => {
  const w = world();
  publishMade(w);
  assert.deepEqual(fs.readdirSync(w.dist).sort(), ['ordos-data.zip', 'ordos-wer.dll', 'ordos-x86_64-pc-windows-msvc.exe']);
  assert.equal(fs.readFileSync(path.join(w.dist, 'ordos-data.zip')).subarray(0, 2).toString(), 'PK');
});

test('a made build with no committed manifest fails: nothing names its assets', () => {
  const w = world(null);
  assert.throws(() => publishMade(w), /isn't in the repository/);
});

test('a build from before ordos committed its manifest publishes what its generated at-app.json names', () => {
  const w = world(null);
  const dir = path.join(w.root, 'build', w.target, 'release');
  fs.writeFileSync(path.join(dir, 'at-app.json'), JSON.stringify({schema: 1, apps: {ordos: {entry: 'ordos.exe', assets: {'ordos-wer.dll': 'ordos-wer.dll', 'ordos-data.zip': 'data'}}}}));
  publishMade(w);
  assert.deepEqual(fs.readdirSync(w.dist).sort(), ['ordos-data.zip', 'ordos-wer.dll', 'ordos-x86_64-pc-windows-msvc.exe']);
});

test('a manifest naming none of what the build left fails', () => {
  const w = world("schema = 1\n[apps.ordos]\nentry = 'ordos.exe'\n[apps.ordos.assets]\n'x.zip' = 'nothing'\n");
  assert.throws(() => publishMade(w), /left none of the files/);
});