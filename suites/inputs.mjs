import fs from 'node:fs';
import {api, capture, output, request} from './lib.mjs';
import {config} from './config.mjs';
import {nodeVersion,pythonVersion,releaseManifest,tofuVersion} from './conventions.mjs';
import {inputs,relevant} from './input-patterns.mjs';
import {changedFor} from './comments.mjs';
import {found,packageCheck} from './fingerprints.mjs';
import {ownPackage} from './packages.mjs';
import {ownModule} from './go/modules.mjs';
import {pinnedSeries} from './release/snapshots.mjs';
import {declaredChecks,onPlatform} from './default/checks.mjs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
export {inputs,matches,relevant} from './input-patterns.mjs';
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
  const services=['go','rust'].includes(suite) && Object.keys(cfg.service || {}).length>0;
  return {platforms,run:Object.fromEntries(platforms.map(platform=>[platform,!(services && platform==='ubuntu-latest') && needed(platform)]))};
}
export async function scope(suite) {
  const cfg = config();
  const files = process.env.GITHUB_EVENT_NAME === 'pull_request' || !process.env.GITHUB_EVENT_NAME ? changed() : [];
  // What each check sees changed: a source whose change only edited comments is none to a check
  // whose tool doesn't read them (comments.mjs, SES-359).
  const of = changedFor(files, files.length ? capture('git', ['merge-base', process.env.BASE, 'HEAD']) : 'HEAD');
  let reuse;
  if(process.env.GITHUB_ACTIONS==='true' && process.env.GITHUB_EVENT_NAME==='pull_request') {
    if(!process.env.TOKEN)throw new Error('check reuse scope requires the Actions token');
    const {plan,attest}=await import('./reuse.mjs');reuse=await plan(suite,config());attest(reuse.checks);
  }
  // A check runs when its inputs changed against the base (rule 2), and on a PR only when no
  // run of the same inputs has passed yet. A recorded pass lets a PR skip what it already ran;
  // it never makes a check run whose inputs the PR didn't touch.
  const needed=(check,variant)=>!reuse || Object.values(reuse.checks).some(entry=>entry.check===check && (!variant || entry.variant===variant) && !entry.pass);
  const testInputs=`${suite}.test` in inputs?`${suite}.test`:'go.test',testFound=testInputs===`${suite}.test` ? await found(testInputs,cfg) : [];
  for (const job of Object.keys(inputs).filter(k => k.startsWith(`${suite}.`))) {
    if(job==='release.package') {
      // The PR builds the release whenever its merge would release (release.mjs, releaseScope),
      // so the merge publishes this build rather than compiling it again (release/prior-build.mjs)
      // and the release's own settings are built before main has them (PIPT-70); a packaging
      // change outside those inputs (a lock, the Cargo profile) builds it too.
      const {packagingScope,releaseOwn}=await import('./release/inputs.mjs');
      const shipped=relevant(of('release.build'),'release.build',await found('release.build',cfg),releaseOwn(cfg));
      output('package',of(job).length>0 && (shipped || packagingScope(of(job),cfg)) && needed(job));
      continue;
    }
    // Each npm package's tests run when its own inputs changed (packageCheck), as a job of
    // check-test's matrix. With none to run the job is skipped; its matrix still names them all.
    if(job==='web-app.test') {
      const packages=cfg.web?.packages || ['.'],run=[];
      for(const dir of packages){const npm=packageCheck(dir);if(relevant(of(job),job,npm.found,npm.own) && needed(job,dir))run.push(dir);}
      output('test',run.length>0);
      output('test-packages',JSON.stringify({package:run.length?run:packages}));
      continue;
    }
    // A repository's declared checks (default/checks.mjs), a job per platform, each check one of
    // its matrix's jobs: run when any file changed, unless the same files already passed it.
    if(job==='default.extra') {
      const checks=declaredChecks(),changedAny=of(job).length>0;
      for(const platform of ['linux','windows']) {
        const names=onPlatform(checks,platform),run=names.filter(name=>changedAny && needed(job,name));
        output(`extra-${platform}`,run.length>0);
        output(`extra-${platform}-checks`,JSON.stringify({check:run.length?run:names.length?names:['none']}));
        // A check that compares with the base (`${BASE}`) gets the history that holds it.
        output(`extra-${platform}-history`,names.some(name=>checks[name].run.some(arg=>arg.includes('${BASE}'))));
      }
      continue;
    }
    // at-update reads only an app's manifest (the app topic): another repository's at-app.json installs nothing.
    const disabled=job==='release.manifest' && !cfg.release?.app || job==='cluster-service.image' && cfg.cluster?.smoke===false || ['rust.typos','rust.machete','rust.audit'].includes(job) && !cfg.rust?.lints?.includes(job.split('.')[1]);
    output(job.split('.')[1], !disabled && relevant(of(job), job, await found(job, cfg)) && (job==='release.build' || needed(job,job==='powershell.parse'?'ubuntu-latest':undefined)));
  }
  if (suite === 'tofu') {
    const pushed = process.env.GITHUB_EVENT_NAME === 'push' ? pushFiles() : null;
    output('apply', process.env.GITHUB_EVENT_NAME !== 'pull_request' && (pushed === null || relevant(pushed, 'tofu.plan')));
  }
  // A push to the default branch of a repository with the home-sync-push topic starts each PC's
  // home-sync run, in full or Claude config alone, when it changed a file the PCs take
  // (default/home-sync-push.mjs; PIPT-85).
  if (suite === 'default') {
    let homeSync = '';
    if (cfg.homeSync && process.env.GITHUB_EVENT_NAME === 'push') {
      const {claudeFolder, homeSyncFile, homeSyncPaths, pushMode} = await import('./default/home-sync-push.mjs');
      const files = capture('git', ['ls-files', '-z']).split('\0').filter(Boolean);
      const mode = await pushMode({folder: claudeFolder(files), paths: homeSyncPaths(fs.existsSync(homeSyncFile) ? fs.readFileSync(homeSyncFile, 'utf8') : null),
        sha: process.env.GITHUB_SHA, runId: process.env.GITHUB_RUN_ID, get: part => request(`${api()}/${part}`),
        diff: (from, to) => capture('git', ['diff', '--name-only', '-z', '--no-renames', from, to]).split('\0').filter(Boolean)});
      homeSync = mode === 'none' ? '' : mode;
    }
    output('home-sync', homeSync);
  }
  output('has-services', Object.keys(cfg.service || {}).length > 0);
  const platforms=testPlatforms(suite,cfg,platform=>relevant(of(testInputs),testInputs,testFound) && needed(`${suite}.test`,platform));
  output('platforms',JSON.stringify(platforms.platforms));
  output('test-linux',platforms.run['ubuntu-latest']===true);
  output('test-windows',platforms.run['windows-latest']===true);
  output('service-test',Object.keys(cfg.service || {}).length>0 && relevant(of(testInputs),testInputs,testFound) && needed(`${suite}.test`,'services'));
  output('parse-legacy',suite==='powershell' && cfg.powershell?.windowsPowerShell===true && relevant(of('powershell.parse'),'powershell.parse') && needed('powershell.parse','windows-legacy'));
  output('fingerprints',JSON.stringify(reuse?.checks || {}));
  output('suite-sha',reuse?.suiteSHA || capture('git',['-C',path.dirname(fileURLToPath(import.meta.url)),'rev-parse','HEAD']));
  output('reuse',Object.values(reuse?.checks || {}).some(entry=>entry.pass));
  output('windows-powershell', cfg.powershell?.windowsPowerShell === true);
  output('source-release', cfg.docs?.release === true);
  output('joined-image', cfg.release?.image || '');
  output('module', cfg.release?.module === true);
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
  output('go-module', fs.existsSync('go.mod'));
  output('tofu', tofuVersion);
  output('dotnet', '9.0');
  output('python', pythonVersion());
  output('static-app', Boolean(cfg.web?.staticApp));
  output('has-image', Boolean(cfg.web?.image));
  output('test-history', cfg.web?.history === true);
  output('has-dispatch', Boolean(suite==='release' || cfg.release?.dispatch?.length || ownPackage() || ownModule()));
  for (const name of ['postgres', 'manticore', 'greenmail']) output(name, cfg.service?.[name] || '');
}
if (process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) await scope(process.argv[2]);
