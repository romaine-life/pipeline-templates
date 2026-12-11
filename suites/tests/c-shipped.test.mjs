import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {hash, run} from '../lib.mjs';
import {tar} from '../tools.mjs';
import {checkShipped, shippedFiles} from '../c/shipped.mjs';

const sha = n => String(n).repeat(64).slice(0, 64);
const list = `# The world's outside code.
pcre2 url https://artifacts.home.romaine.life/general/pcre2-10.45.tar.gz
pcre2 sha256 ${sha(1)}
pcre2 root pcre2-10.45
pcre2 source src/pcre2_compile.c

# The ConPTY pair, shipped beside ix.exe.
conpty url https://artifacts.home.romaine.life/nuget/microsoft.windows.console.conpty.1.25.261109001.nupkg
conpty sha256 ${sha(2)}
conpty windows ship runtimes/win-x64/native/conpty.dll
conpty windows ship build/native/runtimes/x64/OpenConsole.exe
onnxruntime url https://artifacts.home.romaine.life/general/onnxruntime-win-x64-1.31.0.zip
onnxruntime sha256 ${sha(3)}
onnxruntime root onnxruntime-win-x64-1.31.0
onnxruntime include include
onnxruntime windows ship lib/onnxruntime.dll
beat-model url https://artifacts.home.romaine.life/general/snapshots/ix/music-core/final0-72d86b943f86f927/beat_this_final0.onnx
beat-model sha256 ${sha(4)}
beat-model ship beat_this_final0.onnx
`;

test("the outside list's ship lines for an OS: an archive's member under root, or the pinned file itself", () => {
  assert.deepEqual(shippedFiles(list, 'win32'), [
    {library: 'conpty', url: 'https://artifacts.home.romaine.life/nuget/microsoft.windows.console.conpty.1.25.261109001.nupkg', sha256: sha(2), member: 'runtimes/win-x64/native/conpty.dll', name: 'conpty.dll'},
    {library: 'conpty', url: 'https://artifacts.home.romaine.life/nuget/microsoft.windows.console.conpty.1.25.261109001.nupkg', sha256: sha(2), member: 'build/native/runtimes/x64/OpenConsole.exe', name: 'OpenConsole.exe'},
    {library: 'onnxruntime', url: 'https://artifacts.home.romaine.life/general/onnxruntime-win-x64-1.31.0.zip', sha256: sha(3), member: 'onnxruntime-win-x64-1.31.0/lib/onnxruntime.dll', name: 'onnxruntime.dll'},
    {library: 'beat-model', url: 'https://artifacts.home.romaine.life/general/snapshots/ix/music-core/final0-72d86b943f86f927/beat_this_final0.onnx', sha256: sha(4), member: null, name: 'beat_this_final0.onnx'},
  ]);
  assert.deepEqual(shippedFiles(list, 'linux').map(ship => ship.name), ['beat_this_final0.onnx'], "Linux takes the lines for every OS, not Windows' own");
  assert.deepEqual(shippedFiles('pcre2 url https://a/b.tar.gz\n', 'win32'), [], 'a list shipping nothing');
  assert.throws(() => shippedFiles('model ship m.onnx\n', 'win32'), /ships m.onnx from model, which has no url and sha256/);
  assert.throws(() => shippedFiles('model ship\n', 'win32'), /line 1 isn't <library> \[os\] <field> <value>/);
});

test('a release fails unless each shipped file is in dist with its pin\'s bytes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'c-shipped-'));
  try {
    // A tarball holding the DLL under its root, and a model that is no archive.
    fs.mkdirSync(path.join(dir, 'pkg', 'tool-1.0', 'lib'), {recursive: true});
    fs.writeFileSync(path.join(dir, 'pkg', 'tool-1.0', 'lib', 'tool.dll'), 'the pinned DLL\n');
    run(tar, ['-czf', path.join(dir, 'tool-1.0.tar.gz'), '-C', path.join(dir, 'pkg'), 'tool-1.0']);
    fs.writeFileSync(path.join(dir, 'model.onnx'), 'the pinned model\n');
    const files = {'tool': path.join(dir, 'tool-1.0.tar.gz'), 'model': path.join(dir, 'model.onnx')};
    const text = `tool url https://artifacts.home.romaine.life/general/tool-1.0.tar.gz
tool sha256 ${hash(fs.readFileSync(files.tool))}
tool root tool-1.0
tool ship lib/tool.dll
model url https://artifacts.home.romaine.life/general/model.onnx
model sha256 ${hash(fs.readFileSync(files.model))}
model ship model.onnx
`;
    const ships = shippedFiles(text, 'linux'), download = async ship => files[ship.library];
    const dist = path.join(dir, 'dist');
    fs.mkdirSync(dist);
    fs.writeFileSync(path.join(dist, 'ix.exe'), 'the program\n');

    await assert.rejects(checkShipped(dist, ships, {download}), /the release has no tool.dll \(tool\), model.onnx \(model\), which the outside list ships/);
    fs.writeFileSync(path.join(dist, 'tool.dll'), 'the pinned DLL\n');
    await assert.rejects(checkShipped(dist, ships, {download}), /the release has no model.onnx \(model\)/);
    fs.writeFileSync(path.join(dist, 'model.onnx'), 'the pinned model\n');
    assert.deepEqual(await checkShipped(dist, ships, {download}), ['tool.dll', 'model.onnx']);

    fs.writeFileSync(path.join(dist, 'tool.dll'), 'another DLL\n');
    await assert.rejects(checkShipped(dist, ships, {download}), new RegExp(`the release's tool.dll is ${hash('another DLL\n')}, but tool's pin gives ${hash('the pinned DLL\n')} \\(tool-1.0/lib/tool.dll\\)`));
    fs.writeFileSync(path.join(dist, 'tool.dll'), 'the pinned DLL\n');
    fs.writeFileSync(path.join(dist, 'model.onnx'), 'another model\n');
    await assert.rejects(checkShipped(dist, ships, {download}), /the release's model.onnx is [0-9a-f]{64}, but model's pin gives [0-9a-f]{64}$/);
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});
