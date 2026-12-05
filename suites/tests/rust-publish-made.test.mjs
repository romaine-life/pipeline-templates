import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {publishMade} from '../rust/build.mjs';

// A build like ordos's: its generated at-app.json and the files it names in the executable's
// folder under Cargo's build-dir, the executable itself already in dist under its triple.
function world(committed) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-made-'));
  const target = 'x86_64-pc-windows-msvc', dir = path.join(root, 'build', target, 'release'), dist = path.join(root, 'dist');
  fs.mkdirSync(path.join(dir, 'data', 'tuner'), {recursive: true});
  fs.mkdirSync(dist);
  const manifest = JSON.stringify({schema: 1, apps: {ordos: {entry: 'ordos.exe', assets: {
    'ordos-windows-amd64.exe': 'ordos.exe', 'roles.json': 'roles.json', 'ordos-wer.dll': 'ordos-wer.dll',
    'ordos-data.zip': 'data', 'conpty.dll': 'conpty.dll'}}}});
  fs.writeFileSync(path.join(dir, 'at-app.json'), manifest);
  fs.writeFileSync(path.join(dir, 'roles.json'), '[]');
  fs.writeFileSync(path.join(dir, 'ordos-wer.dll'), 'wer');
  fs.writeFileSync(path.join(dir, 'data', 'tuner', 'model.onnx'), 'model');
  fs.writeFileSync(path.join(dist, `ordos-${target}.exe`), 'exe');
  const repoManifest = path.join(root, 'at-app.json');
  fs.writeFileSync(repoManifest, committed ?? manifest);
  return {root, target, dist, repoManifest, folders: [path.join(root, 'build'), path.join(root, 'target')]};
}

test('a made build publishes the files its manifest names, the data folder zipped', () => {
  const w = world();
  publishMade(w);
  assert.deepEqual(fs.readdirSync(w.dist).sort(), ['ordos-data.zip', 'ordos-wer.dll', 'ordos-x86_64-pc-windows-msvc.exe', 'roles.json']);
  assert.equal(fs.readFileSync(path.join(w.dist, 'ordos-data.zip')).subarray(0, 2).toString(), 'PK');
});

test('a committed at-app.json that differs from the generated one fails the build', () => {
  const w = world(JSON.stringify({schema: 1, apps: {ordos: {entry: 'ordos.exe', assets: {'ordos.exe': 'ordos.exe'}}}}));
  assert.throws(() => publishMade(w), /isn't the one the build generated/);
});
