// Console languages: the translation core (Thai source text is the key), the scanner that keeps every Thai
// string in the console behind t()/tk(), and full English and Khmer dictionaries. Pure, no database.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const I = await import('../src/console/i18n.js');

// ---------- core ----------

const EN = {
  'ส่งให้ {name} โดยตรง': 'Send it to {name} directly',
  'QR ใช้ไม่ได้: {0}': 'QR cannot be used: {0}',
  'ยืนยัน': 'Confirm',
  'ผู้ดูแลแพลตฟอร์ม': 'Platform admin',
};

test('Thai shows the source text with its values', async () => {
  await I.setLang('th');
  assert.equal(I.t('ส่งให้ {name} โดยตรง', { name: 'Somchai' }), 'ส่งให้ Somchai โดยตรง');
});

test('a translation is used when the language has one, Thai otherwise', async () => {
  await I.setLang('en', { load: async () => EN });
  assert.equal(I.t('ส่งให้ {name} โดยตรง', { name: 'Somchai' }), 'Send it to Somchai directly');
  assert.equal(I.t('ไม่มีในพจนานุกรม'), 'ไม่มีในพจนานุกรม');
  assert.equal(I.tk('ยืนยัน'), 'ยืนยัน');
  assert.equal(I.currentLang(), 'en');
  assert.equal(I.dateLocale(), 'en-GB');
});

test('server messages are translated, values inside them kept', async () => {
  await I.setLang('en', { load: async () => EN });
  assert.equal(I.translateServerMessage('QR ใช้ไม่ได้: bad crc (x)'), 'QR cannot be used: bad crc (x)');
  assert.equal(I.translateServerMessage('ยืนยัน'), 'Confirm');
  assert.equal(I.translateServerMessage('something else'), 'something else');
  await I.setLang('th');
  assert.equal(I.translateServerMessage('ยืนยัน'), 'ยืนยัน');
});

test('first visit: Khmer browsers get Khmer, everyone else Thai; a stored choice wins', () => {
  assert.equal(I.pickInitialLang(null, ['km-KH', 'en']), 'km');
  assert.equal(I.pickInitialLang(null, ['en-US', 'km']), 'th');
  assert.equal(I.pickInitialLang('en', ['km']), 'en');
  assert.equal(I.pickInitialLang('xx', []), 'th');
});

test('only the platform labels stored in log data are translated', async () => {
  await I.setLang('en', { load: async () => EN });
  assert.equal(I.dataLabel('ผู้ดูแลแพลตฟอร์ม'), 'Platform admin');
  assert.equal(I.dataLabel('ยืนยัน'), 'ยืนยัน', 'a user named like a button stays as typed');
});

test('a context after @@ tells two senses of one Thai word apart and is never shown', async () => {
  await I.setLang('th');
  assert.equal(I.t('ปิด@@close'), 'ปิด');
  await I.setLang('en', { load: async () => ({ 'ปิด@@close': 'Close', 'ปิด': 'Off' }) });
  assert.equal(I.t('ปิด@@close'), 'Close');
  assert.equal(I.t('ปิด'), 'Off');
  assert.equal(I.t('เปิด@@open'), 'เปิด', 'a missing entry shows the Thai word without its context');
});

test('an unknown language becomes Thai', async () => {
  assert.equal(await I.setLang('fr'), 'th');
  assert.equal(I.dateLocale(), 'th-TH-u-ca-gregory');
});

// ---------- coverage: app.js ----------

const { thaiLiterals } = await import('./helpers/thai-literals.js');
const fs = await import('node:fs');
const APP = fs.readFileSync(new URL('../src/console/app.js', import.meta.url), 'utf8');

test('the scanner sees through comments, regexes and templates', () => {
  const found = thaiLiterals("// 'ไม่นับ'\nconst a = /'/; const b = t('นับ'); const c = `แม่แบบ ${x}`; const d = 'หลุด';");
  assert.deepEqual(found.map((f) => [f.text, f.wrapped]), [['นับ', true], ['แม่แบบ ${x}', false], ['หลุด', false]]);
});

test('no Thai text in the console escapes translation', () => {
  const loose = thaiLiterals(APP).filter((f) => !f.wrapped);
  assert.deepEqual(loose.map((f) => `${f.line}: ${f.text}`), []);
});

// ---------- dictionaries ----------

const { serverMessages } = await import('./helpers/server-messages.js');
const placeholders = (s) => [...String(s).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',');
const KEYS = [...new Set([...thaiLiterals(APP).filter((f) => f.wrapped).map((f) => f.text), ...serverMessages()])];

for (const lang of ['en', 'km']) {
  test(`every console text and server message has a ${lang} translation with the same placeholders`, async () => {
    const dict = (await import(`../src/console/lang-${lang}.js`)).default;
    assert.deepEqual(KEYS.filter((k) => typeof dict[k] !== 'string' || !dict[k].trim()), [], 'missing');
    assert.deepEqual(KEYS.filter((k) => placeholders(k) !== placeholders(dict[k])), [], 'placeholders differ');
    assert.deepEqual(Object.keys(dict).filter((k) => !KEYS.includes(k)), [], 'unused entries');
  });
}
