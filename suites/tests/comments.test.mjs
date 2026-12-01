import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {code, commentOnly, quiet, changedFor} from '../comments.mjs';
import {inputs, readsComments, relevant} from '../input-patterns.mjs';

const same = (file, before, after) => commentOnly(file, Buffer.from(before), Buffer.from(after));
// Each case: a file, its text, a comment-only edit of it, and edits that change its code (a
// comment marker inside a string, a comment a tool reads, the code around a comment).
const cases = {
  'src/args.rs': ['/// How it ended, which its exit code tells the caller (AGT-74).\n#[derive(Debug)]\npub enum Consent { Yes } // trailing\nfn f<\'a>(s: &\'a str) -> char { let c = \'"\'; let r = r#"/* not */"#; c }\n',
    '/// How it ended, which its exit code tells the caller. Nothing calls it today:\n/// it was built for the approval picker (AGT-74).\n#[derive(Debug)]\npub enum Consent { Yes } // changed\nfn f<\'a>(s: &\'a str) -> char { let c = \'"\'; let r = r#"/* not */"#; c }\n',
    ['/// How it ended.\n#[derive(Debug)]\npub enum Consent { No } // trailing\nfn f<\'a>(s: &\'a str) -> char { let c = \'"\'; let r = r#"/* not */"#; c }\n',
      '#[derive(Debug)]\npub enum Consent { Yes } // trailing\nfn f<\'a>(s: &\'a str) -> char { let c = \'"\'; let r = r#"/* not */"#; c }\n',
      '/// How it ended, which its exit code tells the caller (AGT-74).\n#[derive(Debug)]\npub enum Consent { Yes } // trailing\nfn f<\'a>(s: &\'a str) -> char { let c = \'"\'; let r = r#"/* now */"#; c }\n']],
  'lib.rs': ['/// Adds.\n///\n/// ```\n/// assert_eq!(add(1, 1), 2);\n/// ```\npub fn add(a: u8, b: u8) -> u8 { a + b }\n', '/// Adds.\n///\n/// ```\n/// assert_eq!(add(1, 1), 2);\n/// ```\npub fn add(a: u8, b: u8) -> u8 { a + b } /* sum */\n',
    ['/// Adds.\n///\n/// ```\n/// assert_eq!(add(1, 1), 3);\n/// ```\npub fn add(a: u8, b: u8) -> u8 { a + b }\n']],
  'main.go': ['package main\n\n//go:embed x.txt\nvar x string\n\n// main runs.\nfunc main() { s := "// no"; r := `/* raw */`; _ = s + r } /* end */\n',
    'package main\n\n//go:embed x.txt\nvar x string\n\n// main runs it all.\nfunc main() { s := "// no"; r := `/* raw */`; _ = s + r }\n',
    ['package main\n\n//go:embed y.txt\nvar x string\n\n// main runs.\nfunc main() { s := "// no"; r := `/* raw */`; _ = s + r } /* end */\n',
      'package main\n\n//go:embed x.txt\nvar x string\n\n// main runs.\nfunc main() { s := "// on"; r := `/* raw */`; _ = s + r } /* end */\n',
      'package main\n\n//go:embed x.txt\nvar x string\n\n// main runs.\nfunc main() { s := "// no"\n r := `/* raw */`; _ = s + r } /* end */\n']],
  // JSX's text is text, a // in it included; a comment in braces is a comment.
  'web/view.tsx': ['export const V = () => <a href="x">{/* link */}http://x // y</a>; // view\n', 'export const V = () => <a href="x">{/* the link */}http://x // y</a>;\n',
    ['export const V = () => <a href="x">{/* link */}http://x // z</a>; // view\n', 'export const V = () => <a href="y">{/* link */}http://x // y</a>; // view\n']],
  'page.js': ['/** @param {string} a */\nrender(<p>// text</p>); // go\n', '/** @param {string} a */\nrender(<p>// text</p>);\n',
    ['/** @param {number} a */\nrender(<p>// text</p>); // go\n', '/** @param {string} a */\nrender(<p>// texts</p>); // go\n']],
  'src/app.ts': ['// app\nconst re = /\\/\\*x/g; const t = `a ${b /* in */} // c`; const d = a / 2 / 3; // half\nexport {re, t, d};\n',
    '// the app\nconst re = /\\/\\*x/g; const t = `a ${b /* in */} // c`; const d = a / 2 / 3;\nexport {re, t, d};\n',
    ['/** @deprecated */\nconst re = /\\/\\*x/g; const t = `a ${b /* in */} // c`; const d = a / 2 / 3; // half\nexport {re, t, d};\n',
      '// @ts-nocheck\nconst re = /\\/\\*x/g; const t = `a ${b /* in */} // c`; const d = a / 2 / 3; // half\nexport {re, t, d};\n',
      '// app\nconst re = /\\/\\*x/g; const t = `a ${b /* in */} // d`; const d = a / 2 / 3; // half\nexport {re, t, d};\n']],
  'Program.cs': ['/// <summary>Runs.</summary>\nclass P { string a = "// no"; string b = @"c:\\x"" /* */"; string c = $"{d["k"]} // x"; } // end\n',
    '/// <summary>Runs it.</summary>\nclass P { string a = "// no"; string b = @"c:\\x"" /* */"; string c = $"{d["k"]} // x"; }\n',
    ['/// <summary>Runs.</summary>\nclass P { string a = "// no"; string b = @"c:\\x"" /* */"; string c = $"{d["k"]} // y"; } // end\n']],
  'tool.py': ['#!/usr/bin/env python3\nimport os  # the os\nif x:\n    y = f"{d["#"]} # not"  # note\n    z = """\n# kept\n"""\n',
    '#!/usr/bin/env python3\nimport os\nif x:\n    # why\n    y = f"{d["#"]} # not"\n    z = """\n# kept\n"""\n',
    ['#!/usr/bin/env python3\nimport os  # the os\nif x:\n    y = f"{d["#"]} # now"  # note\n    z = """\n# kept\n"""\n',
      '#!/usr/bin/env python3\nimport os  # the os\nif x:\n    y = f"{d["#"]} # not"  # note\nz = """\n# kept\n"""\n',
      '#!/usr/bin/env python3\nimport os  # type: ignore\nif x:\n    y = f"{d["#"]} # not"  # note\n    z = """\n# kept\n"""\n']],
  'run.sh': ['#!/bin/sh\n# setup\necho "a # b" \'c # d\' $# ${#x} e#f # note\ncat <<EOF\n# body\nEOF\n',
    '#!/bin/sh\necho "a # b" \'c # d\' $# ${#x} e#f\ncat <<EOF\n# body\nEOF\n',
    ['#!/bin/sh\n# setup\necho "a # b" \'c # d\' $# ${#x} e#g # note\ncat <<EOF\n# body\nEOF\n',
      '#!/bin/sh\n# setup\necho "a # b" \'c # d\' $# ${#x} e#f # note\ncat <<EOF\n# bodies\nEOF\n']],
  'commands/run.ps1': ['#requires -Version 7\n<# help #>\n$a = "x # y $(f "#") z" # note\n$b = @\'\n# here\n\'@\nWrite-Output `#not\n',
    '#requires -Version 7\n<# more help\n #>\n$a = "x # y $(f "#") z"\n$b = @\'\n# here\n\'@\nWrite-Output `#not\n',
    ['#requires -Version 5\n<# help #>\n$a = "x # y $(f "#") z" # note\n$b = @\'\n# here\n\'@\nWrite-Output `#not\n',
      '#requires -Version 7\n<# help #>\n$a = "x # y $(f "#") z" # note\n$b = @\'\n# there\n\'@\nWrite-Output `#not\n',
      '#requires -Version 7\n<# help #>\n$a = "x # y $(f "#") z" # note\n$b = @\'\n# here\n\'@\nWrite-Output `#now\n']],
  // A line comment ending in a backslash takes the next line with it.
  'native/x.c': ['/* lib */\nint a = 1\'000; // n\nint b;\nconst char *s = "// no", *r = R"x(/* raw */)x";\n', 'int a = 1\'000;\nint b;\nconst char *s = "// no", *r = R"x(/* raw */)x"; /* c */\n',
    ['/* lib */\nint a = 1\'000; // n \\\nint b;\nconst char *s = "// no", *r = R"x(/* raw */)x";\n', '/* lib */\nint a = 1\'000; // n\nint b;\nconst char *s = "// no", *r = R"x(/* row */)x";\n']],
  'Cargo.toml': ['[package] # pkg\nname = "x" # n\nv = """\n# kept\n"""\n', '[package]\n# the name\nname = "x"\nv = """\n# kept\n"""\n', ['[package] # pkg\nname = "y" # n\nv = """\n# kept\n"""\n', '[package] # pkg\nname = "x" # n\nv = """\n# kepts\n"""\n']],
  'script.lua': ['-- top\nlocal s = "-- no" --[[ block ]] local t = [[ -- kept ]]\n', '--[==[ new ]==]\nlocal s = "-- no" local t = [[ -- kept ]]\n', ['-- top\nlocal s = "-- on" --[[ block ]] local t = [[ -- kept ]]\n']],
  'Dockerfile': ['# syntax=docker/dockerfile:1\nFROM scratch\n# copy it\nCOPY a /a\n', '# syntax=docker/dockerfile:1\nFROM scratch\nCOPY a /a\n# done\n', ['# syntax=docker/dockerfile:1.7\nFROM scratch\n# copy it\nCOPY a /a\n', '# syntax=docker/dockerfile:1\nFROM scratch\n# copy it\nCOPY b /a\n']],
  '.forgejo/workflows/ci.yml': ['on: push # when\njobs:\n  a:\n    # the job\n    run: |\n      echo hi # in the script\n', 'on: push\njobs:\n  a:\n    run: |\n      echo hi # in the script\n',
    ['on: push # when\njobs:\n  a:\n    # the job\n    run: |\n      echo hi # in a script\n', 'on: push # when\njobs:\n  a:\n  # the job\n  run: |\n      echo hi # in the script\n']],
  'site.css': ['/* theme */\na { content: "/* no */"; } /*! keep */\n', 'a { content: "/* no */"; } /*! keep */ /* end */\n', ['/* theme */\na { content: "/* no */"; } /*! kept */\n']],
  'CMakeLists.txt': ['# build\nproject(x) #[[ block ]]\nset(A "# no")\n', 'project(x)\nset(A "# no") # a\n', ['# build\nproject(y) #[[ block ]]\nset(A "# no")\n']]
};

