// The house checker (romaine-life/c-checker, ORD-131; kb c-world-zones-and-rules) on a runner: its
// source at the commit pinned here, built by Ammon once per commit and toolchain, and its pinned
// libclang fetched once per runner (`c-checker fetch`, which keeps it and does nothing the next
// time). Both stay in the runner's cache folder (lib.mjs kept), so only a runner's first C job
// pays for them: on 2026-12-08 the LLVM source c-checker compiles against took 5.5 s to fetch and
// 344 s to unpack on nelsonlaptop, and the Windows libclang 30 s and 288 s (c-checker's README).
import fs from 'node:fs';
import path from 'node:path';
import {kept, run} from '../lib.mjs';
import {runAmmon} from './ammon.mjs';

// The c-checker every C job checks with: a commit of romaine-life/c-checker. It moves in a commit
// here. 6f19566 (#39) has every rule recorded so far (the first eleven, STATUS, the prefix from a
// component's ./prefix, OS calls only in ix/platform, no Windows A calls, the licence, the ways
// around ix/platform refused, counter-signed-bitwise, _POSIX_C_SOURCE), allows [[gnu::format]],
// which ix/base's base.h uses, and reads a header with its own commands, so src/*.h's relative
// includes resolve (ORD-177). A header checked alone doesn't fail on static inline helpers only
// its includers use (ix/decl's src/internal.h), and STATIC_STATUS satisfies the status rule
// (ORD-172). The escape-code rule allows ix/language's split_escape in src/words.c, which
// decodes a typed \e (that one site only, ORD-172). An outside library's union, the settings its
// headers read and the callback signatures they fix aren't the world's to shape (ORD-172). The
// build's feature macros (_WIN32_WINNT, WIN32_LEAN_AND_MEAN, _DEFAULT_SOURCE, _GNU_SOURCE) aren't
// defined in source, and only ix/platform and a component with os files declare _GNU_SOURCE, in its
// features file (ORD-191). A forward-declared tag an outside library defines takes no prefix
// (ORD-196, ORD-198). A public header (include/) is parsed with its component's src/ command,
// enumerators take the prefix in either case, and [[gnu::returns_nonnull]] is allowed (ORD-198).
// ix/sessions (sessions_) is on the escape-code list (ORD-257). A header in a folder under
// include/ (ix/sessions' include/sessions/) is parsed with its component's src/ command too, and
// the suite lists it (ORD-282). ix/platform's outside-window doors (platform_outside_*) are
// allowed only at window-shot's and site-login's listed sites, bw-grant's bw.exe and romaine-auth
// calls join platform_run_outsider's list, and a tagged union's accessors in the header that
// declares it read it straight (ix/platform's reactor.h) (ORD-286).
// ix/window (window_) is on the escape-code list, for the escapes its key bindings type (ORD-299).
// phone's adb and ssh calls join platform_run_outsider's list, at src/outside.c's two sites (ORD-303).
// platform_env_snapshot, the whole environment, is refused outside ix/sessions (ORD-329).
// pull-request check's node and npm join platform_run_outsider's list, at src/check.c's two sites (ORD-324).
// romaine-auth's ssh, az, tailscale, sshd and systemctl join it, at five sites (ORD-369). Claude Code
// is started only by ix/claude-call, at src/launch.c's launch_start; at-claude reaches it through
// there, so its outsider-prefix slot is gone (ORD-374). fisch's trainer asks through it too, so its
// trainer_run_claude site is off the list (ORD-374). router-agent's sh -c on the router joins
// platform_run_outsider's list, at src/agent_program.c's router_agent_local (ORD-389). homesvc's
// six join it: its acl drop and argument-list commands (src/apply.c), az for Key Vault and the
// machine account (src/deploy.c, src/opmachine.c), journalctl (src/script_logs.c) and systemctl
// (src/units.c) (ORD-390). fzt-automate's two join it: a quick pick's program (src/popup.c's
// fzta_quick_start) and a command folder's program (src/folders.c's fzta_folder_program) (ORD-429),
// then git (src/git.c's fzta_git) and ollama ps (src/misc.c's fzta_ollama_rows) (ORD-440).
// phone's captured site is adb's alone, its helper's commands going through ix/ssh-world (ORD-501),
// and homesvc's two Key Vault sites go, since it reads Key Vault through its REST API (ORD-512).
// ix/vt (vt_), sessions' terminal-reading code taken out for ix/shell, is on the escape-code list
// (ORD-539). romaine-auth's tailscale site goes, as it speaks to tailscaled's local API (ORD-510).
// The status rule lexes a file from its start, so a // comment holding /* can't hide a STATUS
// (ORD-551). fzt-automate's desktop built-ins reach ix/platform's desktop doors at six functions in
// src/desktop.c: the taskbar's windows, a switch to one, the Start menu's apps (ORD-590). ix/shell's
// src/escape.c reads a person's notation at two functions: a typed \e in echo -e and $'...' becomes
// ESC, and quoting writes ESC back as \E (ORD-662). #38 fills ix/shell's outsider-prefix slot (shell_):
// the programs typed at it start through platform_run_outsider from any of its files (ORD-769).
// #39 lets ix/source's two real-client tests start the real git and forgejo-runner, on loopback
// only, in the test's folder: test/git_test.c and test/runner_test.c (ORD-982).
// c421d3d (main, #41) adds the stdio rule: a world command's streams are ix/platform's, so a
// component reads and writes stdin, stdout and stderr only through it, and its output reaches the
// streams the command was handed (ORD-1015).
export const checkerPin = {repository: 'romaine-life/c-checker', commit: 'c421d3dd2d839ae884b7037e34ef9fc5ae7de7cc'};
const forgejo = 'https://forgejo.romaine.life';
const exe = process.platform === 'win32' ? '.exe' : '';

