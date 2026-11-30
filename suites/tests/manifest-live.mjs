// The release suite's manifest check against the pinned at-update itself, on the runner it
// runs on (pipeline-templates' CI, manifest-check-linux): the four manifests whose releases
// published on 2026-11-29 and then failed to install on every PC fail with the error the
// install gave, and their fixes pass (PIPT-72). Downloads at-update with FORGEJO_TOKEN, or a
// home PC's sign-in.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {checkManifest} from '../release/manifest.mjs';

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'manifests');
const refusals = {
  'browser-test': 'at-update manifest check: at-app.json: app browser-test: log "%LOCALAPPDATA%\\browser-test\\browser-test.log": a path from {current} or a %VAR%, inside it',
  'owner-guard': "at-update manifest check: at-app.json: invalid character 'o' in string escape code",
  'log-ship': "at-update manifest check: at-app.json: invalid character 'l' in string escape code",
  'event-logs': "at-update manifest check: at-app.json: invalid character '.' in string escape code",
};
assert.deepEqual(fs.readdirSync(fixtures).sort(), Object.keys(refusals).sort());
for (const [app, refusal] of Object.entries(refusals)) {
  const repository = `romaine-life/${app}`;
  const refused = await checkManifest({file: path.join(fixtures, app, 'refused.json'), repository});
  assert.deepEqual(refused, {ok: false, message: refusal}, app);
  console.log(`${app}, as released: ${refused.message}`);
  const fixed = await checkManifest({file: path.join(fixtures, app, 'fixed.json'), repository});
  assert.ok(fixed.ok && /^romaine-life\/[\w-]+: at-app\.json reads as at-update v[\d.]+ installs it: /.test(fixed.message), `${app} fixed: ${fixed.message}`);
  console.log(`${app}, fixed: ${fixed.message}`);
}
