// The world gate (ORD-1154; ORD-1143, Q-15 B; kb c-world-ci-placement-and-cache,
// no-one-off-processes): no change to Ammon's rules lands unless the whole world passes it. Ammon's
// own pull request (romaine-life/ammon) builds the released world with `--check-all`, using the
// Ammon under change, on each platform its tests run on.
//
// 1. The pinned Ammon (ammon.mjs setupAmmon) builds the pull request's Ammon, its program alone
//    (`ammon . --name romaine-life/ammon --no-tests`): a development build, out/debug/bin.
// 2. The pull request's Ammon installs the toolchain it pins (`ammon toolchain --pin`), libclang
//    included, in the machine's home.
// 3. The world's root, ix/ix at main (checked out by the workflow into worldCheckout): the pinned
//    Ammon pulls every component release/components lists (`ammon pull`, with the job's read token,
//    since a job's own token gets 401 from the package registry: kb forgejo-job-token-limits) into a
//    warm folder (world.mjs takeWorldFolder).
// 4. The pull request's Ammon builds the world as Ammon's README says a rules change is tried:
//    `ammon . --name ix --components <folder> --outside release/outside.pin --check-all`. A file
//    that doesn't parse, or any finding, fails the job.
//
// It reads the house store and never writes to it: the Ammon under change made these steps, so
// nothing it builds may stand in for a released Ammon's (kb c-world-ci-placement-and-cache ruling
// 3). No run is given --store-token. Its cost shows in the job's C_COST_V1 report, with a line of
// what ran beyond the house checks: a check step's key holds the rules' version and nothing else
// of Ammon, so a rules-only change reruns checks and nothing else. Anything else that ran is said
// as a finding (ORD-1143), not taken as the gate's normal cost.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {buildJobs, currentRepository} from '../lib.mjs';
import {note, span} from '../rust/measure.mjs';
import {ammonToolchainPin, guardLines, installToolchain, runAmmon, setupAmmon} from './ammon.mjs';
import {phase, sanitizerEnv} from './test.mjs';
import {ammonJob, pullComponents, takeWorldFolder, worldArgs, worldOutside} from './world.mjs';
import {ammonRepository, gatesWorld, listFile} from './list.mjs';

// The repository whose pull requests the world gates, Ammon's (list.mjs, which the scope job reads).
export {ammonRepository, gatesWorld};
// The world it builds: its root, checked out at main by the workflow into this folder.
export const worldRootName = 'ix/ix';
export const worldCheckout = '_world';

// The pull request's Ammon, its program alone, built by the pinned Ammon as the component's own
// check builds it (its name owner/repo), without its tests, which check-test runs.
export const ammonBuildArgs = (repository, jobs) => ['.', '--name', repository, '--no-tests', '-j', String(jobs)];
// Where that build leaves the program: out/debug/bin/<flat name>, owner.repo (Ammon's flat()).
export const builtAmmon = (root, repository, platform = process.platform) =>
  path.join(root, 'out', 'debug', 'bin', `${String(repository).replace('/', '.')}${platform === 'win32' ? '.exe' : ''}`);
// The world's build, every component's house checks with it.
export const gateArgs = ({folder, jobs, outside}) => worldArgs({name: worldRootName.split('/').pop(), folder, jobs, outside, checkAll: true});

// Every run here reads the store alone: no --store-token, whatever the job's identity.
export const readOnly = async () => ({args: [], stop() {}});

