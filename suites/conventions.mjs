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
};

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

// The folders holding a file of this name, as a project: '.' for the root's.
const projectsOf = (name, files) => [...new Set(files.filter(file => path.posix.basename(file) === name).map(file => path.posix.dirname(file)))].sort();

// Godot projects: each folder holding a project.godot (godot/check.mjs).
export const godotProjects = (files = tracked()) => projectsOf('project.godot', files);

// The Godot minor a project is made in, from its project.godot's config/features, which the
// editor writes ("4.5"); the suite runs that minor's pinned patch (tools.mjs).
export function godotMinor(text, where = 'project.godot') {
  const features = text.match(/^config\/features\s*=\s*PackedStringArray\(([^)]*)\)/m)?.[1];
  const minor = features?.match(/"(\d+\.\d+)"/)?.[1];
  if (!minor) throw new Error(`${where}: config/features names no Godot version such as "4.5"`);
  return minor;
}

// PlatformIO projects: each folder holding a platformio.ini (platformio/build.mjs).
export const platformioProjects = (files = tracked()) => projectsOf('platformio.ini', files);
