import fs from 'node:fs';
import {capture, output, suiteCommit} from './lib.mjs';
import {config, currentRepository} from './config.mjs';
import {nodeVersion,pythonVersion,releaseManifest,serviceSuites,tofuVersion} from './conventions.mjs';
import {inputs,relevant} from './input-patterns.mjs';
import {changedFor} from './comments.mjs';
import {checkVariants,found,ownPatterns,packageCheck} from './fingerprints.mjs';
import {ownPackage} from './packages.mjs';
import {pinnedSeries} from './release/snapshots.mjs';
import {releaseOwn} from './release/inputs.mjs';
import {setsTopic} from './topics.mjs';
import {windowsRunner} from './world.mjs';
import {gatesWorld} from './c/list.mjs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
export {inputs,matches,relevant} from './input-patterns.mjs';
// The suites whose tests build a pull request with its upstream companions (companions.mjs).
export const companionSuites = ['go', 'rust', 'c'];
// The suites whose scope reads a pull request's companions: those, and the release suite, whose
// check-build builds the pull request's release with them (MQ-31), so a pull request that uses
// its library's new code builds as the set would land.
export const companionReaders = [...companionSuites, 'release'];
// Whether the repository takes part in sets (topics.mjs setsTopic): only then are its pull
// requests' companions read, and the scope job gets the read token it reads them with.
export const inSets = cfg => (cfg.topics || []).includes(setsTopic);
// Whether a suite reads a pull request's companions without anvil-sets, following a dependency
// on any repository of its own owner (companions.mjs sameOwner): the C suite's, whose held ports
// of the frozen Rust world's members carry ci-c alone (ORD-186; kb c-world-birth-playbook).
export const cCompanions = suite => suite === 'c';
// The suites whose scope reads, on a pull request, whether the repository is in a world
// (world.mjs): a member's rust suite builds and tests nothing of its own, its release suite
// builds no release on the pull request, and its cluster-service suite builds no image
// (suiteScope).
export const worldReaders = ['rust', 'release', 'cluster-service'];
export function changed(base = process.env.BASE, head = 'HEAD') {
  if (!/^[0-9a-f]{40,64}$/i.test(base || '')) throw new Error('BASE must name the exact PR base commit; no run-everything fallback');
  return capture('git', ['diff', '--name-only', '-z', '--no-renames', `${base}...${head}`]).split('\0').filter(Boolean);
}
export function pushFiles(before = process.env.BEFORE, head = process.env.GITHUB_SHA || 'HEAD') {
  if (!before || /^0+$/.test(before)) return null;
  if (!/^[0-9a-f]{40,64}$/i.test(before)) throw new Error('invalid push before SHA');
  return capture('git', ['diff', '--name-only', '-z', '--no-renames', before, head]).split('\0').filter(Boolean);
}
export function testPlatforms(suite,cfg,needed) {
  const platforms=cfg[suite]?.platforms || ['ubuntu-latest'];
  const services=serviceSuites.includes(suite) && Object.keys(cfg.service || {}).length>0;
  return {platforms,run:Object.fromEntries(platforms.map(platform=>[platform,!(services && platform==='ubuntu-latest') && needed(platform)]))};
}
// Which of a suite's test jobs run, needed(variant) saying whether each would: check-test-<platform>
// on each platform its topics name, and with service- topics check-services, on Linux with the
// services started, which takes check-test-linux's place (go, rust and c). The go group job
// (go/group.mjs) tests each member where these say its own pull request would.
export function testJobs(suite,cfg,needed) {
  const {platforms,run}=testPlatforms(suite,cfg,needed);
  return {platforms,linux:run['ubuntu-latest']===true,windows:run['windows-latest']===true,services:Object.keys(cfg.service || {}).length>0 && needed('services')};
}
// What a change decides for one suite (rule 2), from the files it changed against base, in the
// checkout this process runs in, whose HEAD is the change's head: each check variant the suite
// runs and whether its inputs changed, and the outputs the suite's ci.yml jobs read. A check
// runs when its inputs changed, and on a PR only when no run of the same inputs has passed
// yet: passed names the variants a recorded pass covers (reuse.mjs), which the PR then skips. A
// recorded pass never makes a check run whose inputs the change didn't touch. Nothing here
// reads the network: the scope job (scope, below) looks the passes up first, and decide.mjs
// decides with none.
// event is the run's (GITHUB_EVENT_NAME), unset in a run outside Actions, which applies as a
// push does; decide's is always pull_request. companions are the pull request's upstream
// companions (companions.mjs), which the go and rust suites' tests build with: with any, those
// tests run whatever files changed, since what they build isn't all in the pull request's files,
// and the test jobs get them as the companions output.
// world is the root of the world the repository is in ('' for none, world.mjs), the root naming
// itself, whose pull requests the batch checks too (PIPT-120): a world repository's rust suite
// runs none of its build and test jobs (check-test-linux, check-test-windows, check-services,
// which hold clippy and cargo test), since the world's batch builds the root once,
// on each platform, with the change in place, and that is its test (PIPT-107, Nelson 2026-12-05:
// "we DO NOT WANT TO WASTE TIME WITH POINTLESS CI"). Format and the lints that build nothing
// (typos, machete, audit) still run.
export async function suiteScope(suite, {cfg, files, base, repository, event, suiteSHA = suiteCommit(), passed = () => false, companions = [], world = '', uses = []}) {
  const outputs = {};
  const output = (name, value) => { outputs[name] = String(value); };
  // What each check sees changed: a source whose change only edited comments is none to a check
  // whose tool doesn't read them (comments.mjs, SES-359).
  const of = changedFor(files, files.length ? capture('git', ['merge-base', base, 'HEAD']) : 'HEAD');
  const named = new Map();
  const foundFor = async check => { if (!named.has(check)) named.set(check, await found(check, cfg)); return named.get(check); };
  // A built check's own patterns are worked out in this repository (build-inputs.mjs).
  const owned = new Map();
  const ownFor = check => { if (!owned.has(check)) owned.set(check, check === 'release.build' ? releaseOwn(cfg) : ownPatterns(check, cfg)); return owned.get(check); };
  const variants = checkVariants(suite, cfg), touched = {};
  for (const {check, variant, key} of variants) {
    if (check === 'release.package') {
      // The PR builds the release whenever its merge would release (release.mjs, releaseScope),
      // so the merge publishes this build rather than compiling it again (release/prior-build.mjs)
      // and the release's own settings are built before main has them (PIPT-70); a packaging
      // change outside those inputs (a lock, the Cargo profile) builds it too.
      const {packagingScope} = await import('./release/inputs.mjs');
      const shipped = relevant(of('release.build'), 'release.build', await foundFor('release.build'), ownFor('release.build'));
      touched[key] = of(check).length > 0 && (shipped || packagingScope(of(check), cfg, base));
    } else if (check === 'web-app.test') {
      // Each npm package's tests read their own inputs (packageCheck): the variant is its folder.
      const npm = packageCheck(variant);
      touched[key] = relevant(of(check), check, npm.found, npm.own);
    } else touched[key] = relevant(of(check), check, await foundFor(check), ownFor(check)) || companions.length > 0 && check === `${suite}.test` && companionSuites.includes(suite);
  }
  // Whether a check, or one variant of it, runs: its inputs changed and no pass covers them.
  const run = (check, variant) => variants.some(entry => entry.check === check && (!variant || entry.variant === variant) && touched[entry.key] && !passed(entry.key));
  for (const job of Object.keys(inputs).filter(k => k.startsWith(`${suite}.`))) {
    // Whether a merge releases: the release's own inputs, whatever a pass covers.
    if (job === 'release.build') { output('build', relevant(of(job), job, await foundFor(job), ownFor(job))); continue; }
    // A web app's tests are a job of check-test's matrix per npm package to run. With none to
    // run the job is skipped; its matrix still names them all.
    if (job === 'web-app.test') {
      const packages = cfg.web?.packages || ['.'], ran = packages.filter(dir => run(job, dir));
      output('test', ran.length > 0);
      output('test-packages', JSON.stringify({package: ran.length ? ran : packages}));
      continue;
    }
    output(job === 'release.package' ? 'package' : job.split('.')[1], run(job, job === 'powershell.parse' ? 'ubuntu-latest' : undefined));
  }
  // A world member's pull request builds no release of its own (check-build, check-package): the
  // world's batch builds the root with it in place, and its merge's release builds as any release
  // with no pull request build to take (PIPT-107).
  if (suite === 'release' && world && event === 'pull_request') {
    output('build', false);
    output('package', false);
  }
  // Nor an image of its own (check-image, and check-smoke, which builds it too): the image is
  // built when its merge's release delivers it (PIPT-110; kb no-pointless-ci-world-batch).
  // check-manifests, which builds nothing, still runs.
  if (suite === 'cluster-service' && world && event === 'pull_request') {
    output('image', false);
    output('smoke', false);
  }
  if (suite === 'tofu') {
    const pushed = event === 'push' ? pushFiles() : null;
    output('apply', event !== 'pull_request' && (pushed === null || relevant(pushed, 'tofu.plan')));
  }
  output('has-services', Object.keys(cfg.service || {}).length > 0);
  if (companionReaders.includes(suite)) output('companions', JSON.stringify(companions));
  // The components a C component uses, resolved (c/uses.mjs), which its test jobs build with.
  if (suite === 'c') output('uses', JSON.stringify(uses));
  // The test jobs, by the one platform rule the go group job reads too (testJobs).
  // A world member's rust suite builds and tests nothing of its own (world, above).
  const own = !(suite === 'rust' && world);
  const tests = testJobs(suite, cfg, variant => own && run(`${suite}.test`, variant));
  output('platforms', JSON.stringify(tests.platforms));
  output('test-linux', tests.linux);
  output('test-windows', tests.windows);
  // Ammon's own pull request builds the world with --check-all on each platform its tests run on,
  // using the Ammon under change (c/gate.mjs, ORD-1154; ORD-1143, Q-15 B).
  // Unlike the tests, a recorded pass doesn't skip it: a pass from before the gate, or against an
  // older world, never said the world passes the change's rules.
  // Windows alone while Linux is paused (kb c-world-linux-paused, PIPT-153): the world builds
  // nowhere else, so a Linux gate only found other components' Linux halves for Ammon to wait on.
  // Ammon's own Linux tests stay (test-linux). The Linux gate comes back with the world's Linux.
  if (suite === 'c') {
    const gated = event === 'pull_request' && gatesWorld(repository);
    const changed = variant => variants.some(entry => entry.check === 'c.test' && (!variant || entry.variant === variant) && touched[entry.key]);
    const gate = testJobs(suite, cfg, changed);
    output('world-gate-linux', false);
    output('world-gate-windows', gated && gate.windows);
  }
  // Ammon's checkout is handed the world's records in its check and its release build (ORD-1155):
  // their jobs check the root out (actions/world-checkout), and Ammon resolves its uses from them.
  if (suite === 'c' || suite === 'release') output('world-records', gatesWorld(repository));
  if (worldReaders.includes(suite)) output('world', world);
  output('service-test', tests.services);
  output('parse-legacy', suite === 'powershell' && cfg.powershell?.windowsPowerShell === true && run('powershell.parse', 'windows-legacy'));
  output('suite-sha', suiteSHA);
  // The runner a Windows build asks for: the world's machine for a world root (world.mjs, PIPT-123).
  output('windows-runner', windowsRunner(fs.existsSync('Cargo.toml') ? fs.readFileSync('Cargo.toml', 'utf8') : null));
  output('windows-powershell', cfg.powershell?.windowsPowerShell === true);
  output('source-release', cfg.docs?.release === true);
  output('joined-image', cfg.release?.image || '');
  output('module', cfg.release?.module === true);
  // A module's Linux programs for its cluster image's pod (config.mjs), the targets its module job builds.
  output('module-programs', cfg.release?.module === true ? (cfg.release.rustTargets || []).map(part => part.target).join(',') : '');
  // A Rust build that runs Go (layout.mjs rustBuildsGo): the rust test jobs install it.
  if (suite === 'rust') output('go', cfg.rust?.go === true);
  // The cluster suite checks the image on a PR unless a joined release's package check does;
  // a module's release has no package to check, so its joined image is checked here.
  output('cluster-image-check', !cfg.release?.image || cfg.release?.module === true);
  // A release numbers on from its newest tag (actions/release-version), or on its manifest's
  // version; one that builds nothing, on the version its pinned download reads as.
  const pinned = pinnedSeries(cfg);
  output('prefix', pinned || '');
  output('prefix-from', !pinned && cfg.release?.fromManifest ? releaseManifest() : '');
  output('suffix', cfg.release?.suffix || '');
  output('node', nodeVersion());
  output('tofu', tofuVersion);
  // An OpenTofu provider's tests drive it through tofu (go/test.mjs).
  output('tofu-provider', cfg.release?.tofuProvider === true);
  // Go tests that run cargo (go-cargo) are run with the pinned Rust toolchain.
  output('cargo', cfg.go?.cargo === true);
  output('dotnet', '9.0');
  output('python', pythonVersion());
  output('static-app', Boolean(cfg.web?.staticApp));
  output('has-image', Boolean(cfg.web?.image));
  output('test-history', cfg.web?.history === true);
  output('has-dispatch', Boolean(suite === 'release' || cfg.release?.dispatch?.length || ownPackage(repository.split('/')[0])));
  for (const name of ['postgres', 'manticore', 'greenmail']) output(name, cfg.service?.[name] || '');
  return {outputs, variants, touched};
}
// Whether a suite's checks build with Ammon: the C suite's, and a C release's build.
export const usesAmmon = (suite, cfg) => suite === 'c' || suite === 'release' && Boolean(cfg.release?.toolchains?.includes('c'));
// The scope job of a suite's ci.yml: its outputs, to GITHUB_OUTPUT. On a PR in CI it first
// looks for a recorded pass of each check's inputs (reuse.mjs), and names the fingerprints it
// planned for the reused-checks job.
export async function scope(suite) {
  const cfg = config(), event = process.env.GITHUB_EVENT_NAME;
  const files = event === 'pull_request' || !event ? changed() : [];
  let reuse, companions = [], world = '', uses = [], ammon = null;
  if(process.env.GITHUB_ACTIONS==='true' && event==='pull_request') {
    // The go and rust suites' tests and the release suite's build use the pull request's companions, read once here with
    // the job's read token (READ_TOKEN), so the fingerprints and the test jobs name the same heads;
    // only in a repository that takes part in sets (topics.mjs setsTopic), which no other reads.
    // The C suite reads them everywhere, following its own owner's repositories without it
    // (cCompanions, ORD-186), so a held port builds against the held ports it uses.
    if(companionReaders.includes(suite) && (inSets(cfg) || cCompanions(suite))) {
      if(!process.env.READ_TOKEN)throw new Error("a pull request's companions are read with the job's read token (actions/forgejo-token): READ_TOKEN");
      const {readCompanions}=await import('./companions.mjs');
      companions=await readCompanions({repo: currentRepository(), number: Number(process.env.PR), token: process.env.READ_TOKEN, sameOwner: cCompanions(suite)});
      // A C world member's pull request is one of an anvil change's, and the change is its set
      // (c/change.mjs, ORD-1064): the change's other pull requests are companions too.
      if(suite==='c') {
        const {readChange,mergeCompanions}=await import('./c/change.mjs');
        companions=mergeCompanions(companions,await readChange({repo: currentRepository(), number: Number(process.env.PR), token: process.env.READ_TOKEN}));
      }
    }
    // Whether the repository is in a world (world.mjs), read as anvil reads it, with the same token.
    if(worldReaders.includes(suite)) {
      if(!process.env.READ_TOKEN)throw new Error(`the ${suite} suite reads whether the repository is in a world with the job's read token (actions/forgejo-token): READ_TOKEN`);
      const {worldOf}=await import('./world.mjs');
      world=await worldOf(currentRepository(), {token: process.env.READ_TOKEN});
    }
    if(!process.env.TOKEN)throw new Error('check reuse scope requires the Actions token');
    // A C component's uses (c/uses.mjs, ORD-154): each resolved to a companion, the world's list or
    // its main with the same token, so the test fingerprint and the test jobs name the same.
    if(suite==='c' && fs.existsSync('uses') && !gatesWorld(currentRepository())) {
      if(!process.env.READ_TOKEN)throw new Error("a C component's uses are resolved with the job's read token (actions/forgejo-token): READ_TOKEN");
      const {resolveUses}=await import('./c/uses.mjs');
      uses=await resolveUses({repo: currentRepository(), text: fs.readFileSync('uses','utf8'), companions, token: process.env.READ_TOKEN});
    }
    // The Ammon a C build uses (c/ammon.mjs ammonPinned, ORD-926), read as its jobs read it, so a
    // pass is never reused once ix/ix's release/ammon.pin moves.
    if(usesAmmon(suite,cfg)) {
      if(!process.env.READ_TOKEN)throw new Error("the Ammon a C build uses is read with the job's read token (actions/forgejo-token): READ_TOKEN");
      const {ammonPinned,resolveAmmon}=await import('./c/ammon.mjs');
      ammon=ammonPinned((await resolveAmmon({token: process.env.READ_TOKEN})).text);
    }
    const {plan,attest}=await import('./reuse.mjs');reuse=await plan(suite,cfg,{companions,uses,ammon});attest(reuse.checks);
  }
  const {outputs} = await suiteScope(suite, {cfg, files, base: process.env.BASE, repository: currentRepository(), event,
    suiteSHA: reuse?.suiteSHA || suiteCommit(), passed: key => Boolean(reuse?.checks[key]?.pass), companions, world, uses});
  for (const [name, value] of Object.entries(outputs)) output(name, value);
  output('fingerprints', JSON.stringify(reuse?.checks || {}));
  output('reuse', Object.values(reuse?.checks || {}).some(entry => entry.pass));
}
// `inputs.mjs sets` says whether the repository takes part in sets (output in), which the scope
// job's read-token step waits on; `inputs.mjs <suite>` is the scope.
if (process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  if (process.argv[2] === 'sets') output('in', inSets(config()));
  else await scope(process.argv[2]);
}
