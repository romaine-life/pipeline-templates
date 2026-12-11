// Settings no topic selects (PIPT-33): what every repository shares, and what a
// repository's own files already say, read the way their tools read them.
import fs from 'node:fs';
import path from 'node:path';
import TOML from '@iarna/toml';
import {tracked} from './lib.mjs';

export const tofuVersion = '1.11.0';
export const requiredDocs = ['README.md'];

// The services a repository's tests start, each the one image every repository's tests use,
// pinned by digest through Artifact Keeper (PIPT-40); its service- topic selects it.
export const serviceImages = {
  postgres: 'artifacts.home.romaine.life/dockerhub/library/postgres:18.6-trixie@sha256:e3d24f6906d0760bf4da0dae872415391ededefad23fd471c47dc53b0ddf3c42',
  manticore: 'artifacts.home.romaine.life/dockerhub/manticoresearch/manticore:29.9.0@sha256:6e32ad69a4a1bf5e596b8b2abd00b7625fc2a146c3877b365a4d4840f5cffd12',
  greenmail: 'artifacts.home.romaine.life/dockerhub/greenmail/standalone:2.1.3@sha256:d6db42a4fc258fec0948b1ae7b579fd06947cc92087c162ec0597972a6c36850',
  // Upstream's Forgejo at our server's version (nelsong6/forgejo's VERSION).
  forgejo: 'artifacts.home.romaine.life/data-forgejo/forgejo/forgejo:17.0.1-rootless@sha256:5ef02fbcf22beef56b8c844952ffad58cfe177b6f98e46e6abb5df90b88dc8d3',
};

// The suites whose tests run with a repository's services: with any service- topic, their Linux
// tests run in check-services, on the job's network with the services started, in
// check-test-linux's place. The C suite's since tuimail's live tests (ORD-550).
export const serviceSuites = ['go', 'rust', 'c'];

// Tools a repository's tests need beyond the runner's image, each selected by a test-tool-<name>
// topic (topics.mjs) and set up before its tests (rust/tools.mjs). On Linux: apt packages of the
// runner's Ubuntu, or a prebuilt package pinned by its path in Artifact Keeper's Ubuntu cache and
// its sha256, unpacked into the job's own temporary folder, with `env` naming the variable that
// points the tests at its `program`. On Windows (`windows: true`): a NuGet package pinned by its
// path in Artifact Keeper's NuGet feed and its sha256, whose `files` (name: member) are unpacked
// into one folder of the job's that `env` names. A Linux `bin` is a program as its release
// publishes it, pinned by its path in Artifact Keeper and its sha256, put in the job's temporary
// folder with `env` naming it. Nothing is built, and nothing is kept.
export const testToolDefs = {
  // hexdump, which brush's bash-comparison cases call to show bytes (ordos/shell, ORD-45).
  hexdump: {apt: ['bsdextrautils']},
  // The bash brush targets: its comparison suite judges every case against BASH_PATH's bash
  // and refuses one older than 5.3 (ordos/shell, ORD-45). Ubuntu 26.04's package (Pre-Depends
  // libc6 >= 2.38; the runner's Ubuntu 24.04 has 2.39): unpacked on Ubuntu 24.04 it runs as
  // 5.3.9(1)-release. The sha256 is the archive index's.
  bash: {version: '5.3.9', deb: 'debian/ubuntu/pool/main/b/bash/bash_5.3-2ubuntu1_amd64.deb', sha256: '82d4aba3490578089d399921bf6444ad848468a23f2cb37262625b28e3615a76', program: 'usr/bin/bash', env: 'BASH_PATH'},
  // The real forgejo-runner, upstream's release (the version nelsong6/forgejo-runner builds), which
  // ix/source's runner tests register and run against ix/source on loopback, never against
  // Forgejo (ORD-982). Upstream publishes Linux builds only. The sha256 is upstream's own
  // (forgejo-runner-13.2.1-linux-amd64.sha256).
  'forgejo-runner': {version: '13.2.1', bin: 'general/code-forgejo/forgejo/runner/releases/download/v13.2.1/forgejo-runner-13.2.1-linux-amd64', sha256: 'bb369fe1ecb50fdc983c0b1d993f19b0920df6e5864511892b3cdbf16d858b34', env: 'SOURCE_FORGEJO_RUNNER'},
  // The ConPTY pair a move on Windows needs beside the world's build, since panes move only on
  // conpty.dll's consoles: ix/entry's move tests put it beside each build they move between
  // (ORD-854). The package ix/ix's release/dependencies.json pins, by the same path and sha256.
  conpty: {
    version: '1.25.261109001',
    windows: true,
    nupkg: 'nuget/nuget/v3/flatcontainer/microsoft.windows.console.conpty/1.25.261109001/microsoft.windows.console.conpty.1.25.261109001.nupkg',
    sha256: '3d77f535df848e44225c2a8912ac844fecb23f3057732b639f3034b587496f09',
    files: {'conpty.dll': 'runtimes/win-x64/native/conpty.dll', 'OpenConsole.exe': 'build/native/runtimes/x64/OpenConsole.exe'},
    env: 'IX_TEST_CONPTY',
  },
};

