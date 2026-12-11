// The files a C world's release ships beside its program and doesn't compile (kb
// world-ships-pinned-files, c-world-outside-code, ORD-895): conpty.dll and OpenConsole.exe, ONNX
// Runtime's DLL and the beat model. Each is a `ship` line of the world's one list (the root's
// release/outside.pin), and Ammon puts it beside the program (romaine-life/ammon#26), which
// c/build.mjs copies into dist. Until Ammon runs ix/ix's own build description, the release reads
// the field from the list directly, so the list stays the one place a pinned file is named.
//
// The check is the release's own, made after the build: each file the list ships on this OS is
// in dist, and its bytes are the pinned archive's member (or the pinned file itself), fetched
// here through Artifact Keeper and checked by the pin's sha256. A file missing, or different from
// what its pin gives, fails the release: nothing ships that isn't the pin's. Ammon installs only the
// libraries a component uses, so a ship line whose library no component uses fails too: a pinned
// file with no user goes from the list.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {hash, kept} from '../lib.mjs';
import {extract} from '../release/archive.mjs';
import {waitingFetch} from '../../actions/waiting-fetch.js';

const osWords = ['windows', 'linux', 'macos'];
const thisOs = (platform = process.platform) => platform === 'win32' ? 'windows' : platform === 'darwin' ? 'macos' : 'linux';
// The archives Ammon unpacks (src/outside.c outside_archive_kind); anything else is the file itself.
const archive = url => /\.(tar\.gz|tgz|tar\.xz|txz|tar\.bz2|tbz2|tar|zip|nupkg)$/i.test(new URL(url).pathname);

// The ship lines of Ammon's pin format for an OS: [{library, url, sha256, member, name}], member
// being the file's path in the archive (under root) or null for a file that is no archive.
export function shippedFiles(text, platform = process.platform) {
  const here = thisOs(platform), libraries = new Map(), ships = [];
  for (const [n, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const words = line.split(/\s+/);
    const [library] = words;
    let at = 1, word = null;
    if (osWords.includes(words[1])) { word = words[1]; at = 2; }
    const field = words[at], value = words.slice(at + 1).join(' ');
    if (!field || !value) throw new Error(`the outside list's line ${n + 1} isn't <library> [os] <field> <value>: ${line}`);
    const pin = libraries.get(library) || {};
    libraries.set(library, pin);
    if (field === 'url' || field === 'sha256' || field === 'root') pin[field] = value;
    else if (field === 'ship' && (!word || word === here)) ships.push({library, file: value});
  }
  return ships.map(({library, file}) => {
    const {url, sha256, root} = libraries.get(library);
    if (!url || !/^[0-9a-f]{64}$/.test(sha256 || '')) throw new Error(`the outside list ships ${file} from ${library}, which has no url and sha256`);
    const member = archive(url) ? (root ? `${root}/${file}` : file) : null;
    return {library, url, sha256, member, name: path.posix.basename(file)};
  });
}

// The pinned download, checked by its sha256 and kept between runs (release-inputs, as the
// release's other downloads are).
async function pinned({url, sha256}) {
  const file = path.join(kept('release-inputs'), sha256);
  if (fs.existsSync(file) && hash(fs.readFileSync(file)) === sha256) return file;
  const response = await waitingFetch(url, {timeout: 120000, redirect: 'error'});
  if (!response.ok) throw new Error(`the shipped file's download ${url}: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (hash(bytes) !== sha256) throw new Error(`the outside list's pin of ${url} has ${sha256}, the download is ${hash(bytes)}`);
  const temp = `${file}.${process.pid}`;
  fs.writeFileSync(temp, bytes);
  try { fs.renameSync(temp, file); } catch (error) { fs.unlinkSync(temp); if (!fs.existsSync(file)) throw error; }
  return file;
}

// Each shipped file is in dist with the bytes its pin gives; returns their names. download is
// pinned() unless a test hands its own.
export async function checkShipped(dist, ships, {download = pinned} = {}) {
  const missing = ships.filter(ship => !fs.existsSync(path.join(dist, ship.name)));
  if (missing.length) throw new Error(`the release has no ${missing.map(ship => `${ship.name} (${ship.library})`).join(', ')}, which the outside list ships beside the program`);
  const temp = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'shipped-'));
  try {
    for (const ship of ships) {
      const file = await download(ship);
      let expected = file;
      if (ship.member) {
        expected = path.join(temp, ship.library, ship.name);
        await extract(file, ship.member, expected);
      }
      const want = hash(fs.readFileSync(expected)), got = hash(fs.readFileSync(path.join(dist, ship.name)));
      if (want !== got) throw new Error(`the release's ${ship.name} is ${got}, but ${ship.library}'s pin gives ${want}${ship.member ? ` (${ship.member})` : ''}`);
    }
  } finally { fs.rmSync(temp, {recursive: true, force: true}); }
  return ships.map(ship => ship.name);
}
