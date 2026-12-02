// Console languages. The Thai text in the code is the key: t('ข้อความ') shows it as written in Thai, or its entry
// in the chosen language's dictionary (lang-en.js, lang-km.js), loaded only when that language is picked.
// A missing entry falls back to the Thai text. No DOM or storage here: app.js remembers the choice.

export const LANGS = ['th', 'en', 'km'];
export const LANG_NAMES = { th: 'ไทย', en: 'English', km: 'ខ្មែរ' };
export const LANG_SHORT = { th: 'ไทย', en: 'EN', km: 'ខ្មែរ' };
const DATE_LOCALES = { th: 'th-TH-u-ca-gregory', en: 'en-GB', km: 'km-KH' };
// the only Thai values the server stores in log rows (audit.js); everything else in data is shown as typed
const DATA_LABELS = new Set(['ผู้ดูแลแพลตฟอร์ม', '(เปลี่ยนแล้ว)']);

let lang = 'th';
let dict = {};
let patterns = [];

// "ปิด@@close": one Thai word with two meanings gets a context so each can have its own translation;
// the context is never shown (Thai, or a missing entry, shows the word before @@)
const bare = (text) => {
  const i = String(text).indexOf('@@');
  return i < 0 ? String(text) : String(text).slice(0, i);
};
const fill = (text, vars) => (vars ? String(text).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m)) : String(text));

/** The text in the chosen language, with {name} placeholders filled from vars. */
export function t(text, vars) {
  return fill(lang === 'th' ? bare(text) : (dict[text] ?? bare(text)), vars);
}

/** Marks Thai text kept in a constant and translated where it is shown (or compared with data as it is). */
export const tk = (text) => text;

export const currentLang = () => lang;
export const dateLocale = () => DATE_LOCALES[lang];

// written out in full so the server can add each file's content hash to the URL (console-static.js)
const LOADERS = { en: () => import('./lang-en.js'), km: () => import('./lang-km.js') };

/** Switches the language: loads its dictionary (the module loader caches it); unknown codes become Thai. */
export async function setLang(next, { load = (l) => LOADERS[l]().then((m) => m.default) } = {}) {
  const chosen = LANGS.includes(next) ? next : 'th';
  const loaded = chosen === 'th' ? {} : await load(chosen);
  dict = loaded ?? {};
  patterns = Object.keys(dict).filter((k) => /\{\w+\}/.test(k)).map((key) => ({ key, re: patternOf(key) }));
  lang = chosen;
  return lang;
}

/** A stored choice wins; otherwise Khmer for Khmer browsers and Thai for everyone else. */
export function pickInitialLang(stored, browserLangs = []) {
  if (LANGS.includes(stored)) return stored;
  return String(browserLangs[0] ?? '').toLowerCase().startsWith('km') ? 'km' : 'th';
}

function patternOf(key) {
  const parts = key.split(/(\{\w+\})/);
  const names = [];
  const src = parts.map((p) => {
    const m = /^\{(\w+)\}$/.exec(p);
    if (m) {
      names.push(m[1]);
      return '(.+?)';
    }
    return p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }).join('');
  return { regex: new RegExp(`^${src}$`, 's'), names };
}

/**
 * A message from the server (written in Thai) in the chosen language: an exact entry, or an entry with
 * placeholders whose values are taken from the message. Shown as sent when nothing matches.
 */
export function translateServerMessage(message) {
  if (lang === 'th' || typeof message !== 'string') return message;
  if (dict[message] !== undefined) return dict[message];
  for (const { key, re } of patterns) {
    const m = re.regex.exec(message);
    if (!m) continue;
    const vars = Object.fromEntries(re.names.map((n, i) => [n, m[i + 1]]));
    return fill(dict[key], vars);
  }
  return message;
}

/** Only the two platform labels the server stores in log rows are translated; names and values stay as typed. */
export const dataLabel = (value) => (DATA_LABELS.has(value) ? t(value) : value);
