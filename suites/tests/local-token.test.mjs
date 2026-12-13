import test from 'node:test';
import assert from 'node:assert/strict';
import {localToken} from '../topics.mjs';

// A local check reads Forgejo with the token pull-request check signs for the PC, and without it
// stops: it never takes what git's credential helper holds, which is Nelson's own sign-in (PR-8).
test('a local check reads Forgejo with the signed token only', () => {
  assert.equal(localToken('forgejo.romaine.life', {FORGEJO_TOKEN: 'signed'}), 'signed');
  assert.throws(() => localToken('forgejo.romaine.life', {}), /pull-request check.*forgejo-repo-read/);
});