test('a change that edits only comments has the same code, in every language read here', () => {
  for (const [file, [before, quietEdit, loud]] of Object.entries(cases)) {
    assert.notEqual(code(file, Buffer.from(before)), null, `${file} is read`);
    assert.ok(same(file, before, quietEdit), `${file}: a comment edit is quiet`);
    for (const edit of loud) assert.equal(same(file, before, edit), false, `${file}: ${JSON.stringify(edit)} changes code`);
  }
});

test("a file read with any doubt, or in a language not read here, counts whole", () => {
  const unread = {
    'cgo.go': 'package x\n\n// #include <stdio.h>\nimport "C"\n',
    'example_test.go': 'package x\n\nfunc Example() {\n\tprintln("hi")\n\t// Output: hi\n}\n',
    'broken.ts': 'export const x = ;\n',
    'script.py': '# /// script\n# dependencies = ["x"]\n# ///\n',
    'ansi.ps1': '# caf\u00e9\n$a = 1\n',
    'signed.ps1': '$a = 1\n# SIG # Begin signature block\n# abc\n',
    'heredoc.Dockerfile': 'FROM scratch\nRUN <<EOF\n# x\nEOF\n',
    'open.rs': 'fn x() { "unterminated }\n',
    'notes.txt': '# a\n',
    'data.json': '{}\n',
    'k8s/templates/a.yaml': 'a: {{ .Values.x }}\n  - b\n'
  };
  for (const [file, text] of Object.entries(unread)) {
    assert.equal(code(file, Buffer.from(text)), null, file);
    assert.equal(same(file, text, text + '\n'), false, file);
  }
  // A Go or Rust source must be UTF-8, comments included.
  assert.equal(code('a.go', Buffer.from([0x2f, 0x2f, 0xff, 0x0a])), null);
  // A PowerShell file with a byte-order mark is read as UTF-8 by every PowerShell.
  assert.ok(same('a.ps1', '\ufeff# caf\u00e9\n$a = 1\n', '\ufeff# cafe\n$a = 1\n'));
  // A file added or removed changed.
  assert.equal(commentOnly('a.go', null, Buffer.from('package a\n')), false);
  assert.equal(commentOnly('a.go', Buffer.from('package a\n'), null), false);
});

