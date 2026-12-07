// cargo's runner in a world members' test run (side-by-side.mjs, PIPT-137): cargo calls it with
// each test program and its arguments, in the program's package folder and with the environment
// cargo gives a test, one program after another. A test program from the run's build folders
// (CI_TEST_UNDER) isn't run here: it is written to the run's queue (CI_TEST_QUEUE), as cargo would
// have run it, and reported passed to cargo at once, so cargo goes straight on to the next; the
// queue's programs are run side by side and judged there. Anything else (rustdoc's doc tests, each
// built in a folder of its own and gone when rustdoc ends) is run here as cargo would, its status
// returned.
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';

const [program, ...args] = process.argv.slice(2);
const under = (() => { try { return JSON.parse(process.env.CI_TEST_UNDER || '[]'); } catch { return []; } })();
const inside = dir => {
  const rel = path.relative(path.resolve(dir), path.resolve(program));
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
};
if (process.env.CI_TEST_QUEUE && under.some(inside)) {
  fs.appendFileSync(process.env.CI_TEST_QUEUE, `${JSON.stringify({program: path.resolve(program), args, cwd: process.cwd(), env: process.env})}\n`);
  process.exit(0);
}
const result = spawnSync(program, args, {stdio: 'inherit'});
if (result.error) { console.error(`${program}: ${result.error.message}`); process.exit(101); }
process.exit(result.status ?? 101);
