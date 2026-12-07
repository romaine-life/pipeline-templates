import {run} from '../lib.mjs';
import {runCargoRecorded} from './units.mjs';
import {cargoCompanions} from './companions.mjs';
import {patchIntoConfig} from './group.mjs';
import {cargoCache, testCopy} from './cache.mjs';
import fs from 'node:fs';
import {goBuildEnvironment, makeTools, rustEnvironment} from './environment.mjs';
import {gbaFolders} from './gba.mjs';
import {rustBuildsGo, rustMakes} from '../layout.mjs';
import {config} from '../config.mjs';
import {testToolEnvironment} from './tools.mjs';
import {testDownloadEnvironment} from './downloads.mjs';
import {proveInputs} from './inputs-proof.mjs';
// What this run compiles is written from here on: Cargo's records of it prove the suite's inputs.
const start = Date.now();
// A build that runs Go (ordos) reaches our Go modules first; the Cargo sign-in is added after it.
const manifest = fs.existsSync('Cargo.toml') ? fs.readFileSync('Cargo.toml', 'utf8') : null;
if (rustBuildsGo(manifest)) Object.assign(process.env, goBuildEnvironment(fs.readFileSync('go.mod', 'utf8')));
// A build that makes files with zig and cargo-zigbuild (ordos, layout.mjs rustMakes) has them on PATH.
if (rustMakes(manifest)) await makeTools();
rustEnvironment();
// The copy is the pull request's test job's in every run, a check on a PC included, so a local
// check builds in CI's warm copy where the PC is a runner (PIPT-126).
cargoCache(`test-${process.platform}`, undefined, testCopy());
const args = ['--locked', '--workspace'];
const gba = gbaFolders();
// A pull request's upstream companions (companions.mjs) are patched in where its Cargo.lock names
// them; cargo fetch with the patch rewrites only those entries of the lock, so --locked holds after.
const patches = await cargoCompanions([...(gba.includes('.') ? [] : ['.']), ...gba]);
const patch = folder => patches.has(folder) ? ['--config', patches.get(folder)] : [];
// The patch also goes in the folder's own .cargo/config.toml (rust/group.mjs patchIntoConfig), so a
// cargo the build or a test starts (ordos's build script, a compare test's second workspace) builds
// with the same companions.
for (const [folder, file] of patches) {
  patchIntoConfig(folder, fs.readFileSync(file, 'utf8'));
  run('cargo', ['fetch', '--config', file], {cwd: folder});
}
if (!gba.includes('.')) {
  await runCargoRecorded(['clippy', ...args, ...patch('.'), '--all-targets', '--', '-D', 'warnings']);
  // The tools its test-tool- topics select, set up for the tests on Linux (tools.mjs), and on
  // Windows what its release downloads for its Windows build, on PATH (downloads.mjs).
  const tools = {...testToolEnvironment(config().rust?.testTools), ...await testDownloadEnvironment(config())};
  await runCargoRecorded(['test', ...args, ...patch('.')], {env: tools});
}
// A GBA crate (gba.mjs) is linted in its own folder, for the GBA, as its release builds it; its
// programs run only on the console, so there are no host tests to run.
for (const folder of gba) await runCargoRecorded(['clippy', ...args, ...patch(folder), '--release', '--', '-D', 'warnings'], {cwd: folder});
// Cargo's records of what this run compiled name no file the scope wouldn't count (inputs-proof.mjs).
await proveInputs({start, cfg: config()});
