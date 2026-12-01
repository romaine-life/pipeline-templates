import test from 'node:test';
import assert from 'node:assert/strict';
import {consumers, noTakeUp, ownModule, ownRequires, parseGoMod} from '../go/modules.mjs';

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

// Forgejo's search, as ownedRepositories reads it: each repository with its topics.
const owned = (name, topics, more = {}) => ({full_name: name, owner: {login: name.split('/')[0]}, topics, default_branch: 'main', ...more});

test("a module's take-up goes to each other live repository with the go suite whose go.mod requires it, unless it is no-take-up", async () => {
  const repos = [
    owned('romaine-life/fzt', ['ci-go', 'ci-release']),
    owned('romaine-life/fzt-terminal', ['ci-go', 'ci-release', 'app']),
    owned('romaine-life/guitar-tabs', ['ci-go', 'ci-release'], {default_branch: 'master'}),
    owned('romaine-life/lights', ['ci-go']),
    owned('romaine-life/landing-page', ['ci-web-app']),
    owned('romaine-life/at-home-tools', ['ci-go', 'ci-release', 'no-take-up']),
    owned('romaine-life/retired', ['ci-go'], {archived: true}),
    owned('romaine-life/fresh', ['ci-go'], {empty: true}),
    owned('romaine-life/mirror', ['ci-go'], {mirror: true}),
    owned('someone/else', ['ci-go']),
    owned('romaine-life/no-mod', ['ci-go']),
  ];
  const mods = {
    'romaine-life/fzt': 'module github.com/romaine-life/fzt\n',
    'romaine-life/fzt-terminal': goMod,
    'romaine-life/at-home-tools': 'module github.com/romaine-life/at-home-tools\n\nrequire github.com/romaine-life/fzt v0.2.0\n',
    'romaine-life/guitar-tabs': 'module forgejo.romaine.life/romaine-life/guitar-tabs\n\nrequire (\n\tgithub.com/romaine-life/fzt v0.2.0 // indirect\n)\n',
    'romaine-life/lights': 'module github.com/romaine-life/lights\n\nrequire github.com/romaine-life/fzt-picker v0.1.0\n',
  };
  for (const name of ['romaine-life/retired', 'romaine-life/fresh', 'romaine-life/mirror', 'someone/else']) mods[name] = mods['romaine-life/fzt-terminal'];
  const asked = [];
  const saved = globalThis.fetch;
  globalThis.fetch = async url => {
    const {pathname, searchParams} = new URL(url);
    if (pathname === '/api/v1/repos/search') return Response.json({data: searchParams.get('page') === '1' ? repos : []});
    const repo = pathname.match(/^\/api\/v1\/repos\/([^/]+\/[^/]+)/)[1];
    asked.push(repo);
    assert.ok(pathname.endsWith('/raw/go.mod'));
    assert.equal(searchParams.get('ref'), repo.endsWith('guitar-tabs') ? 'master' : 'main');
    return mods[repo] ? new Response(mods[repo]) : new Response('', {status: 404});
  };
  try {
    assert.deepEqual(await consumers('github.com/romaine-life/fzt', {token: 't', base: 'https://f.example', self: 'romaine-life/fzt'}), [
      {repository: 'romaine-life/fzt-terminal', workflow: 'go/dependencies.yml', branch: 'main'},
      {repository: 'romaine-life/guitar-tabs', workflow: 'go/dependencies.yml', branch: 'master'},
    ]);
    assert.deepEqual(asked.sort(), ['romaine-life/fzt-terminal', 'romaine-life/guitar-tabs', 'romaine-life/lights', 'romaine-life/no-mod']);
  } finally { globalThis.fetch = saved; }
});

test('a no-take-up repository is one that carries the topic', () => {
  assert.equal(noTakeUp(['ci-go', 'app', 'no-take-up']), true);
  assert.equal(noTakeUp(['ci-go', 'app']), false);
  assert.equal(noTakeUp([]), false);
  const saved = process.env.CI_TOPICS;
  try {
    process.env.CI_TOPICS = '["ci-go","no-take-up"]';
    assert.equal(noTakeUp(), true, 'the running repository: its topics as the suite action read them');
  } finally { if (saved === undefined) delete process.env.CI_TOPICS; else process.env.CI_TOPICS = saved; }
});

test('a module named for Forgejo is released, required and taken up like one named for its GitHub mirror (AGT-85)', () => {
  const text = 'module forgejo.romaine.life/romaine-life/netfs\n\nrequire (\n\tforgejo.romaine.life/romaine-life/netclient v0.1.1\n\tgithub.com/romaine-life/auth v0.1.9\n\tforgejo.romaine.life/nelsong6/other v0.1.0\n)\n';
  assert.equal(ownModule(() => text), 'forgejo.romaine.life/romaine-life/netfs');
  assert.deepEqual(ownRequires(text), ['forgejo.romaine.life/romaine-life/netclient', 'github.com/romaine-life/auth']);
});
