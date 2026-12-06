// The release suite's manifest check itself (manifest-check, built from its source on the
// at-app crate's tag), on the runner it runs on (pipeline-templates' CI, manifest-check-linux):
// the four manifests whose releases published on 2026-11-29 and then failed to install on
// every PC fail with the error the install gave, and their fixes pass (PIPT-72).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {checkManifest} from '../release/manifest.mjs';

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'manifests');
const refusals = {
  'browser-test': 'at-app.json: app browser-test: log "%LOCALAPPDATA%\\browser-test\\browser-test.log": a path from {current} or a %VAR%, inside it',
  'owner-guard': "at-app.json: invalid character 'o' in string escape code",
  'log-ship': "at-app.json: invalid character 'l' in string escape code",
  'event-logs': "at-app.json: invalid character '.' in string escape code",
};
assert.deepEqual(fs.readdirSync(fixtures).sort(), Object.keys(refusals).sort());
for (const [app, refusal] of Object.entries(refusals)) {
  const repository = `romaine-life/${app}`;
  const refused = await checkManifest({file: path.join(fixtures, app, 'refused.json'), repository});
  assert.deepEqual(refused, {ok: false, message: refusal}, app);
  console.log(`${app}, as released: ${refused.message}`);
  const fixed = await checkManifest({file: path.join(fixtures, app, 'fixed.json'), repository});
  assert.ok(fixed.ok && /^romaine-life\/[\w-]+: at-app\.json reads as at-update installs it:/.test(fixed.message), `${app} fixed: ${fixed.message}`);
  console.log(`${app}, fixed: ${fixed.message}`);
}

// at-app.toml (AU-11) reads by the same rules, naming its file, and the retired pin is refused
// as any unknown field is.
const os = await import('node:os');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manifest-live-'));
try {
  const toml = path.join(dir, 'at-app.toml');
  const app = "schema = 1\n[apps.tool]\nentry = 'tool.exe'\nassets = { 'tool.exe' = 'tool.exe' }\n";
  fs.writeFileSync(toml, app);
  const read = await checkManifest({file: toml, repository: 'romaine-life/tool'});
  assert.deepEqual(read, {ok: true, message: 'romaine-life/tool: at-app.toml reads as at-update installs it: tool'});
  console.log(`at-app.toml: ${read.message}`);
  fs.writeFileSync(toml, `${app}pin = 'v1'\n`);
  const pinned = await checkManifest({file: toml, repository: 'romaine-life/tool'});
  assert.deepEqual(pinned, {ok: false, message: 'at-app.toml: unknown field "pin"'});
  console.log(`at-app.toml with pin: ${pinned.message}`);
} finally {
  fs.rmSync(dir, {recursive: true, force: true});
}