// Ammon's house-check steps: a file's check (`check`) and the component's check after its files'
// (`checks`, README "The house checks"). Both keys carry the rules' version, so both rerun on a
// rules change (seen on romaine-life/ammon#43's first gate run, which called the 103 `checks` steps
// a finding, ORD-1154).
export const checkKinds = new Set(['check', 'checks']);
// What a run's steps ran beyond the house checks, by kind ({kind: count}); hits aren't counted.
export function beyondChecks(steps) {
  const out = {};
  for (const step of steps || []) if (step.how !== 'hit' && !checkKinds.has(step.step)) out[step.step] = (out[step.step] || 0) + 1;
  return out;
}
// The gate's cost line: the checks that ran, and what else ran, which a rules-only change shouldn't.
export function gateLine(steps) {
  const checks = (steps || []).filter(step => checkKinds.has(step.step) && step.how !== 'hit').length;
  const hits = (steps || []).filter(step => step.how === 'hit').length;
  const beyond = Object.entries(beyondChecks(steps));
  return `the world gate: ${checks} check steps ran, ${hits} steps hit; ${beyond.length ? `ran beyond the checks: ${beyond.map(([kind, n]) => `${kind} ${n}`).join(', ')} (a rules-only Ammon change should rerun checks alone; ORD-1143)` : 'nothing ran beyond the checks'}`;
}

export async function gate({platform = process.platform, root = process.cwd()} = {}) {
  const repository = currentRepository();
  if (!gatesWorld(repository)) throw new Error(`the world gate runs on ${ammonRepository}'s pull requests, not ${repository}'s`);
  const world = path.resolve(root, worldCheckout);
  if (!fs.existsSync(path.join(world, listFile))) throw new Error(`${worldRootName} isn't checked out in ${worldCheckout}: it has no ${listFile}`);
  await ammonJob(`c world gate ${platform}`, async failures => {
    const jobs = buildJobs();
    const {ammon: pinned, home, env: homeVars} = await setupAmmon({phase, cwd: world});
    const env = {...homeVars, ...sanitizerEnv(platform)};
    const ammonRun = async (label, ammon, args, {cwd, pull = false, folder = null} = {}) => {
      console.log(`\n== ${label}: ${pull ? 'ammon pull' : `${ammon} ${args.join(' ')}`}`);
      const at = Date.now();
      const result = pull ? await pullComponents(pinned, {folder, env, cwd}) : await runAmmon(ammon, args, {cwd, env, writer: readOnly});
      const end = Date.now();
      span(pull ? 'fetch' : 'build and test', label, at, end);
      note({kind: 'ammon', label, start: at, end, status: result.status, steps: result.steps, summary: result.summary});
      if (!pull) for (const line of guardLines(result)) console.log(line);
      if (result.summary?.refused) failures.push(`${label} (the cache is cold: Ammon refused ${result.summary.refused} steps, kb run-build)`);
      else if (result.status !== 0) failures.push(`${label} (ammon exited ${result.status})`);
      return result;
    };

    // 1 and 2: the pull request's Ammon, with its toolchain.
    const built = await ammonRun("the pull request's Ammon", pinned, ammonBuildArgs(repository, jobs), {cwd: root});
    if (built.status !== 0) return;
    const ammon = builtAmmon(root, repository, platform);
    if (!fs.existsSync(ammon)) { failures.push(`the pull request's Ammon (its build left no ${path.relative(root, ammon)})`); return; }
    const toolchain = await phase('fetch', 'toolchain', () => installToolchain(home, ammonToolchainPin(ammon)));
    console.log(`the pull request's Ammon: ${ammon}; its toolchain ${toolchain.fetched ? 'fetched into' : 'kept in'} ${toolchain.dir}`);

    // 3 and 4: the world, pulled, and built with every component's checks by the Ammon under change.
    const slot = takeWorldFolder(worldRootName, 'gate'), {folder} = slot;
    process.once('exit', () => slot.give(true));
    const pulled = await ammonRun('pull the components', pinned, [], {cwd: world, pull: true, folder});
    if (pulled.status !== 0) return slot.give(false);
    const result = await ammonRun('the world, with every component checked', ammon, gateArgs({folder, jobs, outside: worldOutside(world)}), {cwd: world});
    console.log(gateLine(result.steps));
    note({kind: 'check', name: 'world gate', status: result.status === 0 ? 'passed' : 'failed', note: gateLine(result.steps).replace(/^the world gate: /, '')});
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await gate();
