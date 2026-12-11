import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {api, post, request, tracked, requirePublish, capture, output, hash, templates} from './lib.mjs';
import {config, currentRepository} from './config.mjs';
import {relevant, matches} from './input-patterns.mjs';
import {imageInputs} from './dependencies.mjs';
import {found} from './fingerprints.mjs';
import {changedFor} from './comments.mjs';
import {releaseOwn} from './release/inputs.mjs';
import {clusterImages, imagePins} from './layout.mjs';
import {zipDirectory} from './release/zip.mjs';
import {metadataFiles} from './release/metadata.mjs';
import {dispatchConsumers, publishPackage} from './packages.mjs';
import {publishProvider} from './release/tofu-provider.mjs';
import {publishPinned} from './release/pinned.mjs';
const require = createRequire(import.meta.url);

export async function stage({url = api(), tag = process.env.VERSION, sha = process.env.GITHUB_SHA, files, token = process.env.TOKEN}) {
  if (!/^[\w.+-]+$/.test(tag || '')) throw new Error('invalid release version');
  if (!files.length) throw new Error('release has no assets');
  for (const file of files) if (!fs.statSync(file).size) throw new Error(`empty asset: ${file}`);
  let release = await request(`${url}/releases/tags/${encodeURIComponent(tag)}`, {token, allow404: true});
  const manifest = files.map(file => ({name: path.basename(file), size: fs.statSync(file).size, sha256: hash(fs.readFileSync(file))}));
  if (new Set(manifest.map(f => f.name)).size !== manifest.length) throw new Error('release asset basenames must be unique');
  const body = `Built from ${sha}.\n\n${JSON.stringify({sha, files: manifest})}`;
  if (release && release.target_commitish !== sha && release.body !== body) throw new Error('existing release does not belong to this commit');
  if (release && !release.draft) {
    if (release.body !== body || manifest.some(f => !release.assets?.some(a => a.name === f.name && a.size === f.size))) throw new Error('published release is immutable and differs from this build');
    return release;
  }
  if (!release) release = await post(`${url}/releases`, {tag_name: tag, target_commitish: sha, name: tag, body, draft: true}, {token});
  else {
    for (const asset of release.assets || []) await request(`${url}/releases/${release.id}/assets/${asset.id}`, {token, method: 'DELETE'});
    await request(`${url}/releases/${release.id}`, {token, method: 'PATCH', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({body})});
  }
  for (const file of files) {
    const form = new FormData();
    form.append('attachment', new Blob([fs.readFileSync(file)]), path.basename(file));
    await request(`${url}/releases/${release.id}/assets?name=${encodeURIComponent(path.basename(file))}`, {method: 'POST', body: form, token});
  }
  return release;
}
// A directory staged for release (a static site's build, dist/<package>/) is published as one
// archive beside it, <name>.zip.
export function stagedFiles(files) {
  return files.map(file => {
    if (!fs.statSync(file).isDirectory()) return file;
    const archive = `${file.replace(/[\/]+$/, '')}.zip`;
    fs.writeFileSync(archive, zipDirectory(file));
    return archive;
  });
}
// The empty tree, which a first release diffs against.
const emptyTree = () => capture('git', ['hash-object', '-t', 'tree', '--stdin'], {stdio: ['pipe', 'pipe', 'inherit'], input: ''});
export async function releaseScope(suite) {
  const cfg = config();
  if (suite === 'cluster-service' && cfg.cluster?.build === false) { output('build', false); return; }
  if (suite === 'web-app' && !cfg.web?.image && !cfg.web?.staticApp || suite === 'docs' && !cfg.docs?.release) { output('build', false); return; }
  // A release started by hand (strip-owner, with no callback inputs) releases the branch's
  // head whatever changed: it replaces a published release that is unusable, as at's
  // v0.1.10 and v0.1.11 were, signed without their tag (PIPT-37).
  if (process.env.GITHUB_EVENT_NAME === 'workflow_dispatch') { output('build', true); return; }
  // A world batch anvil landed tags its root's commit before pushing it, unless the batch's
  // release found nothing compiled changed (rust/world-sources.mjs, ORD-127): then the lock moved as
  // metadata alone, and no release is made of it.
  if (suite === 'release' && worldUnreleased(capture('git', ['log', '-1', '--format=%B']), capture('git', ['tag', '--points-at', 'HEAD']))) {
    console.log("This commit is a world batch's that changed nothing compiled (anvil left it untagged): no release");
    output('build', false);
    return;
  }
  const latest = await request(`${api()}/releases/latest`, {allow404: true});
  // A first release reads the whole tree as changed, so a repository holding nothing its release
  // reads yet (shows-phone's README alone, before its app) cuts none.
  if (!latest && suite !== 'release') { output('build', true); return; }
  const base = latest ? capture('git', ['rev-parse', '--verify', `refs/tags/${latest.tag_name}^{commit}`]) : emptyTree();
  // A release only moves forward (kb release-forward-only-nothing-twice, PIPT-151): a push run
  // that comes up late on a commit older than the newest release builds nothing. Its diff from that
  // release is the newer code taken back out, so it would build, and release-version would refuse
  // its tag only after the build (anvil's run 970 on f1446ba; ix/ix's world batches 8 to 11).
  const head = capture('git', ['rev-parse', 'HEAD']);
  if (latest && base !== head && olderThan(head, base)) {
    console.log(`${head} is older than ${latest.tag_name} (${base}), the newest release: a release only moves forward, so nothing is built`);
    output('build', false);
    return;
  }
  // A rerun of the run that published an image's release, on that release's own commit,
  // finishes its delivery: the publish reuses the published image and goes on to its pin,
  // which a failure after the release was published skipped (AVATARS-6, avatars v0.1.19).
  if ((suite === 'cluster-service' || suite === 'web-app' && cfg.web?.image && !cfg.web?.staticApp) && base === head) {
    console.log(`${latest.tag_name} is this commit's release: delivering it`);
    output('build', true);
    return;
  }
  // Nor does a push run whose commit the default branch has moved past, once the branch's head has
  // a run of its own: that run releases this commit's changes with the ones after it, and this one
  // would cut a release the next replaces at once (kb release-forward-only-nothing-twice; ammon's
  // runs 125 and 135 on 2026-12-11). With no run for the head (a pin merge), this run builds.
  if (process.env.GITHUB_EVENT_NAME === 'push') {
    const superseded = await supersededBy(suite, head);
    if (superseded) {
      console.log(`${process.env.DEFAULT_BRANCH} has moved on to ${superseded.tip}, whose own run ${superseded.run.html_url || superseded.run.id} releases this commit's changes: nothing is built`);
      output('build', false);
      return;
    }
  }
  const files = capture('git', ['diff', '--name-only', '-z', '--no-renames', base, 'HEAD']).split('\0').filter(Boolean);
  const job = suite === 'cluster-service' ? 'cluster-service.image' : suite === 'web-app' ? (cfg.web?.staticApp ? 'release.build' : 'web-app.image') : suite === 'docs' ? 'docs.validate' : 'release.build';
  // A change since the release that only edited sources' comments cuts none (comments.mjs, SES-359).
  const of = changedFor(files, base), build = relevant(of(job), job, await found(job, cfg), job === 'release.build' ? releaseOwn(cfg) : undefined);
  // The app's manifest is read at the release's tag and built into nothing, so a release whose
  // manifest alone changed since the last one publishes that release's files again under the new
  // tag, signed for it, and compiles nothing (release/carry.mjs, PIPT-109). Nelson, 2026-12-05:
  // "a manifest-only change releases with the previous release's assets and the new manifest,
  // without rebuilding". One whose files hold its source or are built elsewhere builds as before.
  const manifest = suite === 'release' && relevant(of('release.manifest'), 'release.manifest');
  output('build', build || manifest);
  if (suite === 'release') output('assets-from', !build && manifest && latest && carries(cfg) ? latest.tag_name : '');
  // For each image, whether its inputs changed since the release that built its pinned image.
  if (suite === 'release' && cfg.release?.image === 'cluster') output('image-build', JSON.stringify(Object.fromEntries(clusterImages(cfg.cluster).map(section => [section.image, joinedImageChanged(section)]))));
}
// The default branch's head that has moved past commit, and the head's own push run of the suite's
// ci.yml that will release it, if both are so; null otherwise. A cancelled or skipped run releases
// nothing, so it is no reason to stand down.
export async function supersededBy(suite, commit, {branch = process.env.DEFAULT_BRANCH, url = api()} = {}) {
  if (!branch) return null;
  const tip = (await request(`${url}/branches/${encodeURIComponent(branch)}`, {allow404: true}))?.commit?.id;
  if (!tip || tip === commit) return null;
  // Forgejo's compare of tip...commit counts the commits commit has past their merge base: none
  // when commit is the tip's ancestor.
  const compared = await request(`${url}/compare/${tip}...${commit}?files=false&verification=false`, {allow404: true});
  if (!compared || Number(compared.total_commits ?? compared.commits?.length ?? 1) !== 0) return null;
  const workflow = `${suite}/ci.yml`;
  const runs = await request(`${url}/actions/runs?event=push&head_sha=${tip}&workflow_id=${encodeURIComponent(workflow)}`);
  const run = (runs?.workflow_runs || []).find(found => found.workflow_id === workflow && found.commit_sha === tip && !['cancelled', 'skipped'].includes(found.status));
  return run ? {tip, run} : null;
}
// Whether commit is an ancestor of release, the newest release's commit.
export function olderThan(commit, release) {
  return spawnSync('git', ['merge-base', '--is-ancestor', commit, release], {stdio: 'ignore'}).status === 0;
}
// Whether a commit is a world batch's landed with no release: its Anvil-World trailer, and no
// version tag at it (tags, `git tag --points-at HEAD`).
export function worldUnreleased(message, tags) {
  return /^Anvil-World: /m.test(message) && !tags.split(/\r?\n/).some(tag => /^v\d+(\.\d+){2,3}$/.test(tag.trim()));
}
// Whether a release's files can be the last release's again: built by this workflow from the
// repository's code alone, with no image, external part, provider package or source archive,
// whose names or contents follow the commit.
export function carries(cfg) {
  const release = cfg.release || {};
  // A pinned release's programs know their own version (romaine-life/ammon's VERSION stamp), so
  // they are never another release's.
  return Boolean(release.toolchains?.length) && !release.external?.length && !release.image && !release.module && !release.tofuProvider && !release.artifactKeeper && !cfg.docs?.release;
}
// Whether the release builds an image again, from the scope's image-build: {image: true|false},
// or one answer for every image; with none (a PR's check), every image is built.
export function imageBuild(value) {
  if (!value) return () => true;
  const parsed = JSON.parse(value);
  if (typeof parsed === 'boolean') return () => parsed;
  return image => parsed[image] !== false;
}
// The image the pin file runs (`<image>:<tag>@sha256:<digest>`, written as one string or as a
// chart's separate fields, layout.mjs), when it names exactly one.
export function pinnedImage(section) {
  if (!section.pinFile) return null;
  const pins = imagePins(section.image, fs.readFileSync(section.pinFile, 'utf8'));
  return pins.length === 1 ? pins[0] : null;
}
// A joined cluster image is built again only when its inputs changed since the release that
// built the pinned one; otherwise the release carries that image on, and its pin PR moves only
// the release's fields, so a release doesn't restart the pod (PIPT-12, SPT-4).
export function joinedImageChanged(section) {
  const pin = pinnedImage(section);
  if (!pin) return true;
  const tag = pin.slice(section.image.length + 1).split('@')[0];
  let base;
  try { base = capture('git', ['rev-parse', '-q', '--verify', `refs/tags/${tag}^{commit}`]); } catch { return true; }
  const files = capture('git', ['diff', '--name-only', '-z', '--no-renames', base, 'HEAD']).split('\0').filter(Boolean);
  const patterns = imageInputs(section);
  return changedFor(files, base)('cluster-service.image').some(file => patterns.some(pattern => matches(file, pattern)));
}
export async function sourceRelease() {
  requirePublish();
  const file = path.resolve('dist/source.zip');
  fs.mkdirSync(path.dirname(file), {recursive: true});
  capture('git', ['archive', '--format=zip', '-o', file, 'HEAD']);
  const files = [file, ...(fs.existsSync('dist/image.txt') ? ['dist/image.txt'] : [])];
  // A module's programs for its cluster image's pod (release/programs.mjs), with SHA256SUMS over
  // every file, which the pod's stager checks a program by (spotify-player's).
  const programs = path.resolve('dist/programs');
  if (fs.existsSync(programs)) {
    files.push(...fs.readdirSync(programs).sort().map(name => path.join(programs, name)));
    const sums = path.resolve('dist/SHA256SUMS');
    fs.writeFileSync(sums, metadataFiles(files.map(item => ({name: path.basename(item), sha256: hash(fs.readFileSync(item))}))).SHA256SUMS);
    files.push(sums);
  }
  await stage({files});
}
export async function publish() {
  requirePublish();
  const release = await request(`${api()}/releases/tags/${encodeURIComponent(process.env.VERSION)}`);
  if (release.prerelease || !release.assets?.length) throw new Error('draft has no stable assets');
  if (release.draft) await request(`${api()}/releases/${release.id}`, {method: 'PATCH', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({draft: false})});
  await require(path.join(templates, 'actions/prune-releases/prune.js')).prune({api: api(), token: process.env.TOKEN});
  await dispatch();
}
export async function dispatch() {
  requirePublish();
  // The repository's push mirrors (fzt's GitHub copies) take the release's tag first, before
  // anything takes it up: the home Go proxy reads a module's GitHub copy (PIPT-61).
  if (process.env.DISPATCH_TOKEN) await syncMirrors({token:process.env.DISPATCH_TOKEN});
  // The release's npm package, when its package.json names one, then a take-up to every
  // repository that uses it (packages.mjs).
  const name = await publishPackage();
  if (name) await dispatchConsumers(name);
  // The release's OpenTofu provider packages, to Artifact Keeper (release/tofu-provider.mjs).
  if (config().release?.tofuProvider) console.log(`Published ${await publishProvider({repository: currentRepository()})}`);
  // A pinned toolchain piece's archives, to Artifact Keeper, and the pin that names them
  // (release/pinned.mjs).
  if (config().release?.artifactKeeper) console.log(`The pin for this release:\n${await publishPinned({repository: currentRepository()})}`);
  // A Go module's release dispatches nothing: merge-queue writes each user's bump onto its
  // default branch (MQ-8).
  // The repository's own released.yml, when it has one, runs on its default branch once the
  // release is out (spirelens uploads it to Steam Workshop). The release's own event can't start
  // it: Forgejo starts no workflow for what a job's automatic token does.
  if (fs.existsSync(released)) {
    const token=process.env.DISPATCH_TOKEN;
    if (!token) throw new Error(`${released} needs DISPATCH_TOKEN, a Forgejo write token from actions/forgejo-token`);
    const repo=await request(api(),{token});
    await post(`${api()}/actions/workflows/${path.basename(released)}/dispatches`,{ref:repo.default_branch},{token});
  }
}
export const released = '.forgejo/workflows/released.yml';
// Forgejo pushes a new tag to the repository's mirrors by itself too, and when its push is
// still running, the sync's own push of the tag loses the race for the ref: GitHub answers
// "cannot lock ref 'refs/tags/<tag>': reference already exists", and Forgejo's sync answers
// HTTP 500 without saying why (AVATARS-6; avatars v0.1.12, v0.1.13 and v0.1.19). Once that push
// is done, a sync finds the mirror holding what the repository holds and succeeds, so a failed
// sync is tried again after a wait; a mirror that still fails it is a real failure.
export async function syncMirrors({token, url=api(), attempts=3, delay=10000, wait=ms=>new Promise(resolve=>setTimeout(resolve,ms)), log=console.log}) {
  const options={token};
  const mirrors=await request(`${url}/push_mirrors`,options);
  if (!mirrors.length) return;
  for (let attempt=1;;attempt++) {
    try { await post(`${url}/push_mirrors-sync`,{},options); return; }
    catch (error) {
      if (attempt>=attempts) throw new Error(`the push mirrors failed to sync ${attempts} times: ${error.message}`);
      log(`The push mirrors' sync failed (${error.message}); Forgejo's own push of the tag may still be running, so it is tried again in ${delay/1000}s`);
      await wait(delay);
    }
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2];
  if (mode === 'scope') await releaseScope(process.argv[3]);
  else if (mode === 'source') await sourceRelease();
  else if (mode === 'publish') await publish();
  else if (mode === 'dispatch') await dispatch();
  else if (mode === 'image') {
    requirePublish();
    fs.mkdirSync('dist', {recursive: true});
    fs.copyFileSync('.ci-image-pin', 'dist/image.txt');
    await stage({files: ['dist/image.txt']});
    await publish();
  }
  else if (mode === 'stage') {
    requirePublish();
    await stage({files: stagedFiles(fs.readdirSync('dist').map(f => `dist/${f}`))});
  } else throw new Error('release.mjs scope <suite>|source|stage|publish');
}
