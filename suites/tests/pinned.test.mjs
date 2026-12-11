// A pinned toolchain piece's release (release/pinned.mjs, ORD-926): the Linux C part, the archives
// an OS in Artifact Keeper, and the pin that names them.
import test from 'node:test';
import assert from 'node:assert/strict';
import {unzipSync} from 'fflate';
import {hash} from '../lib.mjs';
import {resolve} from '../topics.mjs';
import {releasePlan} from '../release/plan.mjs';
import {carries} from '../release.mjs';
import {fileOs, pinText, pinnedArchive, publishPinned} from '../release/pinned.mjs';

const topics = ['ci-c', 'ci-release', 'release-c', 'c-release-linux', 'release-artifact-keeper'];

test('c-release-linux adds a Linux part to a C release, and release-artifact-keeper never carries files on', () => {
  const cfg = resolve({suites: ['c', 'release']}, topics, 'romaine-life/ammon');
  assert.equal(cfg.release.cLinux, true);
  assert.equal(cfg.release.artifactKeeper, true);
  assert.deepEqual(releasePlan(cfg).matrix.include.map(part => [part.id, part.runner]), [['c', 'windows-latest'], ['c-linux', 'ubuntu-latest']]);
  assert.equal(releasePlan(cfg).app, false);
  assert.equal(carries(cfg), false);
  // Without the topic, a C release is the one Windows part, as the world's is.
  const world = resolve({suites: ['c', 'release']}, ['release-c', 'app'], 'ix/ix');
  assert.deepEqual(releasePlan(world).matrix.include.map(part => part.id), ['c']);
  assert.equal(carries(world), true);
});

test('each release file is one OS\'s, or neither\'s', () => {
  assert.deepEqual(['ammon.exe', 'ammon.pdb', 'x.DLL', 'ammon', 'SHA256SUMS', 'LICENSE', 'notes.txt', 'ammon.exe.signature.json'].map(fileOs),
    ['windows', 'windows', 'windows', 'linux', null, null, null, null]);
});

test('an OS\'s archive is one folder of its name, the same bytes each time, its programs executable', () => {
  const files = {'ammon.pdb': Buffer.from('pdb'), 'ammon.exe': Buffer.from('MZ')};
  const one = pinnedArchive({repo: 'ammon', tag: 'v1.0.7', os: 'windows', files});
  const again = pinnedArchive({repo: 'ammon', tag: 'v1.0.7', os: 'windows', files: {'ammon.exe': Buffer.from('MZ'), 'ammon.pdb': Buffer.from('pdb')}});
  assert.equal(one.name, 'ammon-v1.0.7-windows-x86_64');
  assert.equal(one.archive, 'ammon-v1.0.7-windows-x86_64.zip');
  assert.equal(hash(one.data), hash(again.data));
  assert.deepEqual(Object.keys(unzipSync(one.data)).sort(), ['ammon-v1.0.7-windows-x86_64/ammon.exe', 'ammon-v1.0.7-windows-x86_64/ammon.pdb']);
  const linux = pinnedArchive({repo: 'ammon', tag: 'v1.0.7', os: 'linux', files: {ammon: Buffer.from('\x7fELF')}});
  assert.equal(Buffer.from(unzipSync(linux.data)['ammon-v1.0.7-linux-x86_64/ammon']).toString(), '\x7fELF');
  // The Unix mode in the central directory's external attributes: 0755 for the program.
  const central = linux.data.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  assert.equal(linux.data.readUInt32LE(central + 38) >>> 16, 0o100755);
});

test('a published release\'s archives are stored and named by the pin, in toolchain.pin\'s format', async () => {
  const server = 'https://forgejo.test', assets = {'ammon.exe': 'MZ', 'ammon.pdb': 'pdb', ammon: '\x7fELF', SHA256SUMS: 'sums'};
  const fetch = globalThis.fetch, stored = {};
  globalThis.fetch = async (url, options = {}) => {
    const {pathname} = new URL(url);
    assert.equal(options.headers?.Authorization, 'token t');
    if (pathname === '/api/v1/repos/romaine-life/ammon/releases/tags/v1.0.7') return Response.json({assets: Object.keys(assets).map(name => ({name, browser_download_url: `${server}/dl/${name}`}))});
    if (pathname.startsWith('/dl/')) return new Response(assets[pathname.slice(4)]);
    return new Response('', {status: 404});
  };
  try {
    const text = await publishPinned({tag: 'v1.0.7', repository: 'romaine-life/ammon', server, token: 't', put: async (url, data) => { stored[url] = data; return 'stored'; }});
    const base = 'https://artifacts.home.romaine.life/general/snapshots/romaine-life/ammon/v1.0.7';
    assert.deepEqual(Object.keys(stored).sort(), [`${base}/ammon-v1.0.7-linux-x86_64.zip`, `${base}/ammon-v1.0.7-windows-x86_64.zip`]);
    assert.deepEqual(Object.keys(unzipSync(stored[`${base}/ammon-v1.0.7-linux-x86_64.zip`])), ['ammon-v1.0.7-linux-x86_64/ammon']);
    const lines = text.split('\n').filter(line => line && !line.startsWith('#'));
    assert.deepEqual(lines, [
      'windows name ammon-v1.0.7-windows-x86_64', 'windows archive ammon-v1.0.7-windows-x86_64.zip',
      `windows url ${base}/ammon-v1.0.7-windows-x86_64.zip`, `windows sha256 ${hash(stored[`${base}/ammon-v1.0.7-windows-x86_64.zip`])}`,
      'linux name ammon-v1.0.7-linux-x86_64', 'linux archive ammon-v1.0.7-linux-x86_64.zip',
      `linux url ${base}/ammon-v1.0.7-linux-x86_64.zip`, `linux sha256 ${hash(stored[`${base}/ammon-v1.0.7-linux-x86_64.zip`])}`,
    ]);
    // A release missing an OS's program is refused before anything is stored.
    delete assets.ammon;
    await assert.rejects(publishPinned({tag: 'v1.0.7', repository: 'romaine-life/ammon', server, token: 't', put: async () => assert.fail('stored')}), /has no program for linux/);
  } finally { globalThis.fetch = fetch; }
});

test('the pin names only the OSes given', () => {
  assert.equal(pinText({repository: 'o/r', tag: 'v1', pins: {}}), '# o/r v1, its release\'s archives in Artifact Keeper (romaine-life/pipeline-templates suites/release/pinned.mjs).\n');
});
