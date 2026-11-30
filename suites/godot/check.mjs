// The godot suite's check (PIPT-87), for each Godot project, a folder holding a project.godot
// (conventions.mjs), in the Godot minor its project.godot names at the patch tools.mjs pins:
// the editor imports it, a scene of the suite's loads every GDScript with the project's
// autoloads, each scene in its verify/ folder runs and must quit with 0, and its main scene
// starts without a display. Any ERROR or SCRIPT ERROR line Godot prints fails the check.
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {suites, templates, tracked} from '../lib.mjs';
import {godotMinor, godotProjects} from '../conventions.mjs';
import {godot as pins, tool} from '../tools.mjs';

const errorLine = /(?:^|\s)(?:SCRIPT ERROR|ERROR):/;
// No run of a check waits this long; one that does is stuck.
const limit = 10 * 60 * 1000;
// Where the suite's own scene goes in a project while it runs: a hidden folder, which the
// editor doesn't import and the script scene skips.
const own = '.ci-godot';

const inside = (dir, folder) => { const relative = path.relative(path.resolve(dir), folder); return relative && !relative.startsWith('..') && !path.isAbsolute(relative); };

// The first line of Godot's output that reports an error.
export const failure = output => output.split(/\r?\n/).find(line => errorLine.test(line))?.trim();

// The pinned editor for a project's minor.
export async function editor(dir) {
  const file = path.posix.join(dir, 'project.godot');
  const minor = godotMinor(fs.readFileSync(file, 'utf8'), file);
  if (!pins[minor]) throw new Error(`${file}: Godot ${minor} has no pin in pipeline-templates suites/tools.mjs (godot): add that minor's newest patch`);
  const executable = await tool('godot', pins[minor]);
  if (process.platform !== 'win32') fs.chmodSync(executable, 0o755);
  return executable;
}

function godot(executable, dir, args, what) {
  console.log(`\n== ${what}: godot --headless --path ${dir} ${args.join(' ')}`);
  const result = spawnSync(executable, ['--headless', '--path', dir, ...args], {encoding: 'utf8', maxBuffer: 1 << 28, timeout: limit});
  const output = `${result.stdout || ''}${result.stderr || ''}`;
  process.stdout.write(output);
  if (result.error) throw new Error(`${what}: ${result.error.code === 'ETIMEDOUT' ? `still running after ${limit / 60000} minutes` : result.error.message}`);
  if (result.status !== 0) throw new Error(`${what}: Godot exited ${result.status ?? result.signal}`);
  const line = failure(output);
  if (line) throw new Error(`${what}: ${line}`);
}

export async function check(files = tracked()) {
  const projects = godotProjects(files);
  if (!projects.length) throw new Error('the godot suite runs on a repository with a project.godot, and this one has none');
  for (const dir of projects) {
    // The editor imports every folder of a project but one holding a .gdignore: the suites'
    // checkout inside the repository in CI (_ci) isn't the project's.
    if (inside(dir, templates) && !fs.existsSync(path.join(templates, '.gdignore'))) fs.writeFileSync(path.join(templates, '.gdignore'), '');
    const executable = await editor(dir);
    godot(executable, dir, ['--import'], `${dir}: import`);
    const scene = path.join(dir, own);
    fs.rmSync(scene, {recursive: true, force: true});
    fs.mkdirSync(scene);
    try {
      fs.copyFileSync(path.join(suites, 'godot', 'scripts.gd'), path.join(scene, 'scripts.gd'));
      fs.writeFileSync(path.join(scene, 'scripts.tscn'), `[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://${own}/scripts.gd" id="1"]\n\n[node name="Scripts" type="Node"]\nscript = ExtResource("1")\n`);
      godot(executable, dir, [`res://${own}/scripts.tscn`], `${dir}: every GDScript loads`);
    } finally { fs.rmSync(scene, {recursive: true, force: true}); }
    const prefix = dir === '.' ? '' : `${dir}/`;
    for (const file of files.filter(file => file.startsWith(`${prefix}verify/`) && /^[^/]+\.tscn$/.test(file.slice(`${prefix}verify/`.length)))) {
      godot(executable, dir, [`res://${file.slice(prefix.length)}`], `${dir}: ${file.slice(prefix.length)}`);
    }
    if (/^run\/main_scene\s*=/m.test(fs.readFileSync(path.join(dir, 'project.godot'), 'utf8'))) godot(executable, dir, ['--quit-after', '3'], `${dir}: the main scene starts`);
    else console.log(`\n${dir}: project.godot names no main scene to start`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await check();