test("the checks whose tools read comments still see a comment-only change; builds, tests and releases don't", () => {
  for (const check of readsComments) assert.ok(check in inputs, check);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'comments-'));
  const git = (...args) => { const r = spawnSync('git', args, {cwd: root, encoding: 'utf8'}); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  const write = (file, text) => { fs.mkdirSync(path.dirname(path.join(root, file)), {recursive: true}); fs.writeFileSync(path.join(root, file), text); };
  const commit = () => { git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x'); return git('rev-parse', 'HEAD'); };
  const cwd = process.cwd();
  try {
    git('init', '-q');
    write('src/main.rs', '// one\nfn main() {}\n'); write('src/lib.rs', 'pub fn a() {}\n'); write('my file.go', 'package a // x\n'); write('README.md', 'one\n');
    const base = commit();
    write('src/main.rs', '// two\n\nfn main() {} // done\n'); write('my file.go', 'package a\n'); write('README.md', 'two\n'); write('new.rs', 'fn x() {}\n');
    commit();
    process.chdir(root);
    const files = ['README.md', 'my file.go', 'new.rs', 'src/main.rs'];
    assert.deepEqual([...quiet(files, base)].sort(), ['my file.go', 'src/main.rs']);
    const of = changedFor(files, base);
    assert.deepEqual(of('rust.test'), ['README.md', 'new.rs']);
    assert.deepEqual(of('rust.format'), files);
    assert.ok(relevant(of('rust.test'), 'rust.test'), 'a new file is code');
    fs.rmSync(path.join(root, 'new.rs')); commit();
    const after = changedFor(['README.md', 'my file.go', 'src/main.rs'], base);
    for (const check of ['rust.test', 'go.test', 'release.build', 'release.package']) assert.equal(relevant(after(check), check), false, check);
    for (const check of ['rust.format', 'go.format', 'default.logs']) assert.ok(relevant(after(check), check), check);
  } finally { process.chdir(cwd); fs.rmSync(root, {recursive: true, force: true}); }
});
