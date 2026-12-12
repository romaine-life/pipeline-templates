// A C world's batch (ORD-136, the C half of ORD-129 before birth; kb c-world-build,
// c-world-component-artifacts, world-release-built-once-by-prebuild): the C equivalent of
// default/group.yml's world part and release/world-release.mjs. anvil (ORD-135) makes the root's
// batch commit, with release/components moved, pushes it to anvil/world and dispatches c/world.yml
// there with two inputs: `batch` (its number) and `list` (the batch as JSON, parseBatch). Its
// conclusion lands the batch as one event, or evicts it.
//
// world.mjs plan      (plan job) checks the batch against the commit, and attests the release it
//                     builds in one CI_WORLD_RELEASE_V1 line, as world-release.mjs plan does, so
//                     the root's release finds it the same way (prior-build.mjs findWorldRelease).
// world.mjs test      (test jobs, Linux and Windows) Ammon pulls each component's digest into a
//                     warm folder (writing only files whose content changed), builds them, and
//                     runs the tests of every component whose compiled inputs changed under ASan
//                     and UBSan (LeakSanitizer too on Linux), then TSan on Linux. The allocator's
//                     live-allocation check fails a test on both platforms. What it doesn't
//                     rerun is a hit in Ammon's step cache: a test's key covers its program,
//                     which covers its component's unit and every unit it includes, so exactly
//                     the components that changed, and their users, are tested. The tests run
//                     with every tool the members' test-tool- topics select (memberTools).
// world.mjs release   (release job, Windows) the root's release, prebuilt once: release/build.mjs
//                     with the c toolchain (c/build.mjs), stamped with the batch's tag, with the
//                     PDB, the pinned files (release/dependencies.json) and the role record. The
//                     release's own signing (release/sign-linux.mjs, at-terminal) signs it when
//                     the release publishes it, as it signs every release and the Rust world's
//                     prebuild. When the program's link inputs are the last release's (nothing
//                     compiled changed), its files are world-unchanged.json alone, uploaded as
//                     `world-unchanged`: anvil lands the batch untagged and no release follows.
//
// Every job says where its time went, step by step (ORD-125's bar), in a C_COST_V1 line.
import fs from 'node:fs';
import path from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {buildJobs, currentRepository, hash, kept, output, request, suiteCommit, suites} from '../lib.mjs';
import {measureFile, note, readRecords, span, startMeasure} from '../rust/measure.mjs';
import {firstFillReasons, guardLines, runAmmon, setupAmmon, takesCheckAll, takesTestKey} from './ammon.mjs';
import {ammonHomeName, costLines, costReport, phase, sanitizerEnv, testKey} from './test.mjs';
import {config} from '../config.mjs';
import {platformTools, testToolEnvironment} from '../rust/tools.mjs';
import {digestPattern, listFile, outsideFile, parseComponents, repoPattern, versionPattern} from './list.mjs';

// The role record the release carries, and what a batch that compiled nothing keeps instead.
export const recordName = 'record.json';
export const unchangedFile = 'world-unchanged.json';
export const unchangedArtifact = 'world-unchanged';
// The release part a C root builds (release/plan.mjs).
export const releasePart = 'c';
const forgejo = 'https://forgejo.romaine.life';
// The list and its parse live in list.mjs, which a component's pull request reads too (uses.mjs).
export {listFile, parseComponents};

