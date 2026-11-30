import test from 'node:test';
import assert from 'node:assert/strict';
import {consumers, noTakeUp, ownModule, ownRequires, parseGoMod, takenUp} from '../go/modules.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {heldModules} from '../config.mjs';

const goMod = `module github.com/romaine-life/fzt-terminal // the terminal

go 1.25

require github.com/romaine-life/fzt v0.2.1

require (
\tgithub.com/gdamore/tcell/v2 v2.7.0
\t"github.com/romaine-life/fzt-frontend" v0.1.40
\tgithub.com/romaine-life/auth v0.1.9 // indirect
\t// github.com/romaine-life/commented v0.1.0
)

replace github.com/romaine-life/fzt => ../fzt
`;

test("go.mod's module and every require, single-line and block, indirect included", () => {
  assert.deepEqual(parseGoMod(goMod), {module: 'github.com/romaine-life/fzt-terminal', requires: [
    'github.com/romaine-life/fzt', 'github.com/gdamore/tcell/v2', 'github.com/romaine-life/fzt-frontend', 'github.com/romaine-life/auth']});
  assert.deepEqual(ownRequires(goMod), ['github.com/romaine-life/auth', 'github.com/romaine-life/fzt', 'github.com/romaine-life/fzt-frontend']);
});

test('a repository releases the module its root go.mod names under one of our prefixes', () => {
  assert.equal(ownModule(file => file === 'go.mod' ? goMod : null), 'github.com/romaine-life/fzt-terminal');
  assert.equal(ownModule(() => 'module forgejo.romaine.life/romaine-life/guitar-tabs\n'), 'forgejo.romaine.life/romaine-life/guitar-tabs');
  assert.equal(ownModule(() => 'module forgejo.romaine.life/nelsong6/avatars\n'), null);
  assert.equal(ownModule(() => null), null);
});

test("a module's take-up goes to each other fleet repository with the go suite whose go.mod requires it, unless it is no-take-up", async () => {
  const repos = {
    'romaine-life/fzt': {suites: ['go', 'release']},
    'romaine-life/fzt-terminal': {suites: ['go', 'release']},
    'romaine-life/guitar-tabs': {suites: ['go', 'release']},
    'romaine-life/lights': {suites: ['go']},
    'romaine-life/landing-page': {suites: ['web-app']},
    'romaine-life/at-home-tools': {suites: ['go', 'release'], topics: ['no-take-up']},
    'romaine-life/gone': {suites: ['go']},
    'romaine-life/no-mod': {suites: ['go']},
  };
  const mods = {
    'romaine-life/fzt': 'module github.com/romaine-life/fzt\n',
    'romaine-life/fzt-terminal': goMod,
    'romaine-life/at-home-tools': 'module github.com/romaine-life/at-home-tools\n\nrequire github.com/romaine-life/fzt v0.2.0\n',
    'romaine-life/guitar-tabs': 'module forgejo.romaine.life/romaine-life/guitar-tabs\n\nrequire (\n\tgithub.com/romaine-life/fzt v0.2.0 // indirect\n)\n',
    'romaine-life/lights': 'module github.com/romaine-life/lights\n\nrequire github.com/romaine-life/fzt-picker v0.1.0\n',
  };
  const asked = [];
  const saved = globalThis.fetch;
  globalThis.fetch = async url => {
    const {pathname, searchParams} = new URL(url);
    const repo = pathname.match(/^\/api\/v1\/repos\/([^/]+\/[^/]+)/)[1];
    asked.push(repo);
    if (repo === 'romaine-life/gone') return new Response('', {status: 404});
    if (pathname.endsWith(repo)) return new Response(JSON.stringify({default_branch: repo.endsWith('guitar-tabs') ? 'master' : 'main'}));
    assert.ok(pathname.endsWith('/raw/go.mod'));
    assert.equal(searchParams.get('ref'), repo.endsWith('guitar-tabs') ? 'master' : 'main');
    return mods[repo] ? new Response(mods[repo]) : new Response('', {status: 404});
  };
  try {
    assert.deepEqual(await consumers('github.com/romaine-life/fzt', {token: 't', repos, base: 'https://f.example', self: 'romaine-life/fzt'}), [
      {repository: 'romaine-life/fzt-terminal', workflow: 'go/dependencies.yml', branch: 'main'},
      {repository: 'romaine-life/guitar-tabs', workflow: 'go/dependencies.yml', branch: 'master'},
    ]);
    assert.ok(!asked.includes('romaine-life/fzt') && !asked.includes('romaine-life/landing-page') && !asked.includes('romaine-life/at-home-tools'));
  } finally { globalThis.fetch = saved; }
});

test('a take-up takes no held module, and a held module asks no repository about a take-up', async () => {
  const text = 'module github.com/romaine-life/phone\n\nrequire (\n\tgithub.com/romaine-life/at-home-tools v1.0.570\n\tgithub.com/romaine-life/agent-tools v0.0.0-20261129-abc\n\tgithub.com/romaine-life/auth v0.1.9\n)\n';
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'held-')), 'fleet.json');
  fs.writeFileSync(file, JSON.stringify({heldModules: ['github.com/romaine-life/at-home-tools', 'github.com/romaine-life/agent-tools'], repos: {}}));
  const held = heldModules(file);
  assert.ok(held.has('github.com/romaine-life/at-home-tools') && held.has('github.com/romaine-life/agent-tools'), "a fleet file's heldModules");
  assert.equal(heldModules().size, 0, "fleet.json holds nothing now (PIPT-71)");
  assert.deepEqual(ownRequires(text), ['github.com/romaine-life/agent-tools', 'github.com/romaine-life/at-home-tools', 'github.com/romaine-life/auth']);
  assert.deepEqual(takenUp(text, held), ['github.com/romaine-life/auth']);
  assert.deepEqual(takenUp(text, new Set()), ownRequires(text));
  const saved = globalThis.fetch;
  globalThis.fetch = async url => assert.fail(`a held module's release asked ${url}`);
  try {
    assert.deepEqual(await consumers('github.com/romaine-life/at-home-tools', {token: 't', repos: {'romaine-life/phone': {suites: ['go', 'release']}}, base: 'https://f.example', self: 'romaine-life/at-home-tools', held}), []);
  } finally { globalThis.fetch = saved; }
});

test('a no-take-up repository is one whose fleet entry has the topic', () => {
  const repos = {'o/held': {suites: ['go'], topics: ['app', 'no-take-up']}, 'o/open': {suites: ['go'], topics: ['app']}, 'o/bare': {suites: ['go']}};
  assert.equal(noTakeUp('o/held', repos), true);
  assert.equal(noTakeUp('o/open', repos), false);
  assert.equal(noTakeUp('o/bare', repos), false);
  assert.equal(noTakeUp('o/unlisted', repos), false);
});

test('a module named for Forgejo is released, required and taken up like one named for its GitHub mirror (AGT-85)', () => {
  const text = 'module forgejo.romaine.life/romaine-life/netfs\n\nrequire (\n\tforgejo.romaine.life/romaine-life/netclient v0.1.1\n\tgithub.com/romaine-life/auth v0.1.9\n\tforgejo.romaine.life/nelsong6/other v0.1.0\n)\n';
  assert.equal(ownModule(() => text), 'forgejo.romaine.life/romaine-life/netfs');
  assert.deepEqual(ownRequires(text), ['forgejo.romaine.life/romaine-life/netclient', 'github.com/romaine-life/auth']);
  assert.deepEqual(takenUp(text), ['forgejo.romaine.life/romaine-life/netclient', 'github.com/romaine-life/auth']);
});
