// What a push run delivered, said by the job that did the work as its job output `delivered`
// (SO-4, PIPT-94). strip-owner decides a merge's delivery from it and each job's result, never
// by inferring it from which jobs ran ([What a push run delivered](README.md)):
// - `applied`: a tofu apply ran to completion for this commit, with changes or none;
// - `published <tag>`: this run published something at <tag>: a release made public, an image
//   pushed, a site deployed;
// - `drafted <tag>`: this run made release <tag> as a complete draft or one awaiting a part, which
//   another run publishes (a landing's batch deliver.yml, or an external part's callback run).
// - `none`: this run decided it has nothing to deliver for this commit, said by the job that
//   decided it (a suite's scope, or the release's reserve on a rerun of a published release).
// Every push run of a suite that can deliver reports exactly one of these (the drafted and
// published of a release's callback run included), so a run that reports none at all is a
// workflow that never delivers, never a skipped delivery. A job that delivers nothing else
// leaves it unset (the runner reports it empty), and a job that fails reports no outputs at
// all: the runner sends a job's outputs only when it succeeded. The step that sets it is the
// job's last that can fail, so it runs only once the work, or the decision, has.
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {output} from './lib.mjs';

export const kinds = ['applied', 'published', 'drafted', 'none'];

// The value, checked: a kind, and for published and drafted the version it delivered.
export function delivered(kind, tag = '') {
  if (!kinds.includes(kind)) throw new Error(`delivered is one of ${kinds.join(', ')}, not ${JSON.stringify(kind)}`);
  if (kind === 'applied' || kind === 'none') {
    if (tag) throw new Error(`${kind} names no version`);
    return kind;
  }
  if (!/^[\w.+-]+$/.test(tag)) throw new Error(`${kind} needs the version it delivered, not ${JSON.stringify(tag)}`);
  return `${kind} ${tag}`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const value = delivered(process.argv[2], process.env.VERSION || '');
  // The log line says it too, for whoever reads the run rather than its outputs.
  if (process.env.GITHUB_OUTPUT) console.log(`delivered=${value}`);
  output('delivered', value);
}