// The `list` input: {"version":1,"root","commit","parent","tag","moved":[{"repo","from":
// {"version","digest"} or null for a new component,"to":{"version","digest"}}]}, which must name
// this repository and this run's commit. moved is the list's diff from parent's.
export function parseBatch(text, {repository = currentRepository(), sha = process.env.GITHUB_SHA} = {}) {
  let batch;
  try { batch = JSON.parse(text); } catch (error) { throw new Error(`the list input isn't JSON: ${error.message}`); }
  const fail = why => { throw new Error(`the list input ${why}`); };
  if (batch?.version !== 1) fail(`is version ${batch?.version}, not 1`);
  for (const key of Object.keys(batch)) if (!['version', 'root', 'commit', 'parent', 'tag', 'moved'].includes(key)) fail(`has an unknown field ${key}`);
  if (!repoPattern.test(batch.root || '') || batch.root.toLowerCase() !== String(repository).toLowerCase()) fail(`names the root ${batch.root}, not ${repository}`);
  if (!/^[0-9a-f]{40}$/.test(batch.commit || '') || batch.commit !== sha) fail(`names the commit ${batch.commit}, not this run's ${sha}`);
  if (!/^[0-9a-f]{40}$/.test(batch.parent || '')) fail(`names no parent commit: ${batch.parent}`);
  if (!versionPattern.test(batch.tag || '')) fail(`names no tag: ${batch.tag}`);
  if (!Array.isArray(batch.moved)) fail('has no moved list');
  const at = side => side === null || (versionPattern.test(side?.version || '') && digestPattern.test(side?.digest || ''));
  for (const move of batch.moved) if (!repoPattern.test(move?.repo || '') || !at(move.from) || move.to === null || !at(move.to)) fail(`has a move it can't read: ${JSON.stringify(move)}`);
  return batch;
}

// Every move lands on the list the commit holds: the input and the commit agree.
export function checkMoved(batch, components) {
  const listed = new Map(components.map(component => [component.repo.toLowerCase(), component]));
  const wrong = batch.moved.filter(move => {
    const component = listed.get(move.repo.toLowerCase());
    return !component || component.version !== move.to.version || component.digest !== move.to.digest;
  });
  if (wrong.length) throw new Error(`${listFile} at ${batch.commit.slice(0, 12)} doesn't list these moves as the list input says: ${wrong.map(move => `${move.repo} ${move.to.version}`).join(', ')}`);
}

