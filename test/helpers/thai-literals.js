// Finds every string or template literal with Thai text in JavaScript source, skipping comments and regex
// literals and looking inside ${} expressions. A quoted literal counts as "wrapped" when it is the first
// argument of t(, tk( or tn( — the console's translation calls.
const THAI = /[\u0E00-\u0E7F]/;
const WORD = /[A-Za-z0-9_$]/;
const REGEX_AFTER_WORD = new Set(['return', 'typeof', 'case', 'in', 'of', 'new', 'delete', 'void', 'throw', 'else', 'do', 'yield', 'await']);

const unescape = (s) => s.replace(/\\(['"\\`nt])/g, (m, ch) => ({ n: '\n', t: '\t' }[ch] ?? ch));
const newlines = (s) => (s.match(/\n/g) ?? []).length;

function skipQuoted(src, i) {
  const q = src[i];
  let j = i + 1;
  while (j < src.length && src[j] !== q) j += src[j] === '\\' ? 2 : 1;
  return j + 1;
}

/** A template from its opening backtick: raw text, the ${} expression ranges and the index after it. */
function readTemplate(src, i) {
  let j = i + 1;
  const exprs = [];
  while (j < src.length && src[j] !== '`') {
    if (src[j] === '\\') {
      j += 2;
      continue;
    }
    if (src[j] === '$' && src[j + 1] === '{') {
      let depth = 1;
      let k = j + 2;
      while (k < src.length && depth > 0) {
        const ch = src[k];
        if (ch === "'" || ch === '"') {
          k = skipQuoted(src, k);
          continue;
        }
        if (ch === '`') {
          k = readTemplate(src, k).end;
          continue;
        }
        if (ch === '{') depth++;
        else if (ch === '}') depth--;
        k++;
      }
      exprs.push({ start: j + 2, end: k - 1 });
      j = k;
      continue;
    }
    j++;
  }
  return { raw: src.slice(i + 1, j), exprs, end: j + 1 };
}

function skipRegex(src, i) {
  let j = i + 1;
  let inClass = false;
  while (j < src.length) {
    const ch = src[j];
    if (ch === '\\') {
      j += 2;
      continue;
    }
    if (ch === '\n') return i + 1; // not a regex after all
    if (ch === '[') inClass = true;
    else if (ch === ']') inClass = false;
    else if (ch === '/' && !inClass) break;
    j++;
  }
  j++;
  while (j < src.length && /[a-z]/.test(src[j])) j++;
  return j;
}

/** True when the literal starting at `start` is the first argument of t( or tk(. */
function isWrapped(src, start) {
  let j = start - 1;
  while (j >= 0 && /\s/.test(src[j])) j--;
  if (src[j] !== '(') return false;
  j--;
  while (j >= 0 && /\s/.test(src[j])) j--;
  let k = j;
  while (k >= 0 && WORD.test(src[k])) k--;
  const name = src.slice(k + 1, j + 1);
  return (name === 't' || name === 'tk' || name === 'tn') && (k < 0 || !/[.\w$]/.test(src[k]));
}

export function thaiLiterals(source, lineOffset = 0) {
  const out = [];
  let i = 0;
  let line = 1 + lineOffset;
  let lastSig = '';
  let lastWord = '';
  const n = source.length;
  while (i < n) {
    const c = source[i];
    if (c === '\n') {
      line++;
      i++;
      continue;
    }
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === '/' && source[i + 1] === '/') {
      while (i < n && source[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      const stop = end < 0 ? n : end + 2;
      line += newlines(source.slice(i, stop));
      i = stop;
      continue;
    }
    if (c === '/' && (lastSig === '' || '(,=:[!&|?{};+-*%<>~^'.includes(lastSig) || REGEX_AFTER_WORD.has(lastWord))) {
      i = skipRegex(source, i);
      lastSig = '/';
      lastWord = '';
      continue;
    }
    if (c === "'" || c === '"') {
      const end = skipQuoted(source, i);
      const text = unescape(source.slice(i + 1, end - 1));
      if (THAI.test(text)) out.push({ text, quote: c, wrapped: isWrapped(source, i), line, start: i, end });
      line += newlines(source.slice(i, end));
      i = end;
      lastSig = c;
      lastWord = '';
      continue;
    }
    if (c === '`') {
      const tpl = readTemplate(source, i);
      let literalPart = tpl.raw;
      for (const e of [...tpl.exprs].reverse()) {
        literalPart = literalPart.slice(0, e.start - i - 1 - 2) + literalPart.slice(e.end - i - 1 + 1);
      }
      if (THAI.test(literalPart)) out.push({ text: tpl.raw, quote: '`', wrapped: false, line, start: i, end: tpl.end, exprs: tpl.exprs });
      for (const e of tpl.exprs) {
        const inner = thaiLiterals(source.slice(e.start, e.end), line - 1 + newlines(source.slice(i, e.start)));
        out.push(...inner.map((f) => ({ ...f, start: f.start + e.start, end: f.end + e.start, inTemplate: true })));
      }
      line += newlines(tpl.raw);
      i = tpl.end;
      lastSig = '`';
      lastWord = '';
      continue;
    }
    if (WORD.test(c)) {
      let j = i;
      while (j < n && WORD.test(source[j])) j++;
      lastWord = source.slice(i, j);
      lastSig = source[j - 1];
      i = j;
      continue;
    }
    lastSig = c;
    lastWord = '';
    i++;
  }
  return out;
}
