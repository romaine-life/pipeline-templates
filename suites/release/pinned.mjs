// A toolchain piece pinned by its users rather than installed as the newest release (ORD-926,
// romaine-life/ammon; kb ci-test-tools-prebuilt-and-guarded): a repository with the
// release-artifact-keeper topic. Once its release is published, its programs go to Artifact
// Keeper's hosted snapshots repository, one archive an OS, each written once, and the run prints
// the pin that names them. Whoever needs that exact release pins it (ix/ix's release/ammon.pin), and
// nothing installs a newer one by itself: the repository carries no `app` topic.
//
// An OS's archive is <repo>-<tag>-<os>-x86_64.zip, holding one folder of that name with the
// release's files for that OS: on Windows its .exe, .pdb and .dll files, on Linux its files without
// an extension (the programs), a name in capitals (SHA256SUMS, LICENSE) aside. The zip is made
// the same, byte for byte, whenever it is made (a fixed time, Unix modes, programs executable), so
// a rerun of the release stores nothing new.
//
// The pin is toolchain.pin's format (romaine-life/ammon's README, "Which Ammon"): `<os> <field>
// <value>`, a name, archive, url and sha256 for each OS.
import {zipSync} from 'fflate';
import {hash, request} from '../lib.mjs';
import {snapshots} from '../layout.mjs';
import {store} from './snapshots.mjs';
import {waitingFetch} from '../../actions/waiting-fetch.js';

export const pinnedOses = ['windows', 'linux'];
const arch = 'x86_64';

// The OS a release file is for, or null when it is neither's (a checksum list, a notice).
export function fileOs(name) {
  if (/\.(exe|pdb|dll)$/i.test(name)) return 'windows';
  // A name in capitals is the release's own (SHA256SUMS) or a notice (LICENSE), not a program.
  if (!name.includes('.') && name !== name.toUpperCase()) return 'linux';
  return null;
}

// The archive for an OS: {name, archive, data}, from {file name: bytes}.
export function pinnedArchive({repo, tag, os, files}) {
  const name = `${repo}-${tag}-${os}-${arch}`, entries = {};
  for (const [file, data] of Object.entries(files).sort(([a], [b]) => a.localeCompare(b))) {
    const program = os === 'linux' || /\.exe$/i.test(file);
    entries[`${name}/${file}`] = [data, {os: 3, attrs: (program ? 0o100755 : 0o100644) << 16, mtime: new Date(2000, 0, 1)}];
  }
  return {name, archive: `${name}.zip`, data: Buffer.from(zipSync(entries))};
}

// The pin's text for the archives stored, by OS.
export function pinText({repository, tag, pins}) {
  const lines = [`# ${repository} ${tag}, its release's archives in Artifact Keeper (romaine-life/pipeline-templates suites/release/pinned.mjs).`];
  for (const os of pinnedOses) {
    const pin = pins[os];
    if (!pin) continue;
    lines.push('', ...['name', 'archive', 'url', 'sha256'].map(field => `${os} ${field} ${pin[field]}`));
  }
  return `${lines.join('\n')}\n`;
}

async function download(url, token) {
  const response = await waitingFetch(url, {headers: {Authorization: `token ${token}`}, timeout: 300000});
  if (!response.ok) throw new Error(`downloading ${new URL(url).pathname}: HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

// A published release's archives, to Artifact Keeper (release.mjs dispatch). Returns the pin text.
export async function publishPinned({tag = process.env.VERSION, repository, server = process.env.GITHUB_SERVER_URL || 'https://forgejo.romaine.life',
  token = process.env.DISPATCH_TOKEN || process.env.TOKEN, put = store, signIn} = {}) {
  if (!token) throw new Error('reading the release assets needs TOKEN or DISPATCH_TOKEN');
  const release = await request(`${server}/api/v1/repos/${repository}/releases/tags/${encodeURIComponent(tag)}`, {token});
  const byOs = Object.fromEntries(pinnedOses.map(os => [os, {}]));
  for (const asset of release.assets || []) {
    const os = fileOs(asset.name);
    if (os) byOs[os][asset.name] = await download(asset.browser_download_url, token);
  }
  if (!Object.keys(byOs.windows).length || !Object.keys(byOs.linux).length) throw new Error(`${repository} ${tag} has no program for ${pinnedOses.filter(os => !Object.keys(byOs[os]).length).join(' or ')}: a pinned release ships both (its Linux part is the c-release-linux topic)`);
  const pins = {};
  for (const os of pinnedOses) {
    const {name, archive, data} = pinnedArchive({repo: repository.split('/')[1], tag, os, files: byOs[os]});
    const url = `${snapshots}/${repository}/${tag}/${archive}`;
    console.log(`${url}: ${await put(url, data, {signIn})}`);
    pins[os] = {name, archive, url, sha256: hash(data)};
  }
  return pinText({repository, tag, pins});
}