// c-checker's source at the pin, fetched once per runner. The repository is private: the job's read
// token reads it.
export function checkerSource({pin = checkerPin, token = process.env.PRIVATE_GIT_TOKEN} = {}) {
  const dir = kept(`c/c-checker-source/${pin.commit}`);
  if (fs.existsSync(path.join(dir, 'src', 'main.c'))) return dir;
  const temp = fs.mkdtempSync(`${dir}.fetch-`);
  try {
    const auth = token ? ['-c', `http.extraHeader=Authorization: token ${token}`] : [];
    run('git', ['init', '-q', temp]);
    run('git', [...auth, '-C', temp, 'fetch', '-q', '--depth', '1', `${forgejo}/${pin.repository}.git`, pin.commit]);
    run('git', ['-C', temp, '-c', 'core.autocrlf=false', 'checkout', '-q', 'FETCH_HEAD']);
    fs.rmSync(path.join(temp, '.git'), {recursive: true, force: true});
    fs.rmSync(dir, {recursive: true, force: true});
    try { fs.renameSync(temp, dir); } catch (error) { if (!fs.existsSync(path.join(dir, 'src', 'main.c'))) throw error; }
  } finally { fs.rmSync(temp, {recursive: true, force: true}); }
  return dir;
}

// Where c-checker keeps its libclang: beside the runner's other kept tools, off the system drive.
export const checkerHome = (env = process.env) => env.C_CHECKER_HOME || kept('c-checker');

// c-checker built from its source by Ammon (its README: `ammon . --name c-checker`), the program
// alone, kept per commit and toolchain. Returns {checker, built}.
export async function buildChecker(ammon, source, {env, toolchain, pin = checkerPin}) {
  const out = path.join(kept(`c/c-checker/${pin.commit}/${path.basename(toolchain)}`), `c-checker${exe}`);
  if (fs.existsSync(out)) return {checker: out, built: false};
  const result = await runAmmon(ammon, ['.', '--name', 'c-checker', '--profile', 'release', '--no-tests'], {cwd: source, env});
  if (result.status !== 0) throw new Error(`Ammon couldn't build c-checker ${pin.commit.slice(0, 12)} (exit ${result.status})`);
  const program = path.join(source, 'out', 'release', 'bin', `c-checker${exe}`);
  if (!fs.existsSync(program)) throw new Error(`Ammon built no ${path.relative(source, program)}`);
  const temp = `${out}.${process.pid}${exe}`;
  fs.copyFileSync(program, temp);
  try { fs.renameSync(temp, out); } catch (error) { fs.rmSync(temp, {force: true}); if (!fs.existsSync(out)) throw error; }
  return {checker: out, built: true};
}

// The arguments of a component's check, from its files (repository-relative, forward slashes):
// its public headers (include/ and the folders under it, as ix/sessions' include/sessions/, each
// parsed alone as its src/ is compiled, ORD-197, ORD-282), its own sources and headers, which
// share a unity build, then each test, checked alone.
export function checkerArgs(files) {
  const own = files.filter(file => /^include\/(?:[^/]+\/)*[^/]+\.h$/.test(file) || /^src\/[^/]+\.[ch]$/.test(file)).sort();
  const tests = files.filter(file => /^test\/[^/]+\.c$/.test(file)).sort();
  return [...(own.length || tests.length ? ['--commands', 'out', ...own] : []), ...(tests.length ? ['--alone', ...tests] : [])];
}

// The component's files c-checker reads, from its folder: include/ with the folders under it.
export function componentFiles(root) {
  const list = (dir, deep = false) => fs.existsSync(path.join(root, dir)) ? fs.readdirSync(path.join(root, dir), {withFileTypes: true}).flatMap(entry =>
    entry.isFile() ? [`${dir}/${entry.name}`] : deep && entry.isDirectory() ? list(`${dir}/${entry.name}`, true) : []) : [];
  return [...list('include', true), ...list('src'), ...list('test')];
}
