// A change that only edits comments changes nothing a build, test or release reads, so it
// runs none of them (SES-359): a README and a doc comment on site-login compiled it, tested
// it on Windows, cut a release and delivered it to every home PC. `code` reads a source as its
// language's lexer would, keeps its strings exactly and drops its comments, so two versions
// with the same code are the same program. Comments a tool reads are code: Go's directives,
// TypeScript's and ESLint's, a doc test, PowerShell's #requires. A source this can't read
// with certainty (an unknown language, a lexing surprise, cgo) has no code, and its change
// counts.
import {execFileSync} from 'node:child_process';
import YAML from 'yaml';
import {readsComments} from './input-patterns.mjs';

const words = /[A-Za-z0-9_]/;
// ASCII whitespace only: a no-break space is no space to Go or Rust, so it stays code.
const space = /[ \t\r\n\f\v]/;

// What a lexer writes: code and strings exactly, each run of whitespace or a dropped comment as
// one space, or one newline where it held one (a newline ends a Go or JavaScript statement; a
// multi-line comment acts as one). Where indentation is code (Python), a line keeps its own.
class Output {
  constructor(indent = false) { this.parts = []; this.pending = 0; this.indent = indent; }
  gap(newline) { this.pending = Math.max(this.pending, newline ? 2 : 1); }
  code(text, src, at) {
    if (this.pending && this.parts.length) {
      let lead = '';
      if (this.pending === 2 && this.indent) { const start = src.lastIndexOf('\n', at - 1) + 1; lead = src.slice(start, at); if (/\S/.test(lead)) lead = ''; }
      this.parts.push(this.pending === 2 ? `\n${lead}` : ' ');
    }
    this.pending = 0;
    this.parts.push(text);
  }
  // A doc comment (Rust's ///, C#'s ///) is the item's documentation, which a lint can require
  // (missing_docs), so whether an item has one counts and its words don't; a doc block with a
  // code fence is a doc test, so its words count (doc below).
  doc(kind, text, src, at) {
    trace?.push([at, at + text.length]);
    const last = this.parts[this.parts.length - 1];
    if (last && typeof last === 'object' && last.kind === kind) { last.text.push(text); this.pending = 0; return; }
    this.code({kind, text: [text]}, src, at);
  }
  text() {
    return this.parts.map(part => typeof part === 'string' ? part : /```|~~~/.test(part.text.join('\n')) ? part.text.join('\n') : `\u0000doc:${part.kind}\u0000`).join('');
  }
}

class Unreadable extends Error {}
// The spans of the comments a lexer drops, while comments() asks for them.
let trace = null;
const fail = () => { throw new Unreadable(); };

// A quoted string from `at` (its opening quote): its end, past the closing quote. A newline
// ends one that can't hold it, which means the lexer misread it.
function quoted(src, at, quote, {escapes = true, newlines = false, doubled = false} = {}) {
  for (let i = at + 1; i < src.length; i++) {
    const c = src[i];
    if (escapes && c === '\\') { i++; if (src[i] === '\r' && src[i + 1] === '\n') i++; continue; }
    if (c === quote) { if (doubled && src[i + 1] === quote) { i++; continue; } return i + 1; }
    if (c === '\n' && !newlines) fail();
  }
  fail();
}
const lineEnd = (src, at) => { const end = src.indexOf('\n', at); return end < 0 ? src.length : end; };
function closing(src, at, close) { const end = src.indexOf(close, at); if (end < 0) fail(); return end + close.length; }

// The C family's lexer (Go, Rust, JavaScript and TypeScript, C#, C, CSS): each language gives
// its strings (string: its end from `at`, or nothing when no string starts there), whether a
// comment is code (kept: 'code', 'doc', or nothing to drop it) and its line and block markers.
function cFamily(src, {line = '//', nested = false, string, kept = () => null, regex = false, continued = false, indent = false}) {
  const out = new Output(indent);
  let previous = null;
  const comment = (text, at, newline) => {
    const kind = kept(text);
    if (kind === 'code') out.code(text, src, at);
    else if (kind) out.doc(kind, text, src, at);
    else { trace?.push([at, at + text.length]); out.gap(newline); }
  };
  for (let i = 0; i < src.length;) {
    const c = src[i];
    if (space.test(c)) { out.gap(c === '\n'); i++; continue; }
    if (line && src.startsWith(line, i)) {
      let end = lineEnd(src, i);
      // A C line comment ending in a backslash goes on to the next line.
      while (continued && src[end - 1 - (src[end - 1] === '\r' ? 1 : 0)] === '\\' && end < src.length) end = lineEnd(src, end + 1);
      comment(src.slice(i, end).replace(/\r$/, ''), i, false);
      i = end;
      continue;
    }
    if (src.startsWith('/*', i)) {
      let end;
      if (nested) {
        let depth = 0;
        for (end = i; end < src.length; end++) {
          if (src.startsWith('/*', end)) { depth++; end++; }
          else if (src.startsWith('*/', end)) { depth--; end++; if (!depth) { end++; break; } }
        }
        if (depth) fail();
      } else end = closing(src, i + 2, '*/');
      const text = src.slice(i, end);
      comment(text, i, text.includes('\n'));
      i = end;
      continue;
    }
    if (regex && c === '/' && regexAllowed(previous)) {
      let end = i + 1, inClass = false;
      for (; end < src.length; end++) {
        const d = src[end];
        if (d === '\\') { end++; continue; }
        if (d === '\n') fail();
        if (d === '[') inClass = true;
        else if (d === ']') inClass = false;
        else if (d === '/' && !inClass) break;
      }
      if (end >= src.length) fail();
      end++;
      while (end < src.length && words.test(src[end])) end++;
      out.code(src.slice(i, end), src, i);
      previous = {type: 'regex'};
      i = end;
      continue;
    }
    const end = string(src, i);
    if (end !== undefined) { out.code(src.slice(i, end), src, i); previous = {type: 'string'}; i = end; continue; }
    if (/[A-Za-z_$\u0080-\uffff]/.test(c)) {
      let end = i + 1;
      while (end < src.length && /[A-Za-z0-9_$\u0080-\uffff]/.test(src[end])) end++;
      const word = src.slice(i, end);
      out.code(word, src, i);
      previous = {type: 'word', value: word};
      i = end;
      continue;
    }
    if (/[0-9]/.test(c)) {
      let end = i + 1;
      while (end < src.length && /[A-Za-z0-9_.]/.test(src[end])) end++;
      out.code(src.slice(i, end), src, i);
      previous = {type: 'number'};
      i = end;
      continue;
    }
    out.code(c, src, i);
    previous = {type: 'punctuator', value: c};
    i++;
  }
  return out.text();
}
// Whether a slash opens a regular expression rather than dividing: after an operator, an opening
// bracket or a keyword that takes an expression, not after a value.
const expressionKeywords = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);
function regexAllowed(previous) {
  if (!previous) return true;
  if (previous.type === 'punctuator') return ![')', ']', '}'].includes(previous.value);
  if (previous.type === 'word') return expressionKeywords.has(previous.value);
  return false;
}
// A shebang is the first line, whatever it holds.
function shebang(src) { return src.startsWith('#!') && !src.startsWith('#![') ? lineEnd(src, 0) : 0; }
const withShebang = lex => src => { const end = shebang(src); return src.slice(0, end) + '\n' + lex(' '.repeat(end) + src.slice(end)); };

// Go. Its directives are comments the toolchain reads: build constraints, embeds, generate,
// linkname, cgo's exports and line directives. A cgo file's comment above `import "C"` is C, and
// an example test's `// Output:` is its expected output, so neither file is read here.
function go(src, file) {
  if (/import\s*(\(\s*)?"C"/.test(src)) fail();
  if (file.endsWith('_test.go') && /\/\/\s*(Unordered output|Output):/.test(src)) fail();
  return cFamily(src, {
    kept: text => /^\/\/(go:|export |extern |line |\s*\+build)|^\/\*line /.test(text) ? 'code' : null,
    string: (s, i) => s[i] === '"' ? quoted(s, i, '"') : s[i] === '`' ? closing(s, i + 1, '`') : s[i] === "'" ? quoted(s, i, "'") : undefined
  });
}

// Rust. Doc comments (///, //!, /** */, /*! */) are the item's documentation: whether there is
// one counts, and a fence in one is a doc test. Strings: byte and C strings, raw strings with
// their hashes, and a quote that is a lifetime or label, not a character.
function rust(src) {
  return withShebang(text => cFamily(text, {
    nested: true,
    kept: comment => /^\/\/\/(?!\/)/.test(comment) || /^\/\*\*(?![*/])/.test(comment) ? 'outer' : /^\/\/!|^\/\*!/.test(comment) ? 'inner' : null,
    string: (s, i) => {
      if (i > 0 && words.test(s[i - 1])) return undefined;
      const raw = /^(?:b|c)?r(#*)"/.exec(s.slice(i, i + 260));
      if (raw) return closing(s, i + raw[0].length, `"${raw[1]}`);
      const prefixed = /^(?:b|c)?"/.exec(s.slice(i, i + 2));
      if (prefixed) return quoted(s, i + prefixed[0].length - 1, '"', {newlines: true});
      const at = s[i] === 'b' && s[i + 1] === "'" ? i + 1 : s[i] === "'" ? i : -1;
      if (at < 0) return undefined;
      if (s[at + 1] === '\\') { const end = s.indexOf("'", at + 3); if (end < 0 || end - at > 12) fail(); return end + 1; }
      const point = s.codePointAt(at + 1), width = point > 0xffff ? 2 : 1;
      return s[at + 1 + width] === "'" && s[at + 1] !== '\n' ? at + 2 + width : undefined;
    }
  }))(src);
}

// JavaScript and TypeScript. Template literals hold code in ${}; a comment TypeScript, ESLint or
// a bundler reads is code (a directive, a reference, a pure annotation, a kept licence); in
// JavaScript, JSDoc's types are what TypeScript checks. JSX's text isn't read here, so a .jsx or
// .tsx file, or a JavaScript file that may hold JSX, counts whole; a .ts file can't hold it.
function script(src, file) {
  const javascript = /\.[cm]?js$/.test(file);
  if (/\.[jt]sx$/.test(file) || javascript && /<\/[A-Za-z]|\/>/.test(src)) fail();
  return withShebang(text => cFamily(text, {
    regex: true,
    kept: comment => /@ts-|eslint|<reference|[@#]__(PURE|NO_SIDE_EFFECTS)__|webpack[A-Z]|@vite-ignore|@jsx|prettier-ignore|istanbul|\b[cv]8 ignore|sourceMappingURL|@license|@preserve|tslint|jshint|^\/\*\s*globals?\s|^\/\*!|@flow/.test(comment)
      || javascript && /^\/\*\*/.test(comment) && /@(type|typedef|param|returns?|template|satisfies|import|callback|overload|this|enum|extends|augments|implements)\b/.test(comment) ? 'code' : null,
    string: (s, i) => s[i] === '"' || s[i] === "'" ? quoted(s, i, s[i]) : s[i] === '`' ? template(s, i) : undefined
  }))(src);
}
function template(src, at) {
  for (let i = at + 1; i < src.length; i++) {
    if (src[i] === '\\') { i++; continue; }
    if (src[i] === '`') return i + 1;
    if (src.startsWith('${', i)) i = hole(src, i + 2) - 1;
  }
  fail();
}
// The code in a template's ${...}: its end, past the closing brace.
function hole(src, at) {
  let depth = 0;
  for (let i = at; i < src.length; i++) {
    const c = src[i];
    if (c === '"' || c === "'") { i = quoted(src, i, c) - 1; continue; }
    if (c === '`') { i = template(src, i) - 1; continue; }
    if (src.startsWith('//', i)) { i = lineEnd(src, i) - 1; continue; }
    if (src.startsWith('/*', i)) { i = closing(src, i + 2, '*/') - 1; continue; }
    if (c === '{') depth++;
    else if (c === '}') { if (!depth) return i + 1; depth--; }
  }
  fail();
}

// C#. /// and /** */ are XML documentation, a doc comment as Rust's is. Strings: verbatim (@),
// interpolated ($, with code in braces), raw ("""), and characters.
function csharp(src) {
  return cFamily(src, {
    kept: text => /^\/\/\/(?!\/)/.test(text) || /^\/\*\*(?![*/])/.test(text) ? 'outer' : /^\/\/\s*<auto-generated/.test(text) ? 'code' : null,
    string: (s, i) => csharpString(s, i)
  });
}
function csharpString(src, at) {
  if (src[at] === "'") return quoted(src, at, "'");
  const head = /^(\$*)(@?)(\$*)"/.exec(src.slice(at, at + 40));
  if (!head) return undefined;
  const interpolated = Boolean(head[1] || head[3]), verbatim = Boolean(head[2]), open = at + head[0].length - 1;
  if (!verbatim) {
    let quotes = 0;
    while (src[open + quotes] === '"') quotes++;
    if (quotes >= 3) return closing(src, open + quotes, '"'.repeat(quotes));
    if (quotes === 2) return open + 2;
  }
  for (let i = open + 1; i < src.length; i++) {
    const c = src[i];
    if (!verbatim && c === '\\') { i++; continue; }
    if (c === '"') { if (verbatim && src[i + 1] === '"') { i++; continue; } return i + 1; }
    if (c === '\n' && !verbatim) fail();
    if (interpolated && c === '{') {
      if (src[i + 1] === '{') { i++; continue; }
      let depth = 0;
      for (i++; i < src.length; i++) {
        const d = src[i];
        if (d === '"' || d === '@' || d === '$' || d === "'") { const end = csharpString(src, i); if (end !== undefined) { i = end - 1; continue; } }
        if (d === '{') depth++;
        else if (d === '}') { if (!depth) break; depth--; }
      }
    }
  }
  fail();
}

// C and C++. A line comment ending in a backslash continues; a fall-through comment is read by
// -Wimplicit-fallthrough. Strings: raw strings, and a quote inside a number is a digit separator.
function c(src) {
  return cFamily(src, {
    continued: true,
    kept: text => /fall[ -]?thr(ough|u)/i.test(text) ? 'code' : null,
    string: (s, i) => {
      const raw = /^(?:u8|[LuU])?R"/.exec(s.slice(i, i + 4));
      if (raw) {
        const open = s.indexOf('(', i + raw[0].length);
        if (open < 0 || open - i > 18) fail();
        return closing(s, open + 1, `)${s.slice(i + raw[0].length, open)}"`);
      }
      if (s[i] === '"') return quoted(s, i, '"');
      if (s[i] === "'") {
        let start = i;
        while (start > 0 && /[A-Za-z0-9_.']/.test(s[start - 1])) start--;
        if (start < i && /[0-9]/.test(s[start])) return undefined;
        return quoted(s, i, "'");
      }
      return undefined;
    }
  });
}

// CSS: block comments; one a minifier keeps (/*!, a licence) is code.
function css(src) {
  return cFamily(src, {line: null, kept: text => /^\/\*!|@license|@preserve|sourceMappingURL/.test(text) ? 'code' : null, string: (s, i) => s[i] === '"' || s[i] === "'" ? quoted(s, i, s[i]) : undefined});
}

// Python, whose indentation is code. A comment a tool reads is code: the encoding line, type
// comments, noqa and the like. Inline script metadata (# /// script) is read by uv, so such a
// file counts whole. Strings take their prefixes; an f-string's braces hold code, quotes included.
function python(src) {
  if (/^#\s*\/\/\/\s*script\b/m.test(src)) fail();
  const out = new Output(true), second = src.indexOf('\n', src.indexOf('\n') + 1);
  for (let i = 0; i < src.length;) {
    const ch = src[i];
    if (space.test(ch)) { out.gap(ch === '\n'); i++; continue; }
    if (ch === '#') {
      const end = lineEnd(src, i), text = src.slice(i, end).replace(/\r$/, '');
      const first = second < 0 || i < second;
      if (/#\s*(type:|noqa\b|pragma\b|pylint:|mypy:|pyright:|ruff:|fmt:|isort:|nosec\b)/.test(text) || first && /^#!|coding[:=]/.test(text)) out.code(text, src, i);
      else { trace?.push([i, end]); out.gap(false); }
      i = end;
      continue;
    }
    const end = pythonString(src, i);
    if (end !== undefined) { out.code(src.slice(i, end), src, i); i = end; continue; }
    if (/[A-Za-z0-9_\u0080-\uffff]/.test(ch)) {
      let stop = i + 1;
      while (stop < src.length && /[A-Za-z0-9_\u0080-\uffff]/.test(src[stop])) stop++;
      out.code(src.slice(i, stop), src, i);
      i = stop;
      continue;
    }
    out.code(ch, src, i);
    i++;
  }
  return out.text();
}
function pythonString(src, at) {
  if (at > 0 && /[A-Za-z0-9_]/.test(src[at - 1])) return undefined;
  const head = /^([rRbBuUfFtT]{0,2})('''|"""|'|")/.exec(src.slice(at, at + 5));
  if (!head) return undefined;
  const formatted = /[fFtT]/.test(head[1]), quote = head[2], triple = quote.length === 3;
  for (let i = at + head[0].length; i < src.length; i++) {
    const ch = src[i];
    if (ch === '\\') { i++; continue; }
    if (src.startsWith(quote, i)) return i + quote.length;
    if (ch === '\n' && !triple) fail();
    if (formatted && ch === '{') {
      if (src[i + 1] === '{') { i++; continue; }
      let depth = 0;
      for (i++; i < src.length; i++) {
        const d = src[i];
        const nested = /['"rRbBuUfFtT]/.test(d) ? pythonString(src, i) : undefined;
        if (nested !== undefined) { i = nested - 1; continue; }
        if (d === '{') depth++;
        else if (d === '}') { if (!depth) break; depth--; }
      }
    }
  }
  fail();
}

// The # family (shell, PowerShell, CMake, TOML, Lua's --): a comment starts a word, after
// whitespace or an operator, never inside one. Each language gives its strings and openers.
function hashFamily(src, {comment, block, string, kept = () => false, escape = null, indent = false}) {
  const out = new Output(indent);
  for (let i = 0; i < src.length;) {
    const ch = src[i];
    if (space.test(ch)) { out.gap(ch === '\n'); i++; if (ch === '\n' && out.heredocs?.length) i = heredocBodies(src, i, out); continue; }
    if (escape && ch === escape) { out.code(src.slice(i, i + 2), src, i); i += 2; continue; }
    const blockEnd = block?.(src, i);
    if (blockEnd !== undefined) { const text = src.slice(i, blockEnd); if (kept(text)) out.code(text, src, i); else { trace?.push([i, blockEnd]); out.gap(text.includes('\n')); } i = blockEnd; continue; }
    if (comment(src, i)) {
      const end = lineEnd(src, i), text = src.slice(i, end).replace(/\r$/, '');
      if (kept(text, i)) out.code(text, src, i); else { trace?.push([i, end]); out.gap(false); }
      i = end;
      continue;
    }
    const end = string(src, i, out);
    if (end !== undefined) { out.code(src.slice(i, end), src, i); i = end; continue; }
    out.code(ch, src, i);
    i++;
  }
  if (out.heredocs?.length) fail();
  return out.text();
}
const startsWord = (src, at, operators) => at === 0 || space.test(src[at - 1]) || operators.includes(src[at - 1]);

// POSIX shell and Bash: quotes, $'...', command substitution and backquotes, and heredocs, whose
// bodies are strings.
function shell(src) {
  return hashFamily(src, {
    escape: '\\',
    comment: (s, i) => s[i] === '#' && startsWord(s, i, ';&|()'),
    kept: (text, at) => at === 0 && text.startsWith('#!') || /^#\s*shellcheck\s/.test(text),
    string: (s, i, out) => {
      if (s.startsWith('<<<', i)) return i + 3;
      if (s.startsWith('<<', i)) {
        const heredoc = /^<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([A-Za-z0-9_]+))/.exec(s.slice(i));
        if (!heredoc) return undefined;
        (out.heredocs ??= []).push({tabs: Boolean(heredoc[1]), end: heredoc[2] ?? heredoc[3] ?? heredoc[4]});
        return i + heredoc[0].length;
      }
      if (s[i] === "'") return quoted(s, i, "'", {escapes: false, newlines: true});
      if (s[i] === '$' && s[i + 1] === "'") return quoted(s, i + 1, "'", {newlines: true});
      if (s[i] === '`') return quoted(s, i, '`', {newlines: true});
      if (s[i] === '"') return shellDouble(s, i);
      return undefined;
    }
  });
}
function shellDouble(src, at) {
  for (let i = at + 1; i < src.length; i++) {
    const ch = src[i];
    if (ch === '\\') { i++; continue; }
    if (ch === '"') return i + 1;
    if (ch === '`') { i = quoted(src, i, '`', {newlines: true}) - 1; continue; }
    if (src.startsWith('$(', i)) { i = substitution(src, i + 2) - 1; continue; }
  }
  fail();
}
// A $( ... ) inside double quotes: its end, past the closing parenthesis.
function substitution(src, at) {
  let depth = 0;
  for (let i = at; i < src.length; i++) {
    const ch = src[i];
    if (ch === '\\') { i++; continue; }
    if (ch === "'") { i = quoted(src, i, "'", {escapes: false, newlines: true}) - 1; continue; }
    if (ch === '"') { i = shellDouble(src, i) - 1; continue; }
    if (ch === '`') { i = quoted(src, i, '`', {newlines: true}) - 1; continue; }
    if (ch === '#' && startsWord(src, i, ';&|(')) { i = lineEnd(src, i) - 1; continue; }
    if (ch === '(') depth++;
    else if (ch === ')') { if (!depth) return i + 1; depth--; }
  }
  fail();
}
// The heredoc bodies a line opened, from the start of the line after it: each body and its end
// line are a string.
function heredocBodies(src, at, out) {
  let i = at;
  for (const heredoc of out.heredocs) {
    const start = i;
    for (;;) {
      if (i >= src.length) fail();
      const end = lineEnd(src, i), line = src.slice(i, end).replace(/\r$/, '');
      i = Math.min(end + 1, src.length);
      if ((heredoc.tabs ? line.replace(/^\t+/, '') : line) === heredoc.end) break;
    }
    out.code(src.slice(start, i), src, start);
  }
  out.heredocs = [];
  out.gap(true);
  return i;
}

// PowerShell. #requires is a statement. Windows PowerShell reads a file without a byte-order mark
// as ANSI, where a comment's non-ASCII letters can end a string, and a signed script's signature
// is a comment block, so neither file is read here (powershellFile). Strings: here-strings, ''
// and "" with backtick escapes and $( ... ), PowerShell's typographic quotes among them.
const singleQuotes = "'\u2018\u2019\u201a\u201b", doubleQuotes = '"\u201c\u201d\u201e';
function powershell(src) {
  if (/#\s*SIG\s*#\s*Begin signature block/i.test(src)) fail();
  const opens = ';(){}|';
  return hashFamily(src, {
    escape: '`',
    comment: (s, i) => s[i] === '#' && startsWord(s, i, opens),
    block: (s, i) => s.startsWith('<#', i) && startsWord(s, i, opens) ? closing(s, i + 2, '#>') : undefined,
    kept: text => /^#requires\b/i.test(text),
    string: (s, i) => {
      if (s.startsWith('${', i)) { for (let j = i + 2; j < s.length; j++) { if (s[j] === '`') { j++; continue; } if (s[j] === '}') return j + 1; } fail(); }
      if (s[i] === '@' && (singleQuotes + doubleQuotes).includes(s[i + 1]) && /^[ \t]*\r?\n/.test(s.slice(i + 2, i + 40))) {
        const quote = singleQuotes.includes(s[i + 1]) ? singleQuotes : doubleQuotes;
        const end = new RegExp(`\\n[${quote}]@`).exec(s.slice(i));
        if (!end) fail();
        return i + end.index + end[0].length;
      }
      if (singleQuotes.includes(s[i])) {
        for (let j = i + 1; j < s.length; j++) if (singleQuotes.includes(s[j])) { if (singleQuotes.includes(s[j + 1])) { j++; continue; } return j + 1; }
        fail();
      }
      if (doubleQuotes.includes(s[i])) return powershellDouble(s, i);
      return undefined;
    }
  });
}
function powershellDouble(src, at) {
  for (let i = at + 1; i < src.length; i++) {
    const ch = src[i];
    if (ch === '`') { i++; continue; }
    if (doubleQuotes.includes(ch)) { if (doubleQuotes.includes(src[i + 1])) { i++; continue; } return i + 1; }
    if (src.startsWith('$(', i)) {
      let depth = 0;
      for (i += 2; i < src.length; i++) {
        const d = src[i];
        if (d === '`') { i++; continue; }
        if (singleQuotes.includes(d)) { for (i++; i < src.length && !singleQuotes.includes(src[i]); i++); continue; }
        if (doubleQuotes.includes(d)) { i = powershellDouble(src, i) - 1; continue; }
        if (d === '(') depth++;
        else if (d === ')') { if (!depth) break; depth--; }
      }
    }
  }
  fail();
}

// CMake: # and #[[ ]] comments, quoted arguments and [[ ]] bracket arguments.
const bracket = (src, at, lead) => {
  const open = new RegExp(`^${lead}\\[(=*)\\[`).exec(src.slice(at, at + 64));
  return open ? closing(src, at + open[0].length, `]${open[1]}]`) : undefined;
};
function cmake(src) {
  return hashFamily(src, {
    escape: '\\',
    block: (s, i) => s[i] === '#' && startsWord(s, i, '()') ? bracket(s, i, '#') : undefined,
    comment: (s, i) => s[i] === '#' && startsWord(s, i, '()'),
    string: (s, i) => s[i] === '"' ? quoted(s, i, '"', {newlines: true}) : s[i] === '[' ? bracket(s, i, '') : undefined
  });
}

// TOML: # comments; basic, literal and multi-line strings.
function toml(src) {
  return hashFamily(src, {
    comment: (s, i) => s[i] === '#',
    string: (s, i) => s.startsWith('"""', i) ? closingQuotes(s, i, '"""', true) : s.startsWith("'''", i) ? closingQuotes(s, i, "'''", false) : s[i] === '"' ? quoted(s, i, '"') : s[i] === "'" ? quoted(s, i, "'", {escapes: false}) : undefined
  });
}
// A TOML multi-line string's end: up to two more quotes may close it with the delimiter.
function closingQuotes(src, at, quote, escapes) {
  for (let i = at + 3; i < src.length; i++) {
    if (escapes && src[i] === '\\') { i++; continue; }
    if (src.startsWith(quote, i)) { let end = i + 3; while (src[end] === quote[0] && end - i < 5) end++; return end; }
  }
  fail();
}

// Lua: -- and --[[ ]] comments, quoted strings and [[ ]] long strings.
function lua(src) {
  return withShebang(text => hashFamily(text, {
    block: (s, i) => s.startsWith('--', i) ? bracket(s, i, '--') : undefined,
    comment: (s, i) => s.startsWith('--', i),
    string: (s, i) => s[i] === '"' || s[i] === "'" ? quoted(s, i, s[i]) : s[i] === '[' ? bracket(s, i, '') : undefined
  }))(src);
}

// A Dockerfile: a comment is a whole line; its parser directives (syntax, escape, check) are
// code. A heredoc's body is a file or a script, so a Dockerfile with one counts whole.
function dockerfile(src) {
  if (/<<-?\s*['"]?[A-Za-z]/.test(src)) fail();
  const lines = [];
  for (const raw of src.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#') && !/^#\s*(syntax|escape|check)\s*=/i.test(line)) continue;
    lines.push(line.replace(/[ \t]+/g, ' '));
  }
  return lines.join('\n');
}

// YAML, through its own lexer: comments go, scalars stay exactly, and indentation is kept.
function yaml(src) {
  for (const doc of YAML.parseAllDocuments(src)) if (doc.errors?.length) fail();
  const out = [];
  let scalar = false, newline = false, gap = '';
  for (const token of new YAML.Lexer().lex(src)) {
    const type = scalar ? 'scalar' : YAML.CST.tokenType(token);
    scalar = token === YAML.CST.SCALAR;
    if (type === 'comment') continue;
    if (type === 'newline') { newline = true; gap = ''; continue; }
    if (type === 'space') { gap = token; continue; }
    if (newline) out.push(`\n${gap.replace(/[^ \t]/g, '')}`);
    else if (gap) out.push(' ');
    newline = false;
    gap = '';
    out.push(token);
  }
  return out.join('');
}

const languages = [
  [/\.go$/, go], [/\.rs$/, rust], [/\.(?:[cm]?[jt]s|[jt]sx)$/, script], [/\.cs$/, csharp],
  [/\.(?:c|h|cc|cpp|cxx|hpp|hh|hxx|ino)$/, c], [/\.css$/, css], [/\.pyi?$/, python],
  [/\.(?:sh|bash)$/, shell], [/\.ps[dm]?1$/, powershell], [/(?:^|\/)CMakeLists\.txt$|\.cmake$/, cmake],
  [/\.toml$/, toml], [/\.lua$/, lua], [/(?:^|\/)(?:[^/]*\.)?(?:Docker|Container)file(?:\.[^/]*)?$/, dockerfile], [/\.ya?ml$/, yaml]
];
export const language = file => languages.find(([pattern]) => pattern.test(file))?.[1];

// A source's code, from its bytes: null for a language this doesn't read, a file that isn't
// UTF-8 (which Go and Rust refuse, comments included), or one its lexer can't read with certainty.
export function code(file, bytes) {
  const lex = language(file);
  if (!lex || !bytes) return null;
  let text;
  try { text = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes); } catch { return null; }
  if (lex === powershell && !text.startsWith('\ufeff') && /[^\x00-\x7f]/.test(text)) return null;
  try { return lex(text.replace(/^\ufeff/, ''), file.replace(/\\/g, '/')); } catch (error) { if (error instanceof Unreadable) return null; throw error; }
}
// Whether a change to a file, from `before` to `after` (its bytes, null where it doesn't exist),
// only changed its comments.
export function commentOnly(file, before, after) {
  if (!before || !after) return false;
  const was = code(file, before);
  return was !== null && was === code(file, after);
}

// The files of a change between two commits that only changed comments.
export function quiet(files, before, after = 'HEAD') {
  const sources = files.filter(file => language(file));
  if (!sources.length) return new Set();
  const blobs = read([...sources.map(file => `${before}:${file}`), ...sources.map(file => `${after}:${file}`)]);
  return new Set(sources.filter((file, n) => commentOnly(file, blobs[n], blobs[n + sources.length])));
}
// Each object's bytes, through one `git cat-file --batch`: null for one that doesn't exist.
function read(specs) {
  if (specs.some(spec => /[\r\n]/.test(spec))) throw new Error('a path with a line break');
  const raw = execFileSync('git', ['cat-file', '--batch'], {input: specs.join('\n') + '\n', maxBuffer: 1 << 30});
  const result = [];
  let at = 0;
  for (let n = 0; n < specs.length; n++) {
    const end = raw.indexOf(10, at), header = raw.subarray(at, end).toString('utf8');
    at = end + 1;
    const [, type, size] = header.split(' ');
    if (header.endsWith(' missing') || header.endsWith(' ambiguous') || type === undefined) { result.push(null); continue; }
    const length = Number(size);
    result.push(type === 'blob' ? raw.subarray(at, at + length) : null);
    at += length + 1;
  }
  return result;
}

// The comments a source's lexer drops, as [start, end) offsets into its text: what the tests
// change to prove the code around them is read as code.
export function comments(file, text) {
  trace = [];
  try { return code(file, Buffer.from(text)) === null ? null : trace; } finally { trace = null; }
}

// The files of a change each check sees changed: all of them for a check whose tool reads
// comments, and for every other check all but those whose change only edited comments.
export function changedFor(files, before, after = 'HEAD') {
  const comments = files.length ? quiet(files, before, after) : new Set();
  return check => readsComments.includes(check) ? files : files.filter(file => !comments.has(file));
}
