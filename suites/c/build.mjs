// A C release's build (the c release toolchain, release-c; release/build.mjs runs it after the
// pinned files are in dist; a world's pinned files are the outside list's `ship` lines, which
// Ammon puts beside the program and shipped.mjs checks): the program built by Ammon in release, with its PDB on Windows,
// stamped with the release's VERSION, BUILD_TIME and SOURCE_SHA through one generated unit
// (`--stamp`), so a new stamp recompiles that unit and relinks, and nothing else.
//
// A world's root (it holds release/components, c/world.mjs) builds with its components, pulled
// by their digests into a warm folder, and leaves the role record (record.json) beside the
// program. In a world batch (C_WORLD_BATCH, from c/world.mjs release), a build whose program link
// inputs are the root's last release's leaves world-unchanged.json alone in dist: nothing
// compiled changed, so no release follows (ORD-127's rule, ORD-136).
//
// Signing is the release's (release/sign-linux.mjs), on the files it publishes. Only the Ammon
// ix/ix's release/ammon.pin names builds a release: a build its report says another Ammon made
// (a development build, built from source) is refused.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {currentRepository} from '../lib.mjs';
import {parseCompanions} from '../companions.mjs';
import {releaseUses, server, usesFile} from './uses.mjs';
import {note, span} from '../rust/measure.mjs';
import {checkBuiltBy, guardLines, runAmmon, setupAmmon} from './ammon.mjs';
import {phase} from './test.mjs';
import {checkShipped, shippedFiles} from './shipped.mjs';
import {lastRecord, listFile, pullComponents, recordName, roleRecord, unchanged, unchangedFile, takeWorldFolder, worldArgs, worldOutside} from './world.mjs';

const repository = currentRepository(), name = repository.split('/').pop();
const version = process.env.VERSION, sha = process.env.GITHUB_SHA;
if (!/^[\w.+-]+$/.test(version || '')) throw new Error('a C release build stamps VERSION, the tag it releases as');
const {ammon, release} = await setupAmmon({phase});
const env = {};
// Each Ammon run into the job's measure (CI_MEASURE, c/world.mjs release's), for its cost report.
const measured = async (label, kind, run) => {
  const at = Date.now(), result = await run(), end = Date.now();
  span(kind, label, at, end);
  note({kind: 'ammon', label, start: at, end, status: result.status, steps: result.steps, summary: result.summary});
  return result;
};
const world = fs.existsSync(listFile);
// The world's folder is this job's alone while it builds (world.mjs takeWorldFolder), given back when
// the job ends, or removed if its pull failed.
const slot = world ? takeWorldFolder(repository, 'release') : null, folder = slot?.folder ?? null;
if (slot) process.once('exit', () => slot.give(true));
if (world) {
  const pulled = await measured('pull the components', 'fetch', () => pullComponents(ammon, {folder, env}));
  if (pulled.status !== 0) {
    slot.give(false);
    throw new Error(`Ammon's pull of ${listFile} exited ${pulled.status}`);
  }
}
const stamps = [`VERSION=${version}`, `BUILD_TIME=${process.env.BUILD_TIME}`, `SOURCE_SHA=${sha}`].flatMap(stamp => ['--stamp', stamp]);
// A component that isn't a world's root (ix/source, ORD-1171) builds against its uses, the world's
// list and outside pins and its change's companions, placed as its pull request's check places
// them (uses.mjs releaseUses).
const withUses = !world && fs.existsSync(usesFile) ? await (async () => {
  const token = process.env.PRIVATE_GIT_TOKEN;
  const pull = async (list, into) => {
    const pulled = await runAmmon(ammon, ['pull', list, '--into', into, '--registry', server()], {env: {...env, AMMON_REGISTRY_TOKEN: token || ''}});
    if (pulled.status !== 0) throw new Error(`ammon pull of the listed uses exited ${pulled.status}`);
  };
  const usesFolder = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'c-uses-'));
  process.once('exit', () => fs.rmSync(usesFolder, {recursive: true, force: true}));
  return measured('place the uses', 'fetch', async () => releaseUses({repo: repository, text: fs.readFileSync(usesFile, 'utf8'), companions: parseCompanions(), token, folder: usesFolder, pull}));
})() : [];
const args = [...(world ? worldArgs({name, folder, outside: worldOutside()}) : ['.', '--name', name, ...withUses]), '--profile', 'release', '--no-tests', ...stamps];
console.log(`ammon ${args.join(' ')}`);
const built = await measured('release build', 'compile', () => runAmmon(ammon, args, {env}));
for (const line of guardLines(built)) console.log(line);
if (built.summary?.refused) throw new Error(`Ammon refused the release build: the cache is cold (${built.summary.refused} steps with no cause it could see, kb run-build)`);
if (built.status !== 0) throw new Error(`Ammon's release build exited ${built.status}`);
// Only the pinned Ammon builds a release (ORD-926): its report names the Ammon that ran, a
// release's name or `development` for one built from source.
checkBuiltBy(built.summary, release.name);

// The program and its PDB, from Ammon's out/release/bin (its .log files aside).
const bin = path.join('out', 'release', 'bin');
const files = fs.existsSync(bin) ? fs.readdirSync(bin).filter(file => !file.endsWith('.log')) : [];
if (!files.length) throw new Error(`Ammon's release build left nothing in ${bin}`);
for (const file of files) fs.copyFileSync(path.join(bin, file), path.join('dist', file));
console.log(`dist: ${files.join(', ')}`);

// The files the world's list ships beside the program (shipped.mjs: the ConPTY pair, ONNX Runtime,
// the beat model), each in dist with its pin's bytes, or the release fails.
const outside = world ? worldOutside() : null;
if (outside) {
  const shipped = await checkShipped('dist', shippedFiles(fs.readFileSync(outside, 'utf8')));
  console.log(shipped.length ? `shipped beside the program, each its pin's: ${shipped.join(', ')}` : 'the outside list ships nothing beside the program');
}

if (world) {
  const record = roleRecord({root: repository, commit: sha, tag: version, components: built.components, programInputsKey: built.summary?.programInputsKey});
  fs.writeFileSync(path.join('dist', recordName), `${JSON.stringify(record, null, 2)}\n`);
  if (process.env.C_WORLD_BATCH) {
    const last = await lastRecord(repository);
    if (unchanged(record, last)) {
      console.log(`The program's link inputs are ${last.release}'s (${record.inputs.slice(0, 16)}...): nothing compiled changed, so no release`);
      fs.rmSync('dist', {recursive: true, force: true});
      fs.mkdirSync('dist');
      fs.writeFileSync(path.join('dist', unchangedFile), `${JSON.stringify({inputs: record.inputs, as: last.release})}\n`);
    } else console.log(last ? `The program's link inputs moved from ${last.release}'s: this batch releases` : 'The root has no released record yet: this batch releases');
  }
}
