import test from 'node:test';
import assert from 'node:assert/strict';
import {parseGoMod} from '../go/modules.mjs';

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
});