// The cluster-service smoke test's own containers (cluster-service/smoke.mjs): each pod's network
// holder, its HTTP and TCP probes, and the one that lays out its volumes on the Docker host.
export const smokeHelperImage = 'artifacts.home.romaine.life/dockerhub/library/alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f';

// Every repository's OpenTofu state is <repo>.tfstate in the one state container.
export const tofuBackend = repo => ({
  resource_group_name: 'infra', storage_account_name: 'nelsontofu', container_name: 'tfstate',
  key: `${repo.split('/').pop()}.tfstate`,
});

const firstLine = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/)[0].trim() : '';

// Node's major version: the repository's .nvmrc, else its .node-version, as nvm and
// actions/setup-node read them; else 24. actions/pins.txt pins the exact release per major.
export function nodeVersion(dir = '.') {
  for (const name of ['.nvmrc', '.node-version']) {
    const value = firstLine(path.join(dir, name));
    if (!value) continue;
    const major = value.match(/^v?(\d+)(?:\.\d+){0,2}$/)?.[1];
    if (!major) throw new Error(`${name}: ${value} is not a Node version such as 22`);
    return major;
  }
  return '24';
}

// Python's version: the repository's .python-version, as uv reads it; else 3.12.
export function pythonVersion(dir = '.') {
  const value = firstLine(path.join(dir, '.python-version'));
  if (!value) return '3.12';
  if (!/^3\.\d+(?:\.\d+)?$/.test(value)) throw new Error(`.python-version: ${value} is not a Python version such as 3.13`);
  return value;
}

// The Python projects: the root's pyproject.toml, else each directory holding one.
export function pythonProjects(files = tracked()) {
  const dirs = files.filter(file => path.posix.basename(file) === 'pyproject.toml').map(file => path.posix.dirname(file));
  return dirs.includes('.') || !dirs.length ? ['.'] : [...new Set(dirs)].sort();
}

// The manifest a version-from-manifest release numbers on: the root Cargo.toml's package or
// workspace version, or the one default member's of a workspace that has none; else the root
// CMakeLists.txt; else the root package.json; else the root VERSION, a fork's file naming the
// upstream release it is built on (nelsong6/forgejo's v17.0.1, which numbers v17.0.1.N).
export function releaseManifest(dir = '.') {
  const read = file => fs.existsSync(path.join(dir, file)) ? fs.readFileSync(path.join(dir, file), 'utf8') : undefined;
  const cargo = read('Cargo.toml');
  if (cargo !== undefined) {
    const value = TOML.parse(cargo);
    if (value.package?.version || value.workspace?.package?.version) return 'Cargo.toml';
    const members = value.workspace?.['default-members'] || [];
    if (members.length === 1 && TOML.parse(read(`${members[0]}/Cargo.toml`) || '').package?.version) return `${members[0]}/Cargo.toml`;
    throw new Error('version-from-manifest: Cargo.toml declares no version, and the workspace has no one default member that does');
  }
  if (read('CMakeLists.txt') !== undefined) return 'CMakeLists.txt';
  if (read('package.json') !== undefined) return 'package.json';
  if (read('VERSION') !== undefined) return 'VERSION';
  throw new Error('version-from-manifest: no Cargo.toml, CMakeLists.txt, package.json or VERSION at the root');
}