// Where a job keeps the components it pulled, warm between batches: folders a root and job, each
// held by one job at a time. A runner runs several jobs at once, and a world batch's release job
// and an ix/ix pull request's check-build both build the release, each from its own list; sharing
// one folder, one pulled fzt-automate v0.1.270 over the other's v0.1.271 mid-build, and batch 6
// compiled against the wrong header (ix/ix runs 524 and 528, ORD-1072).
//
// The folders are <slots>/slot-<n>. A job takes a free one by renaming it to
// slot-<n>.taken-<pid>-<ms> (one rename, so two jobs never take the same one), or makes a new one
// when none is free, and gives it back by renaming it home when it's done. A folder whose pull
// failed is never given back, since Ammon writes a component's files before its marker: it's
// removed. One taken more than a day ago belongs to a job that died, and is removed too. Ammon's
// keys name a component by its logical name, never its folder, so any slot hits the same cache.
export const worldSlots = (root, job) => kept(`c/world/${root.toLowerCase().replace('/', '.')}/${job}-slots`);
const slotName = /^slot-(\d+)$/, takenName = /^slot-(\d+)\.taken-\d+-(\d+)$/;
export function takeWorldFolder(root, job, {slots = worldSlots(root, job), now = Date.now(), pid = process.pid, log = console.log} = {}) {
  const names = fs.readdirSync(slots);
  for (const name of names) {
    const taken = takenName.exec(name);
    if (taken && now - Number(taken[2]) > 24 * 3600 * 1000) {
      log(`world folder: removing ${name}, taken by a job that never gave it back`);
      fs.rmSync(path.join(slots, name), {recursive: true, force: true});
    }
  }
  const numbers = names.map(name => (slotName.exec(name) || takenName.exec(name))?.[1]).filter(Boolean).map(Number);
  const free = names.filter(name => slotName.test(name)).sort((a, b) => Number(slotName.exec(a)[1]) - Number(slotName.exec(b)[1]));
  const as = n => path.join(slots, `slot-${n}.taken-${pid}-${now}`);
  let folder = null, slot = null;
  for (const name of free) {
    const n = Number(slotName.exec(name)[1]);
    try { fs.renameSync(path.join(slots, name), as(n)); folder = as(n); slot = n; break; } catch { /* another job took it first */ }
  }
  if (!folder) {
    for (slot = numbers.length ? Math.max(...numbers) + 1 : 1; ; slot++) {
      try { fs.mkdirSync(as(slot)); folder = as(slot); break; } catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
  }
  log(`world folder: slot-${slot}${free.length ? '' : ' (new: no slot was free)'}`);
  let done = false;
  // Gives the folder back (ok) or removes it (a failed pull), once.
  const give = (ok = true) => {
    if (done) return;
    done = true;
    try {
      if (ok) fs.renameSync(folder, path.join(slots, `slot-${slot}`));
      else fs.rmSync(folder, {recursive: true, force: true});
    } catch (error) { log(`world folder: slot-${slot} wasn't ${ok ? 'given back' : 'removed'}: ${error.message}`); }
  };
  return {folder, slot, give};
}

// The registry's token for Ammon's pull: the job's read token.
const registryToken = (env = process.env) => env.PRIVATE_GIT_TOKEN || env.DEPENDENCY_TOKEN || '';

// Ammon's pull of every listed component into folder, then the arguments that build the root
// with them. Returns the pull's run.
export async function pullComponents(ammon, {folder, env, cwd = process.cwd(), server = process.env.GITHUB_SERVER_URL || forgejo}) {
  return runAmmon(ammon, ['pull', listFile, '--into', folder, '--registry', server], {cwd, env: {...env, AMMON_REGISTRY_TOKEN: registryToken()}});
}
// A root carrying the world's outside list (release/outside.pin) builds every component's
// libraries from it alone (`--outside`, ORD-154): worldOutside is its full path, or null.
// checkAll: every component's house checks, not only the root's (an Ammon that takes --check-all,
// ammon.mjs takesCheckAll), so no change reaches the world without passing them (ORD-1148).
export const worldArgs = ({name, folder, jobs, outside = null, checkAll = false}) => ['.', '--name', name, '--components', folder, ...(outside ? ['--outside', outside] : []), ...(checkAll ? ['--check-all'] : []), '-j', String(jobs)];
export const worldOutside = (cwd = process.cwd()) => fs.existsSync(path.join(cwd, outsideFile)) ? path.resolve(cwd, outsideFile) : null;

// The role record (kb move-decides-role-needs-moving): each component's key from Ammon's step
// hashes (its own units and those of every component it includes), and the program's link inputs
// without the stamp, which says whether anything compiled changed.
export function roleRecord({root, commit, tag, components, programInputsKey}) {
  if (!programInputsKey) throw new Error("Ammon's report gives no program_inputs_key, so the record can't say what the program was built from");
  return {version: 1, root, commit, tag, inputs: programInputsKey,
    components: Object.fromEntries([...components].sort((a, b) => a.name.localeCompare(b.name)).map(({name, key, uses}) => [name, {key, uses: [...uses].sort()}]))};
}

// The root's last release's record, or null when it has none (the first release, or one before
// records). get is request with the job's read token.
export async function lastRecord(root, {server = process.env.GITHUB_SERVER_URL || forgejo, get = (address, options = {}) => request(address, {...options, token: registryToken()})} = {}) {
  const latest = await get(`${server}/api/v1/repos/${root}/releases/latest`, {allow404: true});
  const asset = latest?.assets?.find(entry => entry.name === recordName);
  if (!asset) return null;
  const record = JSON.parse(await get(asset.browser_download_url, {text: true}));
  return {...record, release: latest.tag_name};
}
// Whether the program's link inputs are the last release's: nothing compiled changed.
export const unchanged = (record, last) => Boolean(last?.inputs) && record.inputs === last.inputs;

// The components each moved component's change reaches: the moved ones and every one that uses
// one of them, through `uses` (Ammon's component lines). Tests that ran outside these are a cost
// the batch shouldn't have paid (ORD-125: a gap is reported as a defect).
export function reached(moved, components) {
  const name = repo => repo.split('/').pop().toLowerCase();
  const out = new Set(moved.map(move => name(move.repo)));
  for (let grew = true; grew;) {
    grew = false;
    for (const component of components) {
      const own = name(component.name);
      if (!out.has(own) && component.uses.some(use => out.has(name(use)))) { out.add(own); grew = true; }
    }
  }
  return out;
}
// The components whose tests ran (not cached) in a run's steps, by a test label's first part
// (`<component>/test/<name> [sanitizer]`).
export const testedComponents = steps => [...new Set(steps.filter(step => step.step === 'test' && step.how !== 'hit').map(step => step.label.split('/')[0].toLowerCase()))].sort();

// The cost against what changed: what moved, what it reaches, what was tested, and what was
// tested beyond it.
export function changeCost(batch, run) {
  const reach = reached(batch.moved, run.components || []), tested = testedComponents(run.steps || []);
  return {moved: batch.moved.map(move => move.repo), reached: [...reach].sort(), tested, beyond: tested.filter(name => !reach.has(name))};
}

// The root's pull requests a batch commit names, as anvil writes it ("- <title> (anvil change N,
// #PR)", anvil's src/world.c).
export const batchPullRequests = message => [...String(message || '').matchAll(/\(anvil change \d+, #(\d+)\)/g)].map(match => Number(match[1]));

// The batch's First-fill reasons (kb run-build): the dispatch's first_fill input and the bodies of
// the pull requests in it. They are only logged; the cold guard alone decides.
export async function batchFirstFill({repository = currentRepository(), server = process.env.GITHUB_SERVER_URL || forgejo, input = process.env.FIRST_FILL,
  message = spawnSync('git', ['log', '-1', '--format=%B'], {encoding: 'utf8'}).stdout, get = (address, options = {}) => request(address, {...options, token: registryToken()}), log = console.log} = {}) {
  const reasons = firstFillReasons(input);
  for (const number of batchPullRequests(message)) {
    try { reasons.push(...firstFillReasons((await get(`${server}/api/v1/repos/${repository}/pulls/${number}`))?.body).map(reason => `#${number}: ${reason}`)); } catch (error) { log(`#${number}'s First-fill lines weren't read: ${error.message}`); }
  }
  return reasons;
}

export async function ammonJob(job, body) {
  const {start, stop} = startMeasure(job);
  const failures = [];
  try { await body(failures); } catch (error) { failures.push(error.message); console.error(error.stack || error.message); } finally {
    stop?.();
    try {
      const file = measureFile();
      if (file) {
        const records = readRecords(file), report = costReport(records, {job, start, end: Date.now()});
        const cost = records.filter(r => r.kind === 'change-cost');
        if (cost.length) report.change = cost.map(({label, moved, reached: reach, tested, beyond}) => ({label, moved, reached: reach, tested, beyond}));
        console.log('');
        for (const line of costLines(report)) console.log(line);
        for (const c of report.change || []) console.log(`  ${c.label}: moved ${c.moved.join(', ') || 'nothing'}; reaches ${c.reached.join(', ') || 'nothing'}; tested ${c.tested.join(', ') || 'nothing'}${c.beyond.length ? `; DEFECT, tested beyond what changed: ${c.beyond.join(', ')}` : ''}`);
        const json = JSON.stringify(report);
        console.log(`C_COST_V1 ${json}`);
        if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `cost=${json}\n`);
      }
    } catch (error) { console.log(`The cost report failed: ${error.message}`); }
  }
  if (failures.length) {
    console.error(`\nFailed: ${failures.join('; ')}`);
    process.exitCode = 1;
  }
}

// ---- the plan ----

// The plan job: the batch checked against this commit and its list, and, when the root releases
// with the c toolchain, the release this run builds attested as world-release.mjs attests it.
export async function plan({repository = currentRepository(), sha = process.env.GITHUB_SHA, text = process.env.LIST, number = process.env.BATCH, log = console.log, readList = () => fs.readFileSync(listFile, 'utf8')} = {}) {
  if (!/^[1-9]\d*$/.test(number || '')) throw new Error(`the batch input is ${number}, not a batch number`);
  const batch = parseBatch(text, {repository, sha});
  checkMoved(batch, parseComponents(readList()));
  log(`World batch ${number} of ${repository} at ${sha.slice(0, 12)}, tag ${batch.tag}: ${batch.moved.map(move => `${move.repo} ${move.from?.version ?? '(new)'} -> ${move.to.version}`).join(', ') || 'no component moved'}`);
  const {config} = await import('../config.mjs');
  const {releasePlan} = await import('../release/plan.mjs');
  const {buildInputs, inputDigests, worldReleaseMarker} = await import('../release/prior-build.mjs');
  const {canonical} = await import('../fingerprints.mjs');
  const cfg = config(), release = releasePlan(cfg), parts = release.matrix.include;
  if (parts.length !== 1 || parts[0].toolchain !== 'c') {
    log(`${repository} doesn't release with the c toolchain alone (release-c), so this batch builds no release`);
    return {batch, release: ''};
  }
  const inputs = buildInputs({cfg, version: batch.tag, plan: release});
  log(worldReleaseMarker + JSON.stringify({batch: Number(number), root: repository, repo: repository, commit: sha, tag: batch.tag, fingerprint: hash(canonical(inputs)), parts: parts.map(part => part.id), inputs: inputDigests(inputs)}));
  return {batch, release: 'true'};
}

// ---- the tests ----

// The test tools a batch sets up on platform: every tool a listed member's test-tool- topics
// select (conventions.mjs testToolDefs), as each member's own pull request sets up its own
// (c/test.mjs). A batch runs the tests of whatever changed, so it needs each member's tools: entry's
// move tests read IX_TEST_CONPTY, shell's comparison cases BASH_PATH (ORD-1066). members is
// [{repo, topics}].
export function memberTools(members, platform = process.platform) {
  return [...new Set(toolsByMember(members, platform).flatMap(member => member.tools))].sort();
}
// Each member's own tools on platform, for those with any: [{repo, tools}].
export function toolsByMember(members, platform = process.platform) {
  return members.map(({repo, topics}) => ({repo, tools: platformTools([...(config(repo, topics, {files: [], read: () => null}).c?.testTools || [])].sort(), platform)}))
    .filter(member => member.tools.length);
}
// The --test-key arguments for a batch: each member's tools in its own test runs' keys alone.
export const memberTestKeys = (members, platform = process.platform) => toolsByMember(members, platform).flatMap(({repo, tools}) => testKey(repo, tools));

// Each listed component's topics, read from Forgejo with the job's read token, a few at a time.
export async function memberTopics(components, {server = process.env.GITHUB_SERVER_URL || forgejo, get = (address, options = {}) => request(address, {...options, token: registryToken()})} = {}) {
  const out = new Array(components.length);
  let next = 0;
  await Promise.all(Array.from({length: Math.min(8, components.length)}, async () => {
    while (next < components.length) {
      const i = next++, {repo} = components[i];
      const result = await get(`${server}/api/v1/repos/${repo}/topics`);
      if (!Array.isArray(result?.topics)) throw new Error(`${repo}: Forgejo returned no topic list`);
      out[i] = {repo, topics: result.topics};
    }
  }));
  return out;
}

export async function test({platform = process.platform} = {}) {
  const repository = currentRepository(), name = repository.split('/').pop(), linux = platform === 'linux';
  await ammonJob(`c world ${platform}`, async failures => {
    const batch = parseBatch(process.env.LIST);
    // Each member's tools are in its own test runs' keys (c/test.mjs testKey), so the home is the
    // one every job warms; an Ammon older than --test-key gets one named by the tools, as before.
    const members = await memberTopics(parseComponents(fs.readFileSync(listFile, 'utf8')));
    const tools = memberTools(members, platform);
    const {ammon, release, env: homeVars} = await setupAmmon({phase,
      home: pin => process.env.AMMON_HOME || kept(ammonHomeName(process.env, takesTestKey(pin) ? [] : tools))});
    const keyed = takesTestKey(release) ? memberTestKeys(members, platform) : [];
    const env = {...homeVars, ...sanitizerEnv(platform), ...testToolEnvironment(tools, platform)};
    const slot = takeWorldFolder(repository, 'test'), {folder} = slot;
    process.once('exit', () => slot.give(true));
    const firstFill = await batchFirstFill();
    const ammonRun = async (label, args, {pull = false} = {}) => {
      console.log(`\n== ${label}: ammon ${args.join(' ')}`);
      const at = Date.now();
      const result = pull ? await pullComponents(ammon, {folder, env}) : await runAmmon(ammon, args, {env, release});
      const end = Date.now();
      span(pull ? 'fetch' : 'build and test', label, at, end);
      note({kind: 'ammon', label, start: at, end, status: result.status, steps: result.steps, summary: result.summary});
      if (!pull) for (const line of guardLines(result, firstFill)) console.log(line);
      if (result.summary?.refused) failures.push(`${label} (the cache is cold: Ammon refused ${result.summary.refused} steps, kb run-build)`);
      else if (result.status !== 0) failures.push(`${label} (ammon exited ${result.status})`);
      else if (!pull) note({kind: 'change-cost', label, ...changeCost(batch, result)});
      return result;
    };
    const pulled = await ammonRun('pull the components', ['pull', listFile, '--into', folder], {pull: true});
    if (pulled.status !== 0) return slot.give(false);
    const args = [...worldArgs({name, folder, jobs: buildJobs(), outside: worldOutside(), checkAll: takesCheckAll(release)}), '--test-all', ...keyed];
    await ammonRun(linux ? 'build, and tests under ASan, LSan and UBSan' : 'build, and tests under ASan and UBSan', args);
    if (linux) await ammonRun('tests under TSan', [...args, '--sanitize', 'thread']);
  });
}

// ---- the release ----

// The root's release, built here once (release/build.mjs with the c toolchain, which runs
// c/build.mjs), in place of the release's own build job, under that job's name.
export function runReleaseBuild(env, cwd = '.') {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(suites, 'release', 'build.mjs')], {cwd, env, stdio: 'inherit'});
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve() : reject(new Error(`release/build.mjs exited ${code}`)));
  });
}

export async function release() {
  const repository = currentRepository(), batch = parseBatch(process.env.LIST);
  const {prebuiltName} = await import('../release/prior-build.mjs');
  await ammonJob('c world release', async () => {
    await runReleaseBuild({...process.env, GITHUB_JOB: 'build', RELEASE_TOOLCHAIN: 'c', RELEASE_PART: releasePart, VERSION: batch.tag, C_WORLD_BATCH: JSON.stringify(batch)});
    const nothing = fs.existsSync(path.join('dist', unchangedFile));
    output('artifact', nothing ? unchangedArtifact : prebuiltName(repository, releasePart));
    output('unchanged', nothing ? 'true' : 'false');
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command] = process.argv.slice(2);
  if (command === 'plan') {
    const {release: planned} = await plan();
    output('release', planned);
    output('suite-sha', suiteCommit());
  } else if (command === 'test') await test();
  else if (command === 'release') await release();
  else throw new Error('world.mjs plan|test|release');
}
