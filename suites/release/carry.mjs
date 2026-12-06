// A release whose app manifest alone changed since the last release publishes that release's
// files again under its own tag, and compiles nothing (release.mjs releaseScope, PIPT-109; Nelson,
// 2026-12-05: "a manifest-only change releases with the previous release's assets and the new
// manifest, without rebuilding"). at-update reads the manifest at the new tag from the
// repository, so the files need only what binds them to a tag: a name holding the old tag (or its
// version) takes the new one, as a manifest's `{tag}` names it, and each archive is signed again
// for the new tag, since at-update refuses an archive whose signature names another
// (install.rs verify_signed_archive). The old signatures and SHA256SUMS stay behind: finalize
// writes the release's own. The programs inside are the last release's, stamped with its version.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {api, hash, request} from '../lib.mjs';
import {draftState} from './protocol.mjs';
import {signLinux} from './sign-linux.mjs';
import {waitingFetch} from '../../actions/waiting-fetch.js';

const generated = name => name === 'SHA256SUMS' || name.endsWith('.signature.json');
// A file's name under the new tag: the old tag, else its version, replaced.
export function carriedName(name, from, to) {
  if (name.includes(from)) return name.replaceAll(from, to);
  const [old, version] = [from, to].map(tag => tag.replace(/^v(?=\d)/, ''));
  return old !== from && name.includes(old) ? name.replaceAll(old, version) : name;
}
// The files a release built: its local part's receipt, as finalize recorded it in its body, else
// every asset but those finalize and signing write.
export function builtAssets(release) {
  const local = draftState(release.body)?.receipts?.local?.files;
  const names = new Set((local || release.assets || []).map(file => file.name));
  return (release.assets || []).filter(asset => names.has(asset.name) && !generated(asset.name));
}
export async function carry({from = process.env.ASSETS_FROM, to = process.env.VERSION, directory = 'dist', token = process.env.DOWNLOAD_TOKEN, get = request, fetch = waitingFetch, sign = signLinux, log = console.log} = {}) {
  if (![from, to].every(tag => /^[\w.+-]+$/.test(tag || ''))) throw new Error('carrying a release needs ASSETS_FROM (the last release) and VERSION (this one)');
  if (!token) throw new Error("carrying a release reads the last one's files with DOWNLOAD_TOKEN (actions/forgejo-token)");
  const release = await get(`${api()}/releases/tags/${encodeURIComponent(from)}`);
  if (release.draft || release.prerelease) throw new Error(`${from} is not a published release`);
  const assets = builtAssets(release);
  if (!assets.length) throw new Error(`${from} has no built files to carry`);
  fs.mkdirSync(directory, {recursive: true});
  for (const asset of assets) {
    if (new URL(asset.browser_download_url).origin !== new URL(process.env.GITHUB_SERVER_URL || api()).origin) throw new Error('release download must stay on its Forgejo origin');
    const response = await fetch(asset.browser_download_url, {headers: {Authorization: `token ${token}`}, timeout: 300000});
    if (!response.ok) throw new Error(`${from} ${asset.name}: HTTP ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length !== asset.size) throw new Error(`${from} ${asset.name}: read ${bytes.length} bytes of ${asset.size}`);
    const name = carriedName(asset.name, from, to);
    fs.writeFileSync(path.join(directory, name), bytes);
    log(`${asset.name} from ${from}${name === asset.name ? '' : ` as ${name}`} (sha256 ${hash(bytes).slice(0, 12)})`);
  }
  // Each archive signed for this tag; the programs in it keep the signatures they were built with.
  await sign(directory, {archivesOnly: true});
  return fs.readdirSync(directory).sort();
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await carry();
