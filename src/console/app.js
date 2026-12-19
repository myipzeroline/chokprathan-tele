// Payments console (single page, no dependencies). Every piece of data is inserted with textContent;
// the server enforces every permission again, the UI only hides what a user cannot do.
// Every text shown goes through t() (Thai source text; i18n.js), constants kept for later through tk().
import { t, tk, dateLocale, dataLabel, translateServerMessage, currentLang, setLang, pickInitialLang, LANGS, LANG_NAMES, LANG_SHORT } from './i18n.js';
import { hourBuckets, dayBuckets, monthBuckets, monotonePath } from './trend.js';

const SVGNS = 'http://www.w3.org/2000/svg';
const TZ = 'Asia/Phnom_Penh';
const $root = document.getElementById('root');
const $toast = document.getElementById('toast');

// ---------- DOM ----------

function build(el, attrs, kids) {
  if (attrs != null && (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) {
    kids.unshift(attrs);
    attrs = null;
  }
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'text') el.textContent = v;
      else if (k === 'on') for (const [ev, fn] of Object.entries(v)) el.addEventListener(ev, fn);
      else if (k === 'ref') v(el);
      else if (['value', 'checked', 'disabled', 'selected', 'hidden', 'indeterminate'].includes(k) && k in el) el[k] = v;
      else el.setAttribute(k, v === true ? '' : String(v));
    }
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false || kid === true) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}
const h = (tag, attrs, ...kids) => build(document.createElement(tag), attrs, kids);
const s = (tag, attrs, ...kids) => build(document.createElementNS(SVGNS, tag), attrs, kids);
/** Children for the DOM's own append / replaceChildren, which print arrays and null as text: flattened, with
 *  null, false and true left out, the way h() treats its children. */
const nodes = (...kids) => kids.flat(Infinity).filter((k) => k != null && k !== false && k !== true);
const safeHref = (url) => (/^(https?:\/\/|\/|#)/i.test(String(url ?? '')) ? String(url) : '#');

// ---------- formatting ----------

const F = {};
/** Date formats in the chosen language; dayKey stays en-CA because it is a key (YYYY-MM-DD), not text. */
function buildFormats() {
  const loc = dateLocale();
  const dtf = (opts) => new Intl.DateTimeFormat(loc, { timeZone: TZ, ...opts });
  Object.assign(F, {
    time: dtf({ hour: '2-digit', minute: '2-digit' }),
    dayMonth: dtf({ day: 'numeric', month: 'short' }),
    full: dtf({ day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }),
    dayKey: new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }),
    dayUtc: new Intl.DateTimeFormat(loc, { timeZone: 'UTC', day: 'numeric', month: 'short' }),
    dayLong: new Intl.DateTimeFormat(loc, { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }),
    month: new Intl.DateTimeFormat(loc, { timeZone: 'UTC', month: 'short', year: 'numeric' }),
    stamp: dtf({ day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' }),
    dayShort: new Intl.DateTimeFormat(loc, { timeZone: 'UTC', day: '2-digit', month: 'short' }),
    weekday: new Intl.DateTimeFormat(loc, { timeZone: 'UTC', weekday: 'short' }),
    monthLong: new Intl.DateTimeFormat(loc, { timeZone: 'UTC', month: 'long', year: 'numeric' }),
  });
}
buildFormats();
const todayKey = () => F.dayKey.format(new Date());
const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const dayLabel = (day) => F.dayUtc.format(new Date(`${day}T12:00:00Z`));
function when(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  return F.dayKey.format(d) === todayKey() ? F.time.format(d) : `${F.dayMonth.format(d)} ${F.time.format(d)}`;
}
const whenFull = (iso) => (iso ? F.full.format(new Date(iso)) : '—');
const int = (n) => Number(n ?? 0).toLocaleString('en-US');
function money(amount, currency) {
  const n = Number(amount ?? 0);
  if (currency === 'KHR') return `៛${Math.round(n).toLocaleString('en-US')}`;
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
function compact(n) {
  const a = Math.abs(n);
  if (a >= 1e6) return `${+(n / 1e6).toFixed(a >= 1e7 ? 0 : 1)}M`;
  if (a >= 1e4) return `${+(n / 1e3).toFixed(a >= 1e5 ? 0 : 1)}K`;
  return n.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

// ---------- state + API ----------

const PAGE_SIZES = [25, 50, 100];
const storedPageSize = Number(localStorage.getItem('console.pageSize'));
const S = {
  me: null, csrf: null, meta: null, features: {}, merchants: null, merchantCache: new Map(), platform: null, feeDefault: null,
  range: { preset: '30d', from: null, to: null }, recentRange: { preset: '30d' }, dashCurrency: null,
  // the platform overview keeps its own range and opens on today; shops' overviews and lists keep `range`
  platformRange: { preset: 'today', from: null, to: null },
  pageSize: PAGE_SIZES.includes(storedPageSize) ? storedPageSize : 50,
  // each report page keeps its own range; the currency choice is shared by them
  reportRanges: { daily: { preset: 'today' }, statement: { preset: '7d' }, amounts: { preset: '30d' }, fees: { preset: 'month' } }, reportCurrency: null, reportMonth: null,
  sound: localStorage.getItem('console.sound') !== 'off',
};
const isSuper = () => Boolean(S.me?.user?.is_superadmin);
/** The superadmin or a platform staff member (their menus follow their platform rights). */
const isPlatformSide = () => Boolean(S.me?.user?.is_superadmin || S.me?.user?.kind === 'platform');
const can = (perm) => Boolean(S.me?.user?.permissions?.includes(perm));
/** Platform staff the superadmin limited to some shops or groups. The server keeps every route to them. */
const isLimited = () => Boolean(S.me?.user?.limited);
/** A right, or rights joined by "+" that are all needed (a menu entry / page that needs two rights). */
const allowed = (perm) => perm.split('+').every(can);
/** A platform menu entry: its right, or the superadmin alone for SUPERADMIN entries. */
const navAllowed = (perm) => (perm === SUPERADMIN ? isSuper() : can(perm));

class ApiError extends Error {
  constructor(status, code, message, data) {
    super(message);
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

/** True only while an automatic refresh (ctx.every) is starting its requests. */
let backgroundCall = false;

async function api(path, { method = 'GET', body, quiet = false, background = false } = {}) {
  const init = { method, headers: { accept: 'application/json' }, credentials: 'same-origin', cache: 'no-store' };
  if (background || backgroundCall) init.headers['x-background'] = '1';
  if (method !== 'GET') {
    init.headers['content-type'] = 'application/json';
    init.headers['x-csrf-token'] = S.csrf ?? '';
    init.body = JSON.stringify(body ?? {});
  }
  let res;
  try {
    res = await fetch(`/admin/api${path}`, init);
  } catch {
    throw new ApiError(0, 'network', t('เชื่อมต่อเซิร์ฟเวอร์ไม่ได้ ตรวจอินเทอร์เน็ตแล้วลองใหม่'));
  }
  const data = await res.json().catch(() => ({}));
  if (res.ok) return data;
  // the server writes its messages in Thai: shown in the chosen language when the dictionary knows them
  const message = data.message != null ? translateServerMessage(data.message) : t('เกิดข้อผิดพลาด (HTTP {status})', { status: res.status });
  const err = new ApiError(res.status, data.error ?? 'error', message, data.data);
  if (!quiet && takeOverForAuth(err)) err.handled = true;
  throw err;
}

/** Session problems anywhere in the app go straight to the matching sign-in step. */
function takeOverForAuth(err) {
  switch (err.code) {
    case 'unauthorized':
      S.me = null;
      renderLogin(t('หมดเวลาการใช้งาน กรุณาเข้าสู่ระบบอีกครั้ง'));
      return true;
    case 'mfa_required':
      renderTotp();
      return true;
    case 'password_change_required':
      renderForcePassword();
      return true;
    case 'mfa_setup_required':
      renderForceMfa();
      return true;
    default:
      return false;
  }
}

// ---------- feedback ----------

let toastTimer = null;
function toast(text, { error = false } = {}) {
  $toast.textContent = text;
  $toast.classList.toggle('err', error);
  $toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $toast.classList.remove('show'), error ? 5000 : 2600);
}
const fail = (err) => {
  if (!err?.handled) toast(err?.message ?? t('เกิดข้อผิดพลาด'), { error: true });
};
function busy(btn, on) {
  if (!btn) return;
  btn.disabled = on;
  btn.setAttribute('aria-busy', on ? 'true' : 'false');
}
async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast(t('คัดลอกแล้ว'));
    return true;
  } catch {
    toast(t('คัดลอกไม่ได้ ให้เลือกข้อความแล้วคัดลอกเอง'), { error: true });
    return false;
  }
}

let audioCtx = null;
function chime() {
  if (!S.sound) return;
  try {
    audioCtx ??= new AudioContext();
    const now = audioCtx.currentTime;
    for (const [i, f] of [880, 1318.5].entries()) {
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      o.type = 'sine';
      o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, now + i * 0.12);
      g.gain.exponentialRampToValueAtTime(0.12, now + i * 0.12 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.12 + 0.5);
      o.connect(g).connect(audioCtx.destination);
      o.start(now + i * 0.12);
      o.stop(now + i * 0.12 + 0.55);
    }
  } catch { /* audio unavailable */ }
}

// ---------- dialogs ----------

let dialogSeq = 0;
function modal({ title, content, actions = [], dismissable = true }) {
  const id = `dlg-${++dialogSeq}`;
  const dlg = h('dialog', { class: 'modal', 'aria-labelledby': id });
  const close = () => dlg.close();
  dlg.addEventListener('close', () => dlg.remove());
  if (!dismissable) dlg.addEventListener('cancel', (e) => e.preventDefault());
  dlg.append(h('div', { class: 'modal-body' },
    h('div', { class: 'modal-head' },
      h('h2', { id, text: title }),
      dismissable ? h('button', { class: 'btn quiet icon', type: 'button', 'aria-label': t('ปิด@@close'), on: { click: close } }, '✕') : null),
    content,
    actions.length ? h('div', { class: 'modal-foot' }, actions) : null));
  document.body.append(dlg);
  dlg.showModal();
  return { dlg, close };
}

function confirmDialog(message, { title = t('ยืนยัน'), confirm = t('ยืนยัน'), danger = false } = {}) {
  return new Promise((resolve) => {
    let answered = false;
    const done = (v) => {
      answered = true;
      resolve(v);
      m.close();
    };
    const m = modal({
      title,
      content: h('p', { class: 'note', text: message }),
      actions: [
        h('button', { class: 'btn', type: 'button', on: { click: () => done(false) } }, t('ยกเลิก')),
        h('button', { class: `btn ${danger ? 'danger' : 'primary'}`, type: 'button', on: { click: () => done(true) } }, confirm),
      ],
    });
    m.dlg.addEventListener('close', () => {
      if (!answered) resolve(false);
    });
  });
}

/** Asks why (kept in the log with the person's name). Resolves the trimmed text, or null when cancelled. */
function reasonDialog({ title, intro = null, confirm = t('ยืนยัน'), danger = false, optional = false }) {
  return new Promise((resolve) => {
    let answered = false;
    const area = h('textarea', {
      class: 'inp', name: 'reason', rows: 3, maxlength: 500,
      placeholder: optional ? t('ไม่บังคับ') : t('เช่น ลูกค้าส่งหลักฐานการโอนมาแล้ว'),
    });
    const msg = formMsg();
    const form = h('form', { class: 'form', novalidate: true },
      intro ? h('p', { class: 'note', text: intro }) : null,
      field(optional ? t('เหตุผล (ไม่บังคับ)') : t('เหตุผล'), area, t('บันทึกไว้ใน log พร้อมชื่อคุณ แก้ไขภายหลังไม่ได้')),
      msg,
      h('div', { class: 'modal-foot' },
        h('button', { class: 'btn', type: 'button', on: { click: () => m.close() } }, t('ยกเลิก')),
        h('button', { class: `btn ${danger ? 'danger' : 'primary'}`, type: 'submit' }, confirm)));
    const m = modal({ title, content: form });
    m.dlg.addEventListener('close', () => {
      if (!answered) resolve(null);
    });
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const why = area.value.trim();
      if (!optional && why.length < 3) {
        msg.textContent = t('ใส่เหตุผลอย่างน้อย 3 ตัวอักษร');
        area.focus();
        return;
      }
      answered = true;
      resolve(why);
      m.close();
    });
    area.focus();
  });
}

function secretBox(label, value, display = value) {
  return h('div', { class: 'secret' },
    h('span', { class: 'secret-label', text: label }),
    h('div', { class: 'secret-value' },
      h('code', { text: display }),
      h('button', { class: 'btn sm', type: 'button', on: { click: () => copy(value) } }, t('คัดลอก'))));
}

/**
 * One-time secrets: shown once, never stored in the browser. One button copies everything ("label: value" per
 * line, ready to send or paste); a single value is copied as it is. Clicking a value still selects all of it.
 */
function revealDialog({ title, intro, items, note }) {
  const text = items.length === 1 ? items[0].value : items.map((it) => `${it.label}: ${it.value}`).join('\n');
  const label = items.length === 1 ? t('คัดลอก') : t('คัดลอกทั้งหมด');
  const copyBtn = h('button', {
    class: 'btn primary', type: 'button', autofocus: true,
    on: {
      click: async () => {
        if (!(await copy(text))) return;
        copyBtn.textContent = t('คัดลอกแล้ว');
        setTimeout(() => { copyBtn.textContent = label; }, 2000);
      },
    },
  }, label);
  const m = modal({
    title,
    dismissable: false,
    content: h('div', { class: 'stack' },
      intro ? h('p', { class: 'note', text: intro }) : null,
      items.map((it) => h('div', { class: 'secret' },
        h('span', { class: 'secret-label', text: it.label }),
        h('div', { class: 'secret-value' }, h('code', { text: it.value })))),
      h('div', { class: 'callout warn', text: note ?? t('ข้อมูลนี้แสดงครั้งเดียว คัดลอกเก็บไว้ในที่ปลอดภัยก่อนปิดหน้าต่าง') })),
    actions: [h('button', { class: 'btn', type: 'button', on: { click: () => m.close() } }, t('เก็บไว้แล้ว ปิดหน้าต่าง')), copyBtn],
  });
  return m;
}

/** What a person needs to sign in with a new temporary password. */
const signInItems = (email, password) => [
  { label: t('หน้าเข้าสู่ระบบ'), value: `${location.origin}/admin` },
  { label: t('อีเมล'), value: email },
  { label: t('รหัสผ่านชั่วคราว'), value: password },
];

/** Wires a form: disables the button while running, shows the server's message on failure. */
function onSubmit(form, fn) {
  const msg = form.querySelector('.form-msg');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = form.querySelector('button[type="submit"]');
    if (msg) msg.textContent = '';
    busy(btn, true);
    try {
      await fn(new FormData(form));
    } catch (err) {
      if (err.handled) return;
      if (msg) msg.textContent = err.message;
      else fail(err);
    } finally {
      busy(btn, false);
    }
  });
}

const field = (label, input, hint) => h('label', { class: 'field' }, h('span', { text: label }), input, hint ? h('span', { class: 'hint', text: hint }) : null);
const input = (attrs) => h('input', { class: 'inp', autocomplete: 'off', ...attrs });
const formMsg = () => h('p', { class: 'form-msg', role: 'alert' });

// ---------- the platform's brand ----------

/** ZEROGATEPAYKH: its icon is the page's favicon, its logo's link sits in index.html (both versioned /brand/ links). */
const BRAND_NAME = 'ZEROGATEPAYKH';
const brandIcon = () => h('img', { class: 'brand-icon', src: document.querySelector('link[rel="icon"]')?.getAttribute('href') ?? '', alt: '', width: 30, height: 30 });
const brandLogo = () => h('img', { class: 'brand-logo', src: document.querySelector('meta[name="brand-logo"]')?.getAttribute('content') ?? '', alt: BRAND_NAME, width: 194, height: 48 });
/** The browser tab: "<page> · [<shop> · ]ZEROGATEPAYKH" (a name repeated next to itself is left out). */
const setTabTitle = (...parts) => {
  document.title = [...parts, BRAND_NAME].filter((x, i, all) => x && x !== all[i - 1]).join(' · ');
};

// ---------- auth screens ----------

/** A sign-in screen; its heading's own text (without the English sub-title) names the browser tab. */
function authCard(...content) {
  $root.replaceChildren(h('main', { class: 'auth' }, h('div', { class: 'auth-card' },
    h('div', { class: 'auth-lang' }, langMenu()),
    h('div', { class: 'brand' }, brandLogo()),
    content)));
  const heading = content.flat(Infinity).find((x) => x instanceof Element && x.tagName === 'H1');
  setTabTitle(heading?.firstChild?.nodeType === Node.TEXT_NODE ? heading.firstChild.textContent : '');
}

function renderLogin(message = '') {
  S.authScreen = () => renderLogin(message);
  S.pendingTotp = null; // whoever signs in next starts their own 2FA setup
  const form = h('form', { class: 'form', novalidate: true },
    field(t('อีเมล'), input({ name: 'email', type: 'email', autocomplete: 'username', required: true, autofocus: true })),
    field(t('รหัสผ่าน'), input({ name: 'password', type: 'password', autocomplete: 'current-password', required: true })),
    h('p', { class: 'form-msg', role: 'alert', text: message }),
    h('button', { class: 'btn primary block', type: 'submit' }, t('เข้าสู่ระบบ')));
  onSubmit(form, async (fd) => {
    const r = await api('/login', { method: 'POST', body: { email: fd.get('email'), password: fd.get('password') }, quiet: true });
    if (r.mfa_required) renderTotp();
    else boot();
  });
  authCard(h('h1', t('เข้าสู่ระบบ'), currentLang() !== 'en' ? h('span', { class: 'en', text: ' Sign in' }) : null), form);
  form.querySelector('input').focus();
}

async function logout() {
  S.pendingTotp = null;
  await api('/logout', { method: 'POST', quiet: true }).catch(() => {});
  S.me = null;
  S.merchants = null;
  S.merchantCache.clear();
  location.hash = '#/';
  renderLogin();
}

function renderTotp() {
  S.authScreen = renderTotp;
  const code = input({ name: 'code', class: 'inp code', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 6, required: true, 'aria-label': t('รหัส 6 หลัก') });
  const form = h('form', { class: 'form', novalidate: true }, code, formMsg(), h('button', { class: 'btn primary block', type: 'submit' }, t('ยืนยัน')));
  onSubmit(form, async (fd) => {
    await api('/login/totp', { method: 'POST', body: { code: String(fd.get('code')).trim() }, quiet: true }).catch((err) => {
      if (err.code === 'unauthorized') renderLogin(err.message);
      throw err;
    });
    boot();
  });
  code.addEventListener('input', () => {
    code.value = code.value.replace(/\D/g, '').slice(0, 6);
    if (code.value.length === 6) form.requestSubmit();
  });
  authCard(
    h('h1', t('ยืนยันตัวตน 2 ขั้นตอน')),
    h('p', { class: 'note', text: t('ใส่รหัส 6 หลักจากแอป Authenticator ในมือถือของคุณ') }),
    form,
    h('button', { class: 'linkbtn', type: 'button', on: { click: logout } }, t('ใช้บัญชีอื่น')));
  code.focus();
}

function passwordForm({ onDone, submitLabel = t('บันทึกรหัสผ่านใหม่') }) {
  const form = h('form', { class: 'form', novalidate: true },
    field(t('รหัสผ่านปัจจุบัน'), input({ name: 'current', type: 'password', autocomplete: 'current-password', required: true })),
    field(t('รหัสผ่านใหม่'), input({ name: 'next', type: 'password', autocomplete: 'new-password', required: true, minlength: 10 }),
      t('อย่างน้อย 10 ตัว มีทั้งตัวอักษรและตัวเลข')),
    field(t('ยืนยันรหัสผ่านใหม่'), input({ name: 'again', type: 'password', autocomplete: 'new-password', required: true })),
    formMsg(),
    h('button', { class: 'btn primary', type: 'submit' }, submitLabel));
  onSubmit(form, async (fd) => {
    if (fd.get('next') !== fd.get('again')) throw new Error(t('รหัสผ่านใหม่ทั้งสองช่องไม่ตรงกัน'));
    await api('/me/password', { method: 'POST', body: { current: fd.get('current'), next: fd.get('next') } });
    form.reset();
    onDone();
  });
  return form;
}

function renderForcePassword() {
  S.authScreen = renderForcePassword;
  authCard(
    h('h1', t('ตั้งรหัสผ่านใหม่')),
    h('p', { class: 'note', text: t('รหัสผ่านที่ได้รับใช้ได้ครั้งเดียว ตั้งรหัสผ่านของคุณเองก่อนเริ่มใช้งาน') }),
    passwordForm({ onDone: () => boot() }),
    h('button', { class: 'linkbtn', type: 'button', on: { click: logout } }, t('ออกจากระบบ')));
}

/** QR + secret + code: used for the forced superadmin setup and from "My account". */
function totpSetup(onDone) {
  const wrap = h('div', { class: 'stack' }, h('p', { class: 'muted', text: t('กำลังสร้างรหัส…') }));
  // a redraw after a language switch keeps the setup (and QR) the same user may already have scanned;
  // anything else starts a new setup on the server
  const keep = S.reuseTotpOnce && S.pendingTotp?.userId === S.me?.user?.id && Date.now() - S.pendingTotp.at < 600_000;
  (keep ? Promise.resolve(S.pendingTotp.data) : api('/me/totp/setup', { method: 'POST' }).then((data) => {
    S.pendingTotp = { at: Date.now(), userId: S.me?.user?.id, data };
    return data;
  })).then(({ secret }) => {
    const code = input({ name: 'code', class: 'inp code', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 6, required: true, 'aria-label': t('รหัส 6 หลัก') });
    const form = h('form', { class: 'form', novalidate: true }, field(t('รหัส 6 หลักที่แอปแสดง'), code), formMsg(),
      h('button', { class: 'btn primary', type: 'submit' }, t('เปิดใช้ 2FA')));
    code.addEventListener('input', () => {
      code.value = code.value.replace(/\D/g, '').slice(0, 6);
    });
    onSubmit(form, async (fd) => {
      await api('/me/totp/enable', { method: 'POST', body: { code: fd.get('code') } });
      S.pendingTotp = null;
      toast(t('เปิดใช้ 2FA แล้ว'));
      onDone();
    });
    wrap.replaceChildren(
      h('ol', { class: 'steps' },
        h('li', null, h('div', null, h('span', { class: 'step-title', text: t('ติดตั้งแอป Authenticator') }),
          h('span', { class: 'step-body', text: t('เช่น Google Authenticator, Microsoft Authenticator, 1Password หรือ Authy') }))),
        h('li', null, h('div', null, h('span', { class: 'step-title', text: t('สแกน QR นี้ในแอป') }),
          h('img', { class: 'totp-qr', src: `/admin/api/me/totp/qr.png?t=${Date.now()}`, alt: t('QR สำหรับตั้งค่า 2FA'), width: 200, height: 200 }),
          h('span', { class: 'step-body', text: t('สแกนไม่ได้? ใส่รหัสนี้ในแอปแทน:') }),
          secretBox(t('รหัสตั้งค่า'), secret, secret.replace(/(.{4})/g, '$1 ').trim()))),
        h('li', null, h('div', null, h('span', { class: 'step-title', text: t('ใส่รหัส 6 หลักเพื่อยืนยัน') }), form))));
    code.focus();
  }).catch((err) => {
    if (!err.handled) wrap.replaceChildren(h('p', { class: 'callout err', text: err.message }));
  });
  return wrap;
}

function renderForceMfa() {
  S.authScreen = renderForceMfa;
  authCard(
    h('h1', t('เปิดการยืนยันตัวตน 2 ขั้นตอน')),
    h('p', { class: 'note', text: t('บัญชีผู้ดูแลแพลตฟอร์มต้องใช้รหัสจากแอปในมือถือทุกครั้งที่เข้าสู่ระบบ เพื่อป้องกันกรณีรหัสผ่านรั่ว') }),
    totpSetup(() => boot()),
    h('button', { class: 'linkbtn', type: 'button', on: { click: logout } }, t('ออกจากระบบ')));
}

// ---------- shell + navigation ----------

/** Not a permission: platform fees are the superadmin's alone (no role or right opens them). */
const SUPERADMIN = 'superadmin';
// [path, label, permission(s), icon, section]
const MERCHANT_NAV = [
  ['', tk('ภาพรวม'), ['overview.view'], 'dashboard', 'main'],
  ['/transactions', tk('เงินเข้า'), ['transactions.view'], 'received', 'main'],
  ['/payments', tk('คำขอชำระเงิน'), ['payments.view'], 'receipt', 'main'],
  ['/reports/daily', tk('รายวัน'), ['reports.view'], 'calendar', 'reports'],
  ['/reports/monthly', tk('รายเดือน'), ['reports.view'], 'month', 'reports'],
  ['/reports/statement', tk('รายการเดินบัญชี'), ['reports.view+transactions.view'], 'list', 'reports'],
  ['/reports/amounts', tk('จำนวนเงิน'), ['reports.view'], 'coins', 'reports'],
  ['/accounts', tk('บัญชีธนาคารและ Telegram'), ['accounts.view'], 'bank', 'settings'],
  ['/developers', tk('เชื่อมต่อเว็บไซต์ (API)'), ['api_keys.manage', 'webhooks.manage'], 'code', 'settings'],
  ['/team', tk('พนักงานและสิทธิ์'), ['users.view'], 'team', 'settings'],
  ['/logs', tk('บันทึก (log)'), ['audit.view', 'api_logs.view'], 'log', 'settings'],
];
const PLATFORM_NAV = [
  ['/', tk('ภาพรวมทั้งระบบ'), 'platform.overview.view', 'dashboard', 'main'],
  ['/reports/daily', tk('รายวัน'), 'platform.reports.view', 'calendar', 'reports'],
  ['/reports/monthly', tk('รายเดือน'), 'platform.reports.view', 'month', 'reports'],
  ['/reports/statement', tk('รายการเดินบัญชี'), 'platform.reports.view', 'list', 'reports'],
  ['/reports/amounts', tk('จำนวนเงิน'), 'platform.reports.view', 'coins', 'reports'],
  ['/reports/fees', tk('ค่าธรรมเนียม'), SUPERADMIN, 'fee', 'reports'],
  ['/merchants', tk('ร้านค้า'), 'platform.merchants.view', 'store', 'people'],
  ['/users', tk('ผู้ใช้ทั้งหมด'), 'platform.users.view', 'users', 'people'],
  ['/unrouted', tk('เงินเข้าที่ยังไม่ระบุร้าน'), 'platform.unrouted.view', 'inbox', 'money'],
  ['/logs', tk('บันทึก (log)'), 'platform.logs.view', 'log', 'system'],
  ['/system', tk('สถานะระบบ'), 'platform.system.view', 'activity', 'system'],
];
const NAV_SECTIONS = {
  main: tk('หลัก'), reports: tk('รายงาน'), settings: tk('ตั้งค่า'), people: tk('ร้านค้าและผู้ใช้'), money: tk('การเงิน'), system: tk('ระบบ'),
};

// Line icons (24×24, drawn with currentColor) for the menu and a few buttons
const ICONS = {
  calendar: [['rect', { x: 3, y: 4, width: 18, height: 18, rx: 2 }], ['path', { d: 'M16 2v4M8 2v4M3 10h18' }]],
  month: [['rect', { x: 3, y: 4, width: 18, height: 18, rx: 2 }], ['path', { d: 'M16 2v4M8 2v4M3 10h18M8 14h.01M12 14h.01M16 14h.01M8 18h.01M12 18h.01M16 18h.01' }]],
  list: [['path', { d: 'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01' }]],
  coins: [['circle', { cx: 8, cy: 8, r: 6 }], ['path', { d: 'M18.09 10.37A6 6 0 1 1 10.34 18M7 6h1v4M16.71 13.88l.7.71-2.82 2.82' }]],
  eye: [['path', { d: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z' }], ['circle', { cx: 12, cy: 12, r: 3 }]],
  copy: [['rect', { x: 9, y: 9, width: 12, height: 12, rx: 2 }], ['path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' }]],
  dashboard: [['rect', { x: 3, y: 3, width: 7, height: 9, rx: 1.5 }], ['rect', { x: 14, y: 3, width: 7, height: 5, rx: 1.5 }],
    ['rect', { x: 14, y: 12, width: 7, height: 9, rx: 1.5 }], ['rect', { x: 3, y: 16, width: 7, height: 5, rx: 1.5 }]],
  received: [['rect', { x: 2, y: 6, width: 20, height: 12, rx: 2 }], ['circle', { cx: 12, cy: 12, r: 2.5 }], ['path', { d: 'M6 12h.01M18 12h.01' }]],
  receipt: [['path', { d: 'M5 2v20l2.3-1.5L9.7 22l2.3-1.5 2.3 1.5 2.4-1.5L19 22V2l-2.3 1.5L14.3 2 12 3.5 9.7 2 7.3 3.5z' }], ['path', { d: 'M9 8h6M9 12h6M9 16h3' }]],
  bank: [['path', { d: 'M3 21h18M5 18V10M9.5 18V10M14.5 18V10M19 18V10' }], ['path', { d: 'M12 3 21 8H3z' }]],
  code: [['path', { d: 'm16 18 6-6-6-6M8 6l-6 6 6 6' }]],
  team: [['circle', { cx: 9, cy: 8, r: 4 }], ['path', { d: 'M2 21v-1a6 6 0 0 1 6-6h2a6 6 0 0 1 6 6v1' }], ['path', { d: 'm16 11 2 2 4-4' }]],
  log: [['path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }], ['path', { d: 'M14 2v6h6M8 13h8M8 17h8M8 9h2' }]],
  store: [['path', { d: 'M3 9 4.5 4h15L21 9' }], ['path', { d: 'M3 9h18v1.5a3 3 0 0 1-6 0 3 3 0 0 1-6 0 3 3 0 0 1-6 0z' }], ['path', { d: 'M5 13v8h14v-8M10 21v-5h4v5' }]],
  users: [['circle', { cx: 9, cy: 8, r: 4 }], ['path', { d: 'M2 21v-1a6 6 0 0 1 6-6h2a6 6 0 0 1 6 6v1' }], ['path', { d: 'M16 3.5a4 4 0 0 1 0 8M22 21v-1a6 6 0 0 0-4-5.6' }]],
  inbox: [['path', { d: 'M22 12h-6l-2 3h-4l-2-3H2' }], ['path', { d: 'M5.5 5 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.5-7a2 2 0 0 0-1.8-1H7.3a2 2 0 0 0-1.8 1z' }]],
  activity: [['path', { d: 'M22 12h-4l-3 9L9 3l-3 9H2' }]],
  search: [['circle', { cx: 11, cy: 11, r: 7 }], ['path', { d: 'm20 20-3.6-3.6' }]],
  back: [['path', { d: 'm12 19-7-7 7-7M19 12H5' }]],
  fee: [['path', { d: 'M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L2 12V2h10l8.6 8.6a2 2 0 0 1 0 2.8z' }], ['path', { d: 'M7 7h.01' }]],
};
function icon(name) {
  return s('svg', { class: 'icon', viewBox: '0 0 24 24', width: 18, height: 18, fill: 'none', stroke: 'currentColor', 'stroke-width': 2,
    'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false' },
  (ICONS[name] ?? []).map(([tag, attrs]) => s(tag, attrs)));
}
/** Platform staff may open shops when they have rights inside shops or over shop users. */
const canOpenShops = () => isSuper() || ['platform.shops.view', 'platform.shops.edit', 'platform.users.view', 'platform.users.edit'].some(can);
/** Owner-level actions in a shop (same rule as the server). */
const ownerLike = () => isSuper() || S.me.user.role === 'owner' || can('platform.shops.edit');
/** As the server decides: editing, resetting or disabling someone needs every right they hold (owners: owner-like only). */
const mayManage = (u) => ownerLike() || (u.role !== 'owner' && (u.permissions ?? []).every(can));

function merchantHome(mid) {
  const first = MERCHANT_NAV.find(([, , perms]) => perms.some(can));
  return first ? `/m/${mid}${first[0]}` : '/account';
}
function home() {
  if (!isPlatformSide()) return merchantHome(S.me.user.merchant_id);
  const first = PLATFORM_NAV.find(([, , perm]) => navAllowed(perm));
  if (first) return first[0];
  // staff with rights inside shops only (no platform menu): the first shop they may open
  const shop = canOpenShops() ? S.merchants?.[0] : null;
  return shop ? merchantHome(shop.id) : '/account';
}

/** Menu entries grouped under their section titles, in the order the sections first appear. */
function navSections(entries, base, ctx, extraFor = () => null) {
  const order = [];
  const bySection = new Map();
  for (const e of entries) {
    if (!bySection.has(e[4])) {
      bySection.set(e[4], []);
      order.push(e[4]);
    }
    bySection.get(e[4]).push(e);
  }
  return order.map((key) => h('nav', { class: 'nav', 'aria-label': t(NAV_SECTIONS[key]), 'data-section': key },
    h('div', { class: 'nav-title', text: t(NAV_SECTIONS[key]) }),
    bySection.get(key).map(([p, label, , ic]) => h('a', {
      href: `#${base}${p}`, 'aria-current': ctx.path === `${base}${p}` ? 'page' : null, 'data-label': t(label),
    }, icon(ic), h('span', { class: 'nav-label', text: t(label) }), extraFor(p)))));
}

function navLinks(ctx) {
  const merchant = ctx.merchant ?? (isPlatformSide() ? null : S.me.merchant);
  if (merchant) {
    // inside a shop: its own menu; the platform side gets the way back
    return [
      isPlatformSide() ? h('a', { class: 'side-back', href: '#/' }, icon('back'), t('ทั้งระบบ')) : null,
      isPlatformSide() ? h('div', { class: 'side-shop' }, h('strong', { text: merchant.name }), h('span', { class: 'mono small muted', text: merchant.code })) : null,
      navSections(MERCHANT_NAV.filter(([, , perms]) => perms.some(allowed)), `/m/${merchant.id}`, ctx),
    ];
  }
  const unrouted = S.platform?.unrouted_month ?? 0;
  return navSections(PLATFORM_NAV.filter(([, , perm]) => navAllowed(perm)), '', ctx,
    (p) => (p === '/unrouted' && unrouted ? h('span', { class: 'count', text: int(unrouted) }) : null));
}

/**
 * Search box over the menu: an item's name, or its section's title (or English key, e.g. "report") for all its items.
 * On the platform side it also finds shops by name or code (Enter opens the first hit).
 */
function menuSearch() {
  const box = h('input', { class: 'inp side-search', type: 'search', placeholder: t('ค้นหาเมนู…'), 'aria-label': t('ค้นหาเมนู'), autocomplete: 'off' });
  const results = h('div', { class: 'menu-results', hidden: true });
  const wrap = h('div', { class: 'side-search-wrap' }, h('span', { class: 'side-search-icon' }, icon('search')), box, results);
  const update = () => {
    const root = wrap.parentElement;
    const q = box.value.trim().toLowerCase();
    for (const nav of root?.querySelectorAll('.nav') ?? []) {
      let shown = 0;
      const section = `${nav.getAttribute('aria-label') ?? ''} ${nav.dataset.section ?? ''}`.toLowerCase();
      const whole = Boolean(q) && section.includes(q);
      for (const a of nav.querySelectorAll('a')) {
        a.hidden = Boolean(q) && !whole && !String(a.dataset.label ?? '').toLowerCase().includes(q);
        if (!a.hidden) shown++;
      }
      nav.hidden = shown === 0;
    }
    const shops = q && isPlatformSide() && canOpenShops()
      ? (S.merchants ?? []).filter((m) => m.name.toLowerCase().includes(q) || String(m.code).toLowerCase().includes(q)).slice(0, 8)
      : [];
    results.hidden = !shops.length;
    results.replaceChildren(...(shops.length ? [h('div', { class: 'nav-title', text: t('ร้านค้า') })] : []),
      ...shops.map((m) => h('a', { href: `#/m/${m.id}` }, icon('store'), h('span', { class: 'nav-label', text: m.name }), h('span', { class: 'mono small muted', text: m.code }))));
  };
  box.addEventListener('input', update);
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      box.value = '';
      update();
      return;
    }
    if (e.key !== 'Enter') return;
    const first = [...(wrap.parentElement?.querySelectorAll('.nav a:not([hidden]), .menu-results a') ?? [])][0];
    if (!first) return;
    e.preventDefault();
    first.closest('dialog')?.close();
    location.hash = first.getAttribute('href');
  });
  return wrap;
}

function sideContent(ctx) {
  const u = S.me.user;
  const brandName = isPlatformSide() ? BRAND_NAME : (S.me.merchant?.name ?? t('ร้านค้า'));
  return [
    h('div', { class: 'brand' }, brandIcon(),
      h('span', { class: 'brand-text' }, h('span', { class: 'brand-name', text: brandName }),
        h('span', { class: 'brand-sub', text: isSuper() ? 'Superadmin' : roleLabel(u.role) }))),
    menuSearch(),
    navLinks(ctx),
  ];
}

function renderShell(ctx, pageEl) {
  const drawer = h('dialog', { class: 'drawer', 'aria-label': t('เมนู') });
  drawer.addEventListener('click', (e) => {
    if (e.target === drawer || e.target.closest('a')) drawer.close();
  });
  const top = h('header', { class: 'topbar' },
    h('button', { class: 'btn icon menu-toggle', type: 'button', 'aria-label': t('เปิดเมนู'), on: { click: () => { drawer.replaceChildren(...nodes(sideContent(ctx))); drawer.showModal(); } } }, '☰'),
    h('div', { class: 'brand topbar-brand' }, brandIcon(),
      h('span', { class: 'brand-name', text: ctx.merchant?.name ?? S.me.merchant?.name ?? BRAND_NAME })),
    h('div', { class: 'topbar-end' }, langMenu(), profileMenu()));
  $root.replaceChildren(h('div', { class: 'shell' },
    h('aside', { class: 'side' }, sideContent(ctx)),
    h('div', { class: 'main' }, top, h('main', { id: 'content' }, pageEl)),
    drawer));
  if (!ctx.merchant && isLimited() && PLATFORM_NAV.some(([p]) => p === ctx.path)) pageEl.querySelector('.page-head')?.after(shopsNote());
  setTabTitle(pageEl.dataset?.tab, ctx.merchant?.name);
  window.scrollTo(0, 0);
}

/** Platform pages of staff limited to some shops: totals, lists and logs there cover these shops only. */
function shopsNote() {
  const names = (S.merchants ?? []).map((m) => m.name);
  return h('p', { class: 'callout shops-note', 'data-shops-note': '' },
    t('คุณเห็นเฉพาะร้านที่ได้รับสิทธิ์ ({int} ร้าน): {v} ยอดรวม รายการ และ log ในหน้านี้นับเฉพาะร้านเหล่านี้', { int: int(names.length), v: names.join(', ') }));
}

/** A button with a small panel under it; a click elsewhere or Esc closes it. */
function dropdown(name, { label, button, panel }) {
  const box = h('div', { class: 'menu-panel', role: 'menu', hidden: true }, panel);
  const btn = h('button', { class: 'btn menu-btn', type: 'button', 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-label': label }, button);
  const wrap = h('div', { class: 'menu', 'data-menu': name }, btn, box);
  const close = () => {
    box.hidden = true;
    btn.setAttribute('aria-expanded', 'false');
    document.removeEventListener('click', outside, true);
    document.removeEventListener('keydown', onKey);
  };
  const outside = (e) => {
    if (!wrap.contains(e.target)) close();
  };
  const onKey = (e) => {
    if (e.key !== 'Escape') return;
    close();
    btn.focus();
  };
  btn.addEventListener('click', () => {
    if (!box.hidden) return close();
    box.hidden = false;
    btn.setAttribute('aria-expanded', 'true');
    document.addEventListener('click', outside, true);
    document.addEventListener('keydown', onKey);
    return undefined;
  });
  box.addEventListener('click', (e) => {
    if (e.target.closest('a, button')) close();
  });
  return wrap;
}

function langMenu() {
  return dropdown('lang', {
    label: t('ภาษา'),
    button: h('span', { class: 'menu-lang', text: LANG_SHORT[currentLang()] }),
    panel: LANGS.map((code) => h('button', {
      class: 'menu-item', type: 'button', role: 'menuitemradio', lang: code, 'data-lang': code,
      'aria-checked': code === currentLang() ? 'true' : 'false',
      on: { click: () => (code === currentLang() ? null : switchLang(code)) },
    }, LANG_NAMES[code])),
  });
}

function profileMenu() {
  const u = S.me.user;
  const initial = ([...String(u.name || u.email || '?').trim()][0] ?? '?').toUpperCase();
  const role = isSuper() ? 'Superadmin' : roleLabel(u.role);
  const shop = isPlatformSide() ? null : S.me.merchant?.name;
  return dropdown('profile', {
    label: t('บัญชีของฉัน'),
    button: [h('span', { class: 'avatar', 'aria-hidden': 'true', text: initial }), h('span', { class: 'menu-name', text: u.name })],
    panel: [
      h('div', { class: 'menu-head' }, h('strong', { text: u.name }), h('span', { class: 'small muted', text: u.email }),
        h('span', { class: 'small muted', text: shop ? `${role} · ${shop}` : role })),
      h('a', { class: 'menu-item', role: 'menuitem', href: '#/account' }, t('บัญชีของฉัน')),
      h('button', { class: 'menu-item', type: 'button', role: 'menuitem', 'data-action': 'logout', on: { click: () => logout() } }, t('ออกจากระบบ')),
    ],
  });
}

/** Loads the language, remembers it on this device and redraws what is on screen. */
async function switchLang(code) {
  try {
    await setLang(code);
  } catch {
    toast(t('โหลดภาษาไม่สำเร็จ'), { error: true });
    return;
  }
  try {
    localStorage.setItem('lang', currentLang());
  } catch { /* storage blocked: the switch still holds for this visit */ }
  document.documentElement.lang = currentLang();
  buildFormats();
  S.reuseTotpOnce = true;
  try {
    if (S.me && S.meta && !S.authScreen) route();
    else if (S.authScreen) S.authScreen();
    else boot();
  } finally {
    S.reuseTotpOnce = false;
  }
}

/** The language at start: the one chosen on this device, else Khmer for Khmer browsers, else Thai. */
async function startLanguage() {
  let stored = null;
  try {
    stored = localStorage.getItem('lang');
  } catch { /* storage blocked */ }
  try {
    await setLang(pickInitialLang(stored, navigator.languages ?? []));
  } catch {
    await setLang('th');
  }
  document.documentElement.lang = currentLang();
  buildFormats();
}

/**
 * en: an English sub-title, left out in English (it would repeat the title); sub: always shown (it adds information);
 * subAfter: a node after the sub-title's text (e.g. a shop's bank account, filled once the data is in);
 * tab: the page's name in the browser tab when the title is not (default: the title).
 */
function pageFrame({ title, en, sub, subAfter = null, tab = null, crumb, actions }, ...content) {
  return h('div', { class: 'page', 'data-tab': tab ?? title },
    h('div', { class: 'page-head' },
      h('div', { class: 'titles' },
        crumb ? h('div', { class: 'crumb' }, crumb) : null,
        h('h1', title, sub || (en && currentLang() !== 'en') ? h('span', { class: 'en' }, ` ${sub || en}`, subAfter) : null)),
      actions ? h('div', { class: 'actions' }, actions) : null),
    content);
}

function section({ title, en, sub, aside, flush = false, id }, ...content) {
  return h('section', { class: `section${flush ? ' flush' : ''}`, id },
    title ? h('div', { class: 'section-head' }, h('h2', title, sub || (en && currentLang() !== 'en') ? h('span', { class: 'en', text: ` ${sub || en}` }) : null),
      aside ? h('div', { class: 'aside' }, aside) : null) : null,
    content);
}

const skeleton = (n = 3) => h('div', null, Array.from({ length: n }, () => h('div', { class: 'skel' })));
const empty = (title, text) => h('div', { class: 'empty' }, h('strong', { text: title }), text ? h('span', { text }) : null);
function errorBox(err, retry) {
  return h('div', { class: 'empty' }, h('strong', { text: t('โหลดข้อมูลไม่สำเร็จ') }), h('span', { text: err.message }),
    retry ? h('button', { class: 'btn sm', type: 'button', on: { click: retry } }, t('ลองใหม่')) : null);
}

/** Loads data into a slot: skeleton on first load, keeps the old content dimmed on refresh. */
async function fill(slot, load, render, { refresh = false } = {}) {
  if (refresh && slot.firstChild) slot.classList.add('loading');
  else slot.replaceChildren(skeleton());
  try {
    const data = await load();
    slot.replaceChildren(render(data));
  } catch (err) {
    if (!err.handled) slot.replaceChildren(errorBox(err, () => fill(slot, load, render)));
  } finally {
    slot.classList.remove('loading');
  }
}

// ---------- router ----------

let current = null;
const go = (path) => {
  if (location.hash === `#${path}`) route();
  else location.hash = `#${path}`;
};

function parseHash() {
  const raw = location.hash.replace(/^#/, '') || '/';
  const cut = raw.indexOf('?');
  const path = decodeURI(cut < 0 ? raw : raw.slice(0, cut));
  // the query is decoded once, by URLSearchParams (a search for "%41" stays "%41")
  return { path: path.replace(/\/+$/, '') || '/', query: new URLSearchParams(cut < 0 ? '' : raw.slice(cut + 1)) };
}

function matchRoute(pattern, path) {
  const a = pattern.split('/');
  const b = path.split('/');
  if (a.length !== b.length) return null;
  const params = {};
  for (let i = 0; i < a.length; i++) {
    if (a[i].startsWith(':')) {
      if (!/^\d+$/.test(b[i])) return null;
      params[a[i].slice(1)] = Number(b[i]);
    } else if (a[i] !== b[i]) return null;
  }
  return params;
}

const platformPage = (perm, fn) => (ctx) => (can(perm) ? fn(ctx) : go(home()));
const merchantPage = (perms, fn) => async (ctx) => {
  const mid = ctx.params.mid;
  if (isPlatformSide() ? !canOpenShops() : S.me.user.merchant_id !== mid) return go(home());
  if (perms && !perms.some(allowed)) return go(merchantHome(mid));
  try {
    ctx.merchant = await merchantInfo(mid);
  } catch (err) {
    if (!err.handled) renderShell(ctx, pageFrame({ title: t('ไม่พบร้านค้า') }, errorBox(err)));
    return undefined;
  }
  ctx.mid = mid;
  ctx.base = `/m/${mid}`;
  return fn(ctx);
};

const ROUTES = [
  ['/', (ctx) => (can('platform.overview.view') ? platformOverview(ctx) : go(home()))],
  ['/report', () => go('/reports/daily')],
  ['/reports', () => go('/reports/daily')],
  ['/reports/daily', platformPage('platform.reports.view', reportDailyPage)],
  ['/reports/monthly', platformPage('platform.reports.view', reportMonthlyPage)],
  ['/reports/statement', platformPage('platform.reports.view', reportStatementPage)],
  ['/reports/amounts', platformPage('platform.reports.view', reportAmountsPage)],
  ['/reports/fees', (ctx) => (isSuper() ? reportFeesPage(ctx) : go(home()))],
  ['/merchants', platformPage('platform.merchants.view', merchantsPage)],
  ['/users', platformPage('platform.users.view', usersPage)],
  ['/unrouted', platformPage('platform.unrouted.view', unroutedPage)],
  ['/logs', platformPage('platform.logs.view', (ctx) => logsPage(ctx, null))],
  ['/audit', () => go('/logs')],
  ['/system', platformPage('platform.system.view', systemPage)],
  ['/account', accountPage],
  ['/m/:mid', merchantPage(['overview.view'], merchantOverview)],
  ['/m/:mid/transactions', merchantPage(['transactions.view'], transactionsPage)],
  ['/m/:mid/payments', merchantPage(['payments.view'], paymentsPage)],
  ['/m/:mid/reports', (ctx) => go(`/m/${ctx.params.mid}/reports/daily`)],
  ['/m/:mid/reports/daily', merchantPage(['reports.view'], reportDailyPage)],
  ['/m/:mid/reports/monthly', merchantPage(['reports.view'], reportMonthlyPage)],
  ['/m/:mid/reports/statement', merchantPage(['reports.view+transactions.view'], reportStatementPage)],
  ['/m/:mid/reports/amounts', merchantPage(['reports.view'], reportAmountsPage)],
  ['/m/:mid/accounts', merchantPage(['accounts.view'], accountsPage)],
  ['/m/:mid/developers', merchantPage(['api_keys.manage', 'webhooks.manage'], developersPage)],
  ['/m/:mid/team', merchantPage(['users.view'], teamPage)],
  ['/m/:mid/logs', merchantPage(['audit.view', 'api_logs.view'], (ctx) => logsPage(ctx, ctx.mid))],
  ['/m/:mid/audit', (ctx) => go(`/m/${ctx.params.mid}/logs`)],
];

function route() {
  if (!S.me) return;
  current?.abort();
  const ac = new AbortController();
  current = ac;
  const { path, query } = parseHash();
  const ctx = {
    path, query, signal: ac.signal,
    alive: () => !ac.signal.aborted,
    every(ms, fn) {
      const timer = setInterval(() => {
        if (document.visibilityState !== 'visible') return;
        backgroundCall = true;
        try {
          fn();
        } finally {
          backgroundCall = false;
        }
      }, ms);
      ac.signal.addEventListener('abort', () => clearInterval(timer));
    },
  };
  for (const [pattern, handler] of ROUTES) {
    const params = matchRoute(pattern, path);
    if (params) {
      ctx.params = params;
      return handler(ctx);
    }
  }
  return go(home());
}
window.addEventListener('hashchange', route);

async function merchantInfo(mid) {
  if (!isPlatformSide() && S.me.merchant?.id === mid) return S.me.merchant;
  const hit = S.merchantCache.get(mid);
  if (hit && Date.now() - hit.at < 30_000) return hit.data;
  // platform side: the shop list needs no shop right, so staff who only manage users can open a shop's team page
  const data = isPlatformSide() ? (await loadMerchants(true)).find((m) => m.id === mid) : (await api(`/m/${mid}`)).data;
  if (!data) throw new Error(t('ไม่มีร้านค้านี้'));
  S.merchantCache.set(mid, { at: Date.now(), data });
  return data;
}

/** Shop groups (platform side; limited staff get theirs only). */
async function loadGroups(force = false) {
  if (!isPlatformSide()) return [];
  if (!S.groups || force) S.groups = (await api('/groups')).data;
  return S.groups;
}

async function loadMerchants(force = false) {
  if (!isPlatformSide()) return [];
  if (!S.merchants || force) {
    const r = await api('/merchants');
    S.merchants = r.data;
    S.feeDefault = r.fee_default ?? null; // the superadmin's answer only
  }
  return S.merchants;
}

// ---------- shared pieces ----------

function roleLabel(role) {
  if (role === 'superadmin') return 'Superadmin';
  const label = S.meta?.roles?.[role]?.label ?? S.meta?.platform?.roles?.[role]?.label; // Thai from the server
  return label ? t(label) : role;
}
/** t() for a sentence with elements inside: each {name} becomes the given node, so word order follows the language. */
function tn(text, nodes) {
  return t(text).split(/(\{\w+\})/).filter((part) => part !== '').map((part) => {
    const m = /^\{(\w+)\}$/.exec(part);
    return m && m[1] in nodes ? nodes[m[1]] : part;
  });
}
/** [text, class] for a status from a constant map (text kept Thai with tk(), translated here). */
const labelPair = (map, key) => (map[key] ? [t(map[key][0]), map[key][1]] : [key, '']);
/** Text of a constant map entry (kept with tk()), or the raw key when there is none. */
const labelOf = (map, key, fallback = key) => (map[key] !== undefined ? t(map[key]) : fallback);
const ACCOUNT_STATUS = { // waiting_aba ("รอเชื่อมแจ้งเตือน {bank}") is labelled with the account's bank in accountBlock
  setup: [tk('ยังไม่ผูกกลุ่ม Telegram'), 'b-wait'],
  active: [tk('พร้อมรับเงิน'), 'b-ok'],
  disabled: [tk('ปิดใช้งาน@@status'), ''],
};
const PAYMENT_STATUS = { pending: [tk('รอจ่าย'), 'b-wait'], paid: [tk('ชำระแล้ว'), 'b-ok'], expired: [tk('หมดอายุ'), ''], cancelled: [tk('ยกเลิก@@status'), ''] };
const FLAGS = {
  merchant_mismatch: tk('ชื่อร้านไม่ตรง'), bank_mismatch: tk('ธนาคารไม่ตรงกับบัญชี'), account_mismatch: tk('เลขบัญชีไม่ตรง'),
  receiver_unknown: tk('ไม่ระบุผู้รับ'),
};
/** Display name of a bank code ('WOORI' -> 'Woori'); the bank of an account comes from its QR. */
const BANK_NAMES = { ABA: 'ABA', WOORI: 'Woori' };
const bankLabel = (code) => BANK_NAMES[code] ?? code ?? 'ABA';
/** The bank's name with its logo (versioned /banks/<file> links come with /me); just the name when there is none. */
const bankMark = (code, size = 16) => {
  const logo = S.features?.bank_logos?.[code ?? 'ABA'];
  return h('span', { class: 'bank-mark' }, logo ? h('img', { src: logo, alt: '', width: size, height: size }) : null, bankLabel(code));
};
const badge = ([text, cls], title = null) => h('span', { class: `badge ${cls}`, text, title });
/** UUID order refs are long: 01a23051…6044 in badges (full value on hover and in the payments list). */
const shortRef = (ref) => (ref && ref.length > 18 ? `${ref.slice(0, 8)}…${ref.slice(-4)}` : ref);

function attention(items) {
  const shown = items.filter((i) => i.n > 0);
  if (!shown.length) return h('p', { class: 'callout ok', text: t('ไม่มีรายการที่ต้องดูแล') });
  return h('ul', { class: 'attn' }, shown.map((i) => h('li', { class: i.tone ?? '' },
    h('span', { class: 'n', text: int(i.n) }),
    h('span', { class: 't' }, i.text, i.hint ? h('small', { text: i.hint }) : null),
    i.href ? h('a', { class: 'btn sm', href: `#${i.href}` }, t('ดู')) : null)));
}

/** One received payment as a read-only row (the overview's latest list). */
function txRow(tx, { fresh = false } = {}) {
  const flagged = tx.review_flag && !tx.reviewed_at;
  const state = tx.intent_id ? badge([`order ${shortRef(tx.claimed_ref)}`, 'b-ok'], tx.claimed_ref)
    : flagged ? badge([t('ต้องตรวจ: {v}', { v: labelOf(FLAGS, tx.review_flag) }), 'b-err'])
      : tx.reviewed_at ? badge([t('ตรวจแล้ว@@status'), ''], tx.review_note ?? '') : badge([t('ยังไม่ผูก order'), '']);
  return h('li', { class: `rowi${fresh ? ' is-new' : ''}` },
    h('div', { class: 'amt' }, money(tx.amount, tx.currency), h('small', { text: when(tx.received_at) })),
    h('div', { class: 'main-col' },
      h('div', { class: 'who', text: tx.payer_name || t('ไม่ทราบชื่อผู้จ่าย') }),
      h('div', { class: 'meta' },
        tx.payer_account ? h('span', { class: 'mono', text: tx.payer_account }) : null,
        tx.account_label ? h('span', { text: t('เข้าบัญชี {account_label}', { account_label: tx.account_label }) }) : null,
        h('span', null, 'Trx ', h('span', { class: 'mono', text: tx.trx_id })),
        tx.method ? h('span', { text: tx.method }) : null)),
    h('div', { class: 'state' }, state));
}

function manualLinkDialog(mid, { orderRef = '', trxId = '' }) {
  const form = h('form', { class: 'form', novalidate: true },
    h('p', { class: 'note', text: t('ใช้เมื่อระบบจับคู่อัตโนมัติไม่ได้ (เช่น ลูกค้าจ่ายไม่ตรงยอด หรือจ่ายหลัง QR หมดอายุ) รายการเงินเข้าต้องเข้าบัญชีเดียวกับ order') }),
    field(t('เลข order'), input({ name: 'order_ref', value: orderRef, required: true, maxlength: 100 })),
    field(t('Trx ID ของรายการเงินเข้า'), input({ name: 'trx_id', value: trxId, required: true, maxlength: 40, class: 'inp mono' })),
    h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'force' }), h('span', { text: t('ยอดไม่ตรง แต่ยืนยันว่าเป็นการจ่ายของ order นี้') })),
    field(t('เหตุผล'), h('textarea', { class: 'inp', name: 'reason', rows: 2, maxlength: 500, required: true, placeholder: t('เช่น ลูกค้าส่งหลักฐานการโอนมาแล้ว') }),
      t('บันทึกไว้ใน log พร้อมชื่อคุณ แก้ไขภายหลังไม่ได้')),
    formMsg(),
    h('div', { class: 'modal-foot' }, h('button', { class: 'btn primary', type: 'submit' }, t('ผูกรายการ'))));
  const m = modal({ title: t('ผูกเงินเข้ากับ order'), content: form });
  onSubmit(form, async (fd) => {
    const reason = String(fd.get('reason') ?? '').trim();
    if (reason.length < 3) throw new Error(t('ใส่เหตุผลอย่างน้อย 3 ตัวอักษร'));
    const r = await api(`/m/${mid}/payments/match`, {
      method: 'POST',
      body: { order_ref: String(fd.get('order_ref')).trim(), trx_id: String(fd.get('trx_id')).trim(), force: fd.get('force') === 'on', reason },
    });
    m.close();
    toast(t('ผูกแล้ว: order {order_ref} ชำระแล้ว', { order_ref: r.data.order_ref }));
    route();
  });
}

async function unlinkTx(mid, tx) {
  const why = await reasonDialog({
    title: t('ยกเลิกการผูกกับ order'),
    intro: t('เงิน {money} (Trx {trx_id}) จะกลับเป็น "ยังไม่ผูก" และ order {v} จะถูกยกเลิก เว็บไซต์ของร้านจะได้รับแจ้ง (payment.unlinked)', { money: money(tx.amount, tx.currency), trx_id: tx.trx_id, v: tx.claimed_ref ?? '' }),
    confirm: t('ยกเลิกการผูก'), danger: true,
  });
  if (why == null) return;
  try {
    await api(`/m/${mid}/transactions/${encodeURIComponent(tx.trx_id)}/unlink`, { method: 'POST', body: { reason: why } });
    toast(t('ยกเลิกการผูกแล้ว'));
    route();
  } catch (err) {
    fail(err);
  }
}

async function reviewTx(mid, tx) {
  const why = await reasonDialog({
    title: t('บันทึกว่าตรวจแล้ว'),
    intro: t('รายการ {money} (Trx {trx_id}) จะออกจากรายการที่ต้องตรวจ เหตุที่ถูกทำเครื่องหมายเดิมยังเก็บไว้', { money: money(tx.amount, tx.currency), trx_id: tx.trx_id }),
    confirm: t('ตรวจแล้ว'),
  });
  if (why == null) return;
  try {
    await api(`/m/${mid}/transactions/${encodeURIComponent(tx.trx_id)}/review`, { method: 'POST', body: { reason: why } });
    toast(t('บันทึกแล้ว'));
    route();
  } catch (err) {
    fail(err);
  }
}

async function cancelPayment(mid, p) {
  const why = await reasonDialog({
    title: t('ยกเลิกคำขอ order {order_ref}', { order_ref: p.order_ref }),
    intro: t('QR ที่ลูกค้าเปิดอยู่ยังจ่ายได้จนหมดอายุ ถ้ามีเงินเข้ามาหลังยกเลิก ระบบจะแจ้งให้ตรวจ ไม่ผูกให้อัตโนมัติ'),
    confirm: t('ยกเลิกคำขอ'), danger: true,
  });
  if (why == null) return;
  try {
    await api(`/m/${mid}/payments/${encodeURIComponent(p.id)}/cancel`, { method: 'POST', body: { reason: why } });
    toast(t('ยกเลิกคำขอแล้ว'));
    route();
  } catch (err) {
    fail(err);
  }
}

async function moveTxDialog(tx) {
  const merchants = await loadMerchants();
  const accountSel = h('select', { class: 'inp', name: 'account_id', required: true }, h('option', { value: '', text: t('เลือกร้านก่อน') }));
  const merchantSel = h('select', { class: 'inp', name: 'merchant_id', required: true },
    h('option', { value: '', text: t('เลือกร้าน') }), merchants.map((m) => h('option', { value: m.id, text: `${m.name} (${m.code})` })));
  merchantSel.addEventListener('change', async () => {
    accountSel.replaceChildren(h('option', { value: '', text: t('กำลังโหลด…') }));
    if (!merchantSel.value) return;
    try {
      const { data } = await api(`/merchants/${merchantSel.value}/accounts`);
      // the money is at the bank whose bot reported it: only that bank's accounts can take it
      const same = data.filter((a) => (a.bank ?? 'ABA') === (tx.bank ?? 'ABA'));
      accountSel.replaceChildren(h('option', { value: '', text: same.length ? t('เลือกบัญชี') : t('ร้านนี้ไม่มีบัญชี {bank}', { bank: bankLabel(tx.bank) }) }),
        ...same.map((a) => h('option', { value: a.id, text: `${a.label} (${a.khqr_name}) · ${bankLabel(a.bank)}` })));
    } catch (err) {
      fail(err);
    }
  });
  const form = h('form', { class: 'form', novalidate: true },
    h('p', { class: 'note', text: t('ย้ายเงิน {money} (Trx {trx_id} · {bank}) ไปที่ร้านและบัญชีที่ถูกต้อง ยอดเงินและข้อมูลจากธนาคารไม่เปลี่ยน', { money: money(tx.amount, tx.currency), trx_id: tx.trx_id, bank: bankLabel(tx.bank) }) }),
    field(t('ร้าน'), merchantSel),
    field(t('บัญชีธนาคาร'), accountSel),
    field(t('เหตุผล'), h('textarea', { class: 'inp', name: 'reason', rows: 2, maxlength: 500, required: true })),
    formMsg(),
    h('div', { class: 'modal-foot' }, h('button', { class: 'btn primary', type: 'submit' }, t('ย้ายรายการ'))));
  const m = modal({ title: t('ย้ายรายการเงินไปร้าน'), content: form });
  onSubmit(form, async (fd) => {
    const reason = String(fd.get('reason') ?? '').trim();
    if (!fd.get('merchant_id') || !fd.get('account_id')) throw new Error(t('เลือกร้านและบัญชี'));
    if (reason.length < 3) throw new Error(t('ใส่เหตุผลอย่างน้อย 3 ตัวอักษร'));
    await api(`/transactions/${encodeURIComponent(tx.trx_id)}/move`, {
      method: 'POST', body: { merchant_id: Number(fd.get('merchant_id')), account_id: Number(fd.get('account_id')), reason },
    });
    m.close();
    toast(t('ย้ายรายการแล้ว'));
    route();
  });
}

// ---------- date range + chart ----------

function rangeOf(preset) {
  const today = todayKey();
  switch (preset) {
    case 'today': return { from: today, to: today };
    case '7d': return { from: addDays(today, -6), to: today };
    case 'month': return { from: `${today.slice(0, 8)}01`, to: today };
    default: return { from: addDays(today, -29), to: today };
  }
}
function currentRange(state = S.range) {
  return state.preset === 'custom' && state.from && state.to ? { from: state.from, to: state.to } : rangeOf(state.preset);
}

/** Date presets and a custom range; only: the preset keys offered (the rest are left out). */
function rangePicker(onChange, state = S.range, { only = null } = {}) {
  const presets = [['today', t('วันนี้')], ['7d', t('7 วัน')], ['30d', t('30 วัน')], ['month', t('เดือนนี้')], ['custom', t('กำหนดเอง')]]
    .filter(([key]) => !only || only.includes(key));
  if (only && !only.includes(state.preset)) state.preset = only.at(-1);
  const r = currentRange(state);
  const from = input({ type: 'date', value: r.from, max: todayKey(), 'aria-label': t('ตั้งแต่วันที่') });
  const to = input({ type: 'date', value: r.to, max: todayKey(), 'aria-label': t('ถึงวันที่') });
  const dates = h('div', { class: 'dates', hidden: state.preset !== 'custom' }, from, h('span', { class: 'muted', text: t('ถึง') }), to);
  const chips = presets.map(([key, label]) => h('button', {
    class: 'chip', type: 'button', 'aria-pressed': String(state.preset === key),
    on: {
      click: () => {
        state.preset = key;
        if (key === 'custom') Object.assign(state, { from: from.value, to: to.value });
        for (const c of chips) c.setAttribute('aria-pressed', String(c === chipOf(key)));
        dates.hidden = key !== 'custom';
        if (key !== 'custom') onChange(currentRange(state));
      },
    },
  }, label));
  const chipOf = (key) => chips[presets.findIndex(([k]) => k === key)];
  const apply = () => {
    if (!from.value || !to.value || from.value > to.value) return;
    Object.assign(state, { preset: 'custom', from: from.value, to: to.value });
    onChange(currentRange(state));
  };
  from.addEventListener('change', apply);
  to.addEventListener('change', apply);
  return h('div', { class: 'toolbar', role: 'group', 'aria-label': t('ช่วงวันที่') }, h('div', { class: 'chips' }, chips), dates);
}

function niceScale(max) {
  if (!(max > 0)) return { top: 1, step: 0.25 };
  const raw = max / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * mag;
  return { step, top: step * Math.ceil(max / step - 1e-9) };
}

/** The chart's default single series: all money received. */
const ALL_MONEY = [{ key: 'all', cls: '', label: null, total: (r) => r.total, count: (r) => r.count }];

/**
 * One currency (no dual axis): money received per day (per month for long ranges). With several series the bars
 * stack bottom-up in series order with a 2px gap and a legend; the tooltip and the table list every series.
 */
function dailyChart({ rows, from, to, currency, series = ALL_MONEY }) {
  const multi = series.length > 1;
  const zero = () => series.map(() => ({ total: 0, count: 0 }));
  const byDay = new Map();
  for (const r of rows) {
    if (r.currency !== currency) continue;
    const parts = byDay.get(r.day) ?? zero();
    series.forEach((sr, k) => {
      parts[k].total += Number(sr.total(r) ?? 0);
      parts[k].count += Number(sr.count(r) ?? 0);
    });
    byDay.set(r.day, parts);
  }
  const days = [];
  for (let d = from; d <= to && days.length < 400; d = addDays(d, 1)) days.push(d);
  const monthly = days.length > 92;
  let buckets;
  if (monthly) {
    const months = new Map();
    for (const d of days) {
      const key = d.slice(0, 7);
      const name = F.month.format(new Date(`${key}-15T12:00:00Z`));
      const b = months.get(key) ?? { key, label: name, long: name, parts: zero() };
      byDay.get(d)?.forEach((p, k) => {
        b.parts[k].total += p.total;
        b.parts[k].count += p.count;
      });
      months.set(key, b);
    }
    buckets = [...months.values()];
  } else {
    buckets = days.map((d) => ({ key: d, label: dayLabel(d), long: F.dayLong.format(new Date(`${d}T12:00:00Z`)), parts: byDay.get(d) ?? zero() }));
  }
  for (const b of buckets) {
    b.total = b.parts.reduce((a, p) => a + p.total, 0);
    b.count = b.parts.reduce((a, p) => a + p.count, 0);
  }
  const seriesSum = series.map((_, k) => buckets.reduce((a, b) => a + b.parts[k].total, 0));
  const sum = seriesSum.reduce((a, v) => a + v, 0);
  const max = Math.max(0, ...buckets.map((b) => b.total));
  const peak = buckets.find((b) => b.total === max);

  const wrap = h('div', { class: 'chart' });
  const tip = h('div', { class: 'tip', hidden: true, role: 'presentation' });
  const plotBox = h('div');
  const tableBox = h('div', { class: 'chart-table', hidden: true });
  const toggle = h('button', { class: 'btn sm quiet', type: 'button', 'aria-pressed': 'false' }, t('ดูเป็นตาราง'));
  toggle.addEventListener('click', () => {
    const showTable = tableBox.hidden;
    tableBox.hidden = !showTable;
    plotBox.hidden = showTable;
    toggle.setAttribute('aria-pressed', String(showTable));
    toggle.textContent = showTable ? t('ดูเป็นกราฟ') : t('ดูเป็นตาราง');
  });
  const swatch = (k) => h('i', { class: `key ${series[k].cls}` });
  wrap.append(...nodes(
    h('div', { class: 'chart-head' },
      h('h3', monthly ? t('เงินเข้ารายเดือน · {currency}', { currency }) : t('เงินเข้ารายวัน · {currency}', { currency })),
      h('span', { class: 'muted small', text: t('รวม {money}', { money: money(sum, currency) }) }), toggle),
    multi ? h('div', { class: 'legend' }, series.map((sr, k) => h('span', { class: 'legend-item' },
      swatch(k), h('span', { text: t(sr.label) }), h('b', { text: money(seriesSum[k], currency) })))) : null,
    plotBox, tableBox, tip));
  const cell = (p) => h('td', { class: 'money' }, money(p.total, currency), h('small', { class: 'cnt', text: t('{int} รายการ', { int: int(p.count) }) }));
  tableBox.append(h('table', { class: 'table' },
    h('thead', null, h('tr', null, h('th', { text: monthly ? t('เดือน') : t('วันที่') }),
      multi ? series.map((sr) => h('th', { class: 'r', text: t(sr.label) })) : h('th', { class: 'r', text: t('รายการ') }),
      h('th', { class: 'r', text: t('ยอดรวม') }))),
    h('tbody', null, [...buckets].reverse().map((b) => h('tr', null, h('td', { text: b.long }),
      multi ? [...b.parts.map(cell), cell(b)] : [h('td', { class: 'r num', text: int(b.count) }), h('td', { class: 'money', text: money(b.total, currency) })])))));

  const { top, step } = niceScale(max);
  const ticks = [];
  for (let v = 0; v <= top + step / 2; v += step) ticks.push(v);
  const fmtTick = (v) => (v >= 10_000 ? compact(v) : v.toLocaleString('en-US', { maximumFractionDigits: step < 1 ? 2 : 0 }));
  let focusIndex = -1;

  const draw = (width) => {
    tip.hidden = true;
    const H = 210;
    const M = { t: 24, r: 6, b: 26, l: Math.max(...ticks.map((v) => fmtTick(v).length)) * 7 + 12 };
    const plotW = Math.max(40, width - M.l - M.r);
    const plotH = H - M.t - M.b;
    const band = plotW / buckets.length;
    const barW = Math.max(1, Math.min(24, band - 2));
    const y = (v) => M.t + plotH * (1 - v / top);
    const every = Math.max(1, Math.ceil(46 / band));
    const svg = s('svg', {
      viewBox: `0 0 ${width} ${H}`, width, height: H, tabindex: 0, role: 'img',
      'aria-label': peak && max > 0
        ? t('เงินเข้า {currency} {count} ช่วง รวม {total} สูงสุด {max} ({when}) ใช้ปุ่มลูกศรเพื่ออ่านทีละวัน', { currency, count: buckets.length, total: money(sum, currency), max: money(max, currency), when: peak.long })
        : t('เงินเข้า {currency} {count} ช่วง รวม {total} ใช้ปุ่มลูกศรเพื่ออ่านทีละวัน', { currency, count: buckets.length, total: money(sum, currency) }),
    });
    for (const v of ticks) {
      const yy = Math.round(y(v)) + 0.5;
      svg.append(s('line', { class: v === 0 ? 'baseline' : 'gridline', x1: M.l, x2: width - M.r, y1: yy, y2: yy }),
        s('text', { class: 'tick', x: M.l - 8, y: yy + 4, 'text-anchor': 'end' }, fmtTick(v)));
    }
    buckets.forEach((b, i) => {
      const x = M.l + i * band + (band - barW) / 2;
      const last = b.parts.reduce((topK, p, k) => (p.total > 0 ? k : topK), -1);
      let cum = 0;
      b.parts.forEach((p, k) => {
        if (!(p.total > 0)) return;
        const bottom = y(cum) - (cum > 0 ? 2 : 0); // 2px of surface between stacked segments
        cum += p.total;
        const hgt = Math.max(1, bottom - y(cum));
        const r = k === last ? Math.min(4, barW / 2, hgt) : 0; // only the top of the stack is rounded
        const topY = bottom - hgt;
        svg.append(s('path', {
          class: `bar ${series[k].cls}`.trim(), 'data-i': i,
          d: `M${x},${bottom}V${topY + r}Q${x},${topY} ${x + r},${topY}H${x + barW - r}Q${x + barW},${topY} ${x + barW},${topY + r}V${bottom}Z`,
        }));
      });
      if (i % every === 0 && (buckets.length - i > every / 2 || i === 0)) {
        svg.append(s('text', { class: 'tick', x: M.l + i * band + band / 2, y: H - 8, 'text-anchor': 'middle' }, b.label));
      }
      svg.append(s('rect', { class: 'hit', 'data-i': i, x: M.l + i * band, y: M.t, width: band, height: plotH }));
    });
    if (peak && max > 0) {
      const i = buckets.indexOf(peak);
      const cx = M.l + i * band + band / 2;
      const anchor = cx > width - 60 ? 'end' : cx < M.l + 40 ? 'start' : 'middle';
      svg.append(s('text', { class: 'vlabel', x: anchor === 'end' ? cx + barW / 2 : anchor === 'start' ? cx - barW / 2 : cx, y: y(max) - 8, 'text-anchor': anchor }, money(max, currency)));
    }
    const show = (i) => {
      const b = buckets[i];
      if (!b) return;
      focusIndex = i;
      for (const bar of svg.querySelectorAll('.bar')) bar.classList.toggle('dim', Number(bar.dataset.i) !== i);
      tip.replaceChildren(...nodes(h('b', { text: money(b.total, currency) }), h('span', { text: t('{long} · {int} รายการ', { long: b.long, int: int(b.count) }) }),
        multi ? b.parts.map((p, k) => h('span', { class: 'tip-row' }, swatch(k),
          `${t(series[k].label)}: ${money(p.total, currency)} · ${t('{int} รายการ', { int: int(p.count) })}`)) : null));
      tip.hidden = false;
      const cx = M.l + i * band + band / 2;
      const tw = tip.offsetWidth;
      tip.style.left = `${Math.min(Math.max(cx, tw / 2), width - tw / 2)}px`;
      tip.style.top = `${Math.min(y(b.total), M.t + plotH - 4) + plotBox.offsetTop}px`;
    };
    const hide = () => {
      tip.hidden = true;
      for (const bar of svg.querySelectorAll('.bar')) bar.classList.remove('dim');
    };
    svg.addEventListener('pointermove', (e) => {
      const i = Number(e.target?.dataset?.i);
      if (Number.isInteger(i)) show(i);
    });
    svg.addEventListener('pointerleave', hide);
    svg.addEventListener('blur', hide);
    svg.addEventListener('focus', () => show(focusIndex >= 0 ? focusIndex : buckets.length - 1));
    svg.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        show(Math.min(buckets.length - 1, Math.max(0, (focusIndex < 0 ? buckets.length - 1 : focusIndex) + (e.key === 'ArrowLeft' ? -1 : 1))));
      } else if (e.key === 'Escape') hide();
    });
    plotBox.replaceChildren(svg);
  };

  let lastWidth = 0;
  const ro = new ResizeObserver((entries) => {
    const w = Math.round(entries[0].contentRect.width);
    if (w > 0 && Math.abs(w - lastWidth) > 4) {
      lastWidth = w;
      draw(w);
    }
  });
  ro.observe(plotBox);
  return wrap;
}

let trendIds = 0;

/**
 * The dashboard's chart, one currency: a smooth line per series (matched / not matched) with a soft fill under it
 * and, when the buckets carry averages, a dashed line per series for its 7-day average. Points sit on the bucket
 * positions from the left edge to the right one. mode: 'hour' | 'day' | 'month' (trend.js buckets); nowKey: the hour
 * still running (its tooltip says so).
 */
function trendChart({ title, buckets, series, currency, mode, nowKey = null }) {
  const uid = ++trendIds;
  const n = buckets.length;
  const withAvg = buckets.some((b) => b.avg);
  const hh = (key) => key.slice(11, 13);
  const short = (key) => (mode === 'hour' ? `${hh(key)}:00` : mode === 'day' ? dayLabel(key) : F.month.format(new Date(`${key}-15T12:00:00Z`)));
  const long = (key) => {
    if (mode === 'day') return F.dayLong.format(new Date(`${key}T12:00:00Z`));
    if (mode === 'month') return short(key);
    const at = `${dayLabel(key.slice(0, 10))} ${hh(key)}:00`;
    return key === nowKey ? t('{time} – ถึงตอนนี้', { time: at }) : `${at}–${String((Number(hh(key)) + 1) % 24).padStart(2, '0')}:00`;
  };
  const seriesSum = series.map((_, k) => buckets.reduce((a, b) => a + b.parts[k].total, 0));
  const sum = seriesSum.reduce((a, v) => a + v, 0);
  const max = Math.max(0, ...buckets.flatMap((b) => [...b.parts.map((p) => p.total), ...(b.avg ?? [])]));
  const avgLabel = (k) => t('{label} เฉลี่ย 7 วัน', { label: t(series[k].label) });
  const swatch = (k) => h('i', { class: `key ${series[k].cls}` });
  const dash = (k) => h('i', { class: `key-dash ${series[k].cls}` });

  const wrap = h('div', { class: 'chart trend' });
  const tip = h('div', { class: 'tip', hidden: true, role: 'presentation' });
  const plotBox = h('div');
  const tableBox = h('div', { class: 'chart-table', hidden: true });
  const toggle = h('button', { class: 'btn sm quiet', type: 'button', 'aria-pressed': 'false' }, t('ดูเป็นตาราง'));
  toggle.addEventListener('click', () => {
    const showTable = tableBox.hidden;
    tableBox.hidden = !showTable;
    plotBox.hidden = showTable;
    toggle.setAttribute('aria-pressed', String(showTable));
    toggle.textContent = showTable ? t('ดูเป็นกราฟ') : t('ดูเป็นตาราง');
  });
  wrap.append(...nodes(
    h('div', { class: 'chart-head' },
      h('h3', { text: title }),
      h('div', { class: 'legend' },
        series.map((sr, k) => h('span', { class: 'legend-item' }, swatch(k), h('span', { text: t(sr.label) }), h('b', { text: money(seriesSum[k], currency) }))),
        withAvg ? series.map((_, k) => h('span', { class: 'legend-item' }, dash(k), h('span', { text: avgLabel(k) }))) : null),
      h('span', { class: 'muted small', text: t('รวม {money}', { money: money(sum, currency) }) }), toggle),
    plotBox, tableBox, tip));
  const cell = (p) => h('td', { class: 'money' }, money(p.total, currency), h('small', { class: 'cnt', text: t('{int} รายการ', { int: int(p.count) }) }));
  const both = (b) => ({ total: b.parts.reduce((a, p) => a + p.total, 0), count: b.parts.reduce((a, p) => a + p.count, 0) });
  tableBox.append(h('table', { class: 'table' },
    h('thead', null, h('tr', null, h('th', { text: mode === 'hour' ? t('เวลา') : mode === 'day' ? t('วันที่') : t('เดือน') }),
      series.map((sr) => h('th', { class: 'r', text: t(sr.label) })), h('th', { class: 'r', text: t('ยอดรวม') }))),
    h('tbody', null, [...buckets].reverse().map((b) => h('tr', null, h('td', { text: long(b.key) }), b.parts.map(cell), cell(both(b)))))));

  const { top, step } = niceScale(max);
  const ticks = [];
  for (let v = 0; v <= top + step / 2; v += step) ticks.push(v);
  const fmtTick = (v) => (v >= 10_000 ? compact(v) : v.toLocaleString('en-US', { maximumFractionDigits: step < 1 ? 2 : 0 }));
  let focusIndex = -1;

  const draw = (width) => {
    tip.hidden = true;
    const H = 260;
    const M = { t: 14, r: 16, b: 28, l: Math.max(...ticks.map((v) => fmtTick(v).length)) * 7 + 14 };
    const plotW = Math.max(40, width - M.l - M.r);
    const plotH = H - M.t - M.b;
    const stepX = n > 1 ? plotW / (n - 1) : 0;
    const x = (i) => (n > 1 ? M.l + i * stepX : M.l + plotW / 2);
    const y = (v) => M.t + plotH * (1 - v / top);
    const svg = s('svg', {
      viewBox: `0 0 ${width} ${H}`, width, height: H, tabindex: 0, role: 'img',
      'aria-label': t('กราฟเงินเข้า {currency} {count} ช่วง รวม {total} ใช้ปุ่มลูกศรเพื่ออ่านทีละช่วง', { currency, count: n, total: money(sum, currency) }),
    });
    // the fills fade from the series colour at the top of the plot to nothing at the axis
    svg.append(s('defs', null, series.map((sr, k) => s('linearGradient', {
      id: `trend-${uid}-${k}`, class: sr.cls, gradientUnits: 'userSpaceOnUse', x1: 0, y1: M.t, x2: 0, y2: M.t + plotH,
    }, s('stop', { offset: 0, class: 'g-top' }), s('stop', { offset: 1, class: 'g-bottom' })))));
    for (const v of ticks) {
      const yy = Math.round(y(v)) + 0.5;
      svg.append(s('line', { class: v === 0 ? 'baseline' : 'gridline', x1: M.l, x2: width - M.r, y1: yy, y2: yy }),
        s('text', { class: 'tick', x: M.l - 8, y: yy + 4, 'text-anchor': 'end' }, fmtTick(v)));
    }
    // x labels: hours on round clock hours (every 1, 2, 3, 4, 6 or 12 as the width allows), days and months every k-th
    const every = Math.max(1, Math.ceil(52 / Math.max(stepX, 1)));
    const hourEvery = [1, 2, 3, 4, 6, 12].find((v) => v >= every) ?? 12;
    buckets.forEach((b, i) => {
      const shown = mode === 'hour' ? Number(hh(b.key)) % hourEvery === 0 : i % every === 0 && (n - i > every / 2 || i === 0);
      if (!shown) return;
      const anchor = n > 1 && i === n - 1 ? 'end' : n > 1 && i === 0 ? 'start' : 'middle';
      svg.append(s('text', { class: 'tick', x: x(i), y: H - 8, 'text-anchor': anchor }, short(b.key)));
    });
    const points = (pick) => buckets.map((b, i) => ({ x: x(i), y: y(pick(b)) }));
    const base = y(0);
    series.forEach((sr, k) => {
      const line = monotonePath(points((b) => b.parts[k].total));
      svg.append(s('path', { class: `area ${sr.cls}`, d: `${line}L${x(n - 1)},${base}L${x(0)},${base}Z`, fill: `url(#trend-${uid}-${k})` }));
    });
    if (withAvg) series.forEach((sr, k) => svg.append(s('path', { class: `avg ${sr.cls}`, d: monotonePath(points((b) => b.avg?.[k] ?? 0)) })));
    series.forEach((sr, k) => svg.append(s('path', { class: `line ${sr.cls}`, d: monotonePath(points((b) => b.parts[k].total)) })));
    const guide = s('line', { class: 'guide', x1: 0, x2: 0, y1: M.t, y2: M.t + plotH, visibility: 'hidden' });
    const dots = series.map((sr) => s('circle', { class: `dot ${sr.cls}`, r: 4, cx: 0, cy: 0, visibility: 'hidden' }));
    svg.append(guide, ...dots, s('rect', { class: 'hit', x: M.l, y: M.t, width: plotW, height: plotH }));

    const show = (i) => {
      const b = buckets[i];
      if (!b) return;
      focusIndex = i;
      for (const [k, v] of [['x1', x(i)], ['x2', x(i)], ['visibility', 'visible']]) guide.setAttribute(k, v);
      dots.forEach((dot, k) => {
        for (const [a, v] of [['cx', x(i)], ['cy', y(b.parts[k].total)], ['visibility', 'visible']]) dot.setAttribute(a, v);
      });
      tip.replaceChildren(...nodes(h('b', { text: long(b.key) }),
        b.parts.map((p, k) => h('span', { class: 'tip-row' }, swatch(k),
          `${t(series[k].label)}: ${money(p.total, currency)} · ${t('{int} รายการ', { int: int(p.count) })}`)),
        b.avg ? b.avg.map((a, k) => h('span', { class: 'tip-row' }, dash(k), `${avgLabel(k)}: ${money(a, currency)}`)) : null));
      tip.hidden = false;
      const tw = tip.offsetWidth;
      tip.style.left = `${Math.min(Math.max(x(i), tw / 2), width - tw / 2)}px`;
      tip.style.top = `${Math.min(...b.parts.map((p) => y(p.total))) + plotBox.offsetTop}px`;
    };
    const hide = () => {
      tip.hidden = true;
      guide.setAttribute('visibility', 'hidden');
      for (const dot of dots) dot.setAttribute('visibility', 'hidden');
    };
    svg.addEventListener('pointermove', (e) => {
      const px = (e.clientX - svg.getBoundingClientRect().left) * (width / (svg.getBoundingClientRect().width || width));
      if (n > 0) show(n > 1 ? Math.min(n - 1, Math.max(0, Math.round((px - M.l) / stepX))) : 0);
    });
    svg.addEventListener('pointerleave', hide);
    svg.addEventListener('blur', hide);
    svg.addEventListener('focus', () => show(focusIndex >= 0 ? focusIndex : n - 1));
    svg.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        show(Math.min(n - 1, Math.max(0, (focusIndex < 0 ? n - 1 : focusIndex) + (e.key === 'ArrowLeft' ? -1 : 1))));
      } else if (e.key === 'Escape') hide();
    });
    plotBox.replaceChildren(svg);
  };

  let lastWidth = 0;
  const ro = new ResizeObserver((entries) => {
    const w = Math.round(entries[0].contentRect.width);
    if (w > 0 && Math.abs(w - lastWidth) > 4) {
      lastWidth = w;
      draw(w);
    }
  });
  ro.observe(plotBox);
  return wrap;
}

/** The dashboard's chart from its answer: by the hour for one day (the last 24 hours today), by the day, by the month above 92 days. */
function dashboardTrend(data, currency) {
  const r = data.range;
  const series = MATCH_SERIES;
  if (data.hourly) {
    const buckets = hourBuckets({ start: data.hourly.start, rows: data.hourly.rows, currency, series });
    const today = r.to === todayKey();
    return trendChart({
      title: today ? t('24 ชั่วโมงล่าสุด · {currency}', { currency }) : t('รายชั่วโมง {day} · {currency}', { day: dayLabel(r.from), currency }),
      buckets, series, currency, mode: 'hour', nowKey: today ? buckets.at(-1).key : null,
    });
  }
  const days = (Date.parse(`${r.to}T00:00:00Z`) - Date.parse(`${r.from}T00:00:00Z`)) / 86_400_000 + 1;
  if (days > 92) {
    return trendChart({ title: t('เงินเข้ารายเดือน · {currency}', { currency }), buckets: monthBuckets({ from: r.from, to: r.to, rows: data.daily, currency, series }), series, currency, mode: 'month' });
  }
  return trendChart({
    title: t('เงินเข้ารายวัน · {currency}', { currency }),
    buckets: dayBuckets({ from: r.from, to: r.to, rows: data.daily, prior: data.daily_prior ?? [], currency, series }), series, currency, mode: 'day',
  });
}

// ---------- dashboard ----------

const MATCH_SERIES = [
  { key: 'matched', cls: 's-matched', label: tk('จับคู่สำเร็จ'), total: (r) => r.matched_total, count: (r) => r.matched_count },
  { key: 'unmatched', cls: 's-unmatched', label: tk('ยังไม่จับคู่'), total: (r) => r.unmatched_total, count: (r) => r.unmatched_count },
];
const OUTCOMES = [
  { key: 'paid', cls: 's-paid', label: tk('ชำระแล้ว') },
  { key: 'pending', cls: 's-pending', label: tk('รอจ่าย') },
  { key: 'expired', cls: 's-expired', label: tk('หมดอายุ') },
  { key: 'cancelled', cls: 's-cancelled', label: tk('ยกเลิก@@status') },
];

/** Share in whole percent; a tiny non-zero share is "<1%" and an almost-whole one ">99%", never a misleading 0 or 100. */
function pct(n, of) {
  if (!(of > 0)) return '—';
  const v = Math.round((n / of) * 100);
  if (n > 0 && v === 0) return '<1%';
  if (n < of && v === 100) return '>99%';
  return `${v}%`;
}

/** A part-to-whole bar: segments sized by value (a sliver stays visible), 2px apart. */
function segBar(parts, label) {
  return h('div', { class: 'segbar', role: 'img', 'aria-label': label },
    parts.filter((p) => p.n > 0).map((p) => h('i', { class: p.cls, ref: (el) => { el.style.flexGrow = String(p.n); } })));
}

/** range: the dashboard's; when it is today alone, the superadmin's fee tile is the "today against yesterday" tile. */
function kpiTiles(m, range = null) {
  const cur = m.currency;
  const todayOnly = Boolean(m.today) && range?.from === m.today.day && range?.to === m.today.day;
  const n = m.received.count;
  const tile = (key, label, part, sub, cls = null, tone = '') => h('div', { class: 'kpi', 'data-kpi': key },
    h('span', { class: 'kpi-label' }, cls ? h('i', { class: `key ${cls}` }) : null, h('span', { text: label })),
    h('b', { class: 'kpi-value', text: money(part.total, cur) }),
    h('span', { class: `kpi-sub ${tone}`.trim(), text: sub }));
  const share = (part) => t('{int} รายการ · {pct} ของทั้งหมด', { int: int(part.count), pct: pct(part.count, n) });
  return h('div', { class: 'kpis' },
    tile('received', t('เงินเข้า'), m.received, n ? t('{int} รายการ · เฉลี่ย {money}', { int: int(n), money: money(Number(m.received.total) / n, cur) }) : t('{int} รายการ', { int: 0 })),
    tile('matched', t('จับคู่สำเร็จ'), m.matched, share(m.matched), 's-matched'),
    tile('unmatched', t('ยังไม่จับคู่'), m.unmatched, share(m.unmatched), 's-unmatched'),
    tile('review', t('ต้องตรวจ'), m.review, m.review.count ? t('{int} รายการ ชื่อร้านไม่ตรงกับบัญชี', { int: int(m.review.count) }) : t('ไม่มีรายการที่ต้องตรวจ'),
      null, m.review.count ? 'err' : ''),
    // the superadmin's answer only carries fees
    m.received.fee === undefined ? null
      : todayOnly ? feeTodayTile(m) : tile('fee', t('ค่าธรรมเนียม'), { total: m.received.fee }, feeSplit(m, cur)));
}

/** "จับคู่สำเร็จ $x · ยังไม่จับคู่ $y": how the fees of received money split (superadmin). */
const feeSplit = (x, cur) => t('จับคู่สำเร็จ {a} · ยังไม่จับคู่ {b}', { a: money(x.matched.fee, cur), b: money(x.unmatched.fee, cur) });

/** Matched against not matched, by number of payments and by money. */
function matchShare(m) {
  const cur = m.currency;
  const row = (label, a, b) => h('div', { class: 'share-row' },
    h('span', { class: 'share-label', text: label }),
    h('b', { class: 'num', text: pct(a, a + b) }),
    segBar([{ n: a, cls: 's-matched' }, { n: b, cls: 's-unmatched' }],
      `${label}: ${t('จับคู่สำเร็จ')} ${pct(a, a + b)}, ${t('ยังไม่จับคู่')} ${pct(b, a + b)}`),
    h('b', { class: 'num', text: pct(b, a + b) }));
  return h('div', { class: 'share', 'data-chart': 'share' },
    row(t('จำนวนรายการ'), m.matched.count, m.unmatched.count),
    row(t('ยอดเงิน'), Number(m.matched.total), Number(m.unmatched.total)),
    h('div', { class: 'legend' }, MATCH_SERIES.map((sr) => h('span', { class: 'legend-item' },
      h('i', { class: `key ${sr.cls}` }), h('span', { text: t(sr.label) }),
      h('b', { text: t('{int} รายการ', { int: int(m[sr.key].count) }) }), h('span', { text: money(m[sr.key].total, cur) })))));
}

/** What happened to the payment requests created in the range. */
function outcomeBar(req) {
  if (!req.created) return empty(t('ยังไม่มีคำขอชำระเงินในช่วงนี้'), t('เว็บไซต์ของร้านสร้างคำขอผ่าน API'));
  const parts = OUTCOMES.map((o) => ({ ...o, n: req[o.key] ?? 0 }));
  return h('div', { class: 'outcomes', 'data-chart': 'outcomes' },
    h('p', { class: 'outcome-head' }, h('b', { class: 'num', text: pct(req.paid, req.created) }),
      h('span', { text: t('ชำระแล้วจาก {int} คำขอ', { int: int(req.created) }) })),
    segBar(parts, parts.map((p) => `${t(p.label)} ${int(p.n)}`).join(', ')),
    h('ul', { class: 'legend legend-list' }, parts.map((p) => h('li', { class: 'legend-item' },
      h('i', { class: `key ${p.cls}` }), h('span', { text: t(p.label) }), h('b', { class: 'num', text: int(p.n) }), h('span', { class: 'muted', text: pct(p.n, req.created) })))));
}

/** Shops ranked by money received in one currency (platform only). */
function topShops(list, currency) {
  const rows = list.filter((x) => x.currency === currency);
  if (!rows.length) return empty(t('ยังไม่มีเงินเข้าในช่วงนี้'));
  const max = Math.max(...rows.map((x) => Number(x.total)));
  return h('ol', { class: 'ranks' }, rows.map((x) => h('li', null,
    h('div', { class: 'rank-head' },
      canOpenShops() ? h('a', { class: 'rank-name', href: `#/m/${x.merchant_id}`, text: x.name }) : h('span', { class: 'rank-name', text: x.name }),
      h('span', { class: 'muted small num', text: t('{int} รายการ', { int: int(x.count) }) }),
      h('b', { class: 'num', text: money(x.total, currency) })),
    h('div', { class: 'rank-bar' }, h('i', { ref: (el) => { el.style.width = `${max > 0 ? Math.max(0.5, (Number(x.total) / max) * 100) : 0}%`; } })))));
}

/**
 * A shop's money per bank account in one currency (the dashboard's rows, most money first): logo, bank and account
 * name, the amount and its share of the shop's money, a bar on the shop's total (matched / not matched; a part under
 * 0.5% is left to the text), the facts, and a link to that account's statement (or its received list); a total row
 * that equals the "เงินเข้า" tile.
 */
function accountSplit(m, data, ctx) {
  const cur = m.currency;
  const whole = Number(m.received.total);
  const share = (v) => (whole > 0 ? (Number(v) / whole) * 100 : 0);
  const { from, to } = data.range;
  const link = (id, name) => {
    // only where the page it opens can show its account filter (accountOptions needs accounts.view): without it,
    // a list of one account's money would look like the whole shop's
    if (!can('accounts.view')) return null;
    const q = `?account=${id}&from=${from}&to=${to}`;
    // every row has the same link text: screen readers also get the account's name; the arrow is decoration
    const label = (text) => [text, h('span', { 'aria-hidden': 'true', text: ' →' }), h('span', { class: 'sr', text: ` ${name}` })];
    if (can('reports.view') && can('transactions.view')) {
      // the statement shows this currency (the report pages share one currency choice)
      return h('a', { class: 'accsum-link', href: reportHref(ctx, 'statement', q), on: { click: () => { S.reportCurrency = cur; } } }, label(t('รายการเดินบัญชี')));
    }
    return can('transactions.view') ? h('a', { class: 'accsum-link', href: `#${ctx.base}/transactions${q}` }, label(t('เงินเข้า'))) : null;
  };
  const row = (x) => {
    const a = data.accounts.find((y) => y.id === x.id); // none: payments without one of the shop's accounts
    const logo = a ? S.features?.bank_logos?.[a.bank] : null;
    const name = a ? `${bankLabel(a.bank)} · ${a.label}` : t('ไม่ระบุบัญชี');
    const ofShop = pct(Number(x.received.total), whole);
    const part = (cls, label, p) => h('span', null, h('i', { class: `key ${cls}` }), label, ' ', h('b', { class: 'num', text: money(p.total, cur) }), ` · ${int(p.count)}`);
    return h('li', { class: 'accsum-row', 'data-account': x.id ?? '' },
      h('div', { class: 'accsum-name' },
        logo ? h('img', { src: logo, alt: '', width: 32, height: 32 }) : h('span', { class: 'accsum-nologo', 'aria-hidden': 'true' }),
        h('span', { class: 'accsum-id' }, h('b', { text: a ? bankLabel(a.bank) : name }), a ? h('span', { class: 'muted', text: a.label }) : null),
        a?.status === 'disabled' ? badge(labelPair(ACCOUNT_STATUS, 'disabled')) : null),
      h('div', { class: 'accsum-amt' },
        h('b', { class: 'num', text: money(x.received.total, cur) }),
        h('span', { class: 'num', text: t('{int} รายการ · {pct} ของยอด', { int: int(x.received.count), pct: ofShop }) })),
      h('div', {
        class: 'accsum-bar', role: 'img',
        'aria-label': t('{name}: {pct} ของยอดทั้งร้าน · จับคู่สำเร็จ {a} · ยังไม่จับคู่ {b}', { name, pct: ofShop, a: money(x.matched.total, cur), b: money(x.unmatched.total, cur) }),
      }, [['s-matched', x.matched], ['s-unmatched', x.unmatched]].filter(([, p]) => share(p.total) >= 0.5)
        .map(([cls, p]) => h('i', { class: cls, ref: (el) => { el.style.width = `${share(p.total)}%`; } }))),
      h('div', { class: 'accsum-facts' },
        part('s-matched', t('จับคู่สำเร็จ'), x.matched),
        part('s-unmatched', t('ยังไม่จับคู่'), x.unmatched),
        x.review.count ? h('span', { class: 'err' }, t('ต้องตรวจ'), ' ', h('b', { class: 'num', text: int(x.review.count) })) : null,
        x.requests.created ? h('span', { text: t('คำขอที่ลูกค้าจ่าย {paid}/{created} ({pct})', { paid: int(x.requests.paid), created: int(x.requests.created), pct: pct(x.requests.paid, x.requests.created) }) }) : null,
        h('span', { text: x.last_received_at ? t('เงินเข้าล่าสุด {when}', { when: when(x.last_received_at) }) : t('ยังไม่มีเงินเข้าในช่วงนี้') }),
        a ? link(x.id, name) : null));
  };
  return section({ title: t('แยกตามบัญชีธนาคาร'), en: 'Accounts', flush: true },
    h('ol', { class: 'accsum', 'data-chart': 'accounts' }, m.accounts.map(row)),
    h('div', { class: 'accsum-total' },
      h('span', { text: t('รวม {n} บัญชี', { n: int(m.accounts.filter((x) => x.id != null).length) }) }),
      h('b', { class: 'num', text: `${money(m.received.total, cur)} · ${t('{int} รายการ', { int: int(m.received.count) })}` })));
}

/** " · [logo] ABA · <account name>" after the overview's sub-title when the shop has exactly one account in use. */
const soleAccountMark = (accounts) => {
  const usable = (accounts ?? []).filter((a) => a.status !== 'disabled');
  return usable.length === 1 ? [' · ', bankMark(usable[0].bank, 20), ' · ', usable[0].label] : [];
};

function currencySwitch(currencies, selected, pick) {
  if (currencies.length < 2) return null;
  return h('div', { class: 'seg', role: 'group', 'aria-label': t('สกุลเงิน') }, currencies.map((c) => h('button', {
    type: 'button', 'data-currency': c, 'aria-pressed': String(c === selected), on: { click: () => pick(c) },
  }, c)));
}

/**
 * The numbers part of an overview page for the chosen range, one currency at a time (money is never added
 * across currencies). Redrawn only when the numbers change, so a refresh leaves the chart under the pointer alone.
 * recentOnly: the presets inside the last 30 days, no custom range (the server limits people without report rights
 * the same way). range: the page's own range state (default: the shared one). shop: { ctx, markSlot } on a shop's
 * overview: its money per bank account under the tiles, and its only account (if it has one) in markSlot.
 */
function dashboardView({ url, recentOnly = false, topSlot = null, range = null, shop = null }) {
  const switchSlot = h('div', { class: 'dash-switch' });
  const state = range ?? (recentOnly ? S.recentRange : S.range);
  const tools = h('div', { class: 'dash-tools' },
    rangePicker(() => load(), state, recentOnly ? { only: ['today', '7d', '30d'] } : {}), switchSlot);
  const body = h('div', { class: 'dash' }, skeleton(2));
  let data = null;
  let seen = '';
  let seq = 0;
  const draw = () => {
    const currencies = data.money.map((m) => m.currency); // USD before KHR (server order)
    if (!currencies.includes(S.dashCurrency)) S.dashCurrency = currencies[0] ?? null;
    const cur = S.dashCurrency;
    const m = data.money.find((x) => x.currency === cur);
    switchSlot.replaceChildren(currencySwitch(currencies, cur, (c) => {
      S.dashCurrency = c;
      draw();
    }) ?? '');
    const r = data.range;
    shop?.markSlot.replaceChildren(...nodes(soleAccountMark(data.accounts)));
    body.replaceChildren(...nodes(
      m ? kpiTiles(m, r) : section({}, empty(t('ยังไม่มีเงินเข้าในช่วงนี้'), t('เมื่อลูกค้าจ่ายผ่าน KHQR รายการจะขึ้นที่นี่ภายในไม่กี่วินาที'))),
      shop && m?.accounts?.length >= 2 ? accountSplit(m, data, shop.ctx) : null,
      m && (data.hourly || data.daily) ? section({}, h('div', { 'data-chart': 'match' }, dashboardTrend(data, cur))) : null,
      h('div', { class: 'grid2' },
        m ? section({ title: t('สัดส่วนการจับคู่'), en: 'Match rate' }, matchShare(m)) : null,
        section({ title: t('คำขอชำระเงิน'), en: 'Requests', aside: t('สร้างในช่วงนี้') }, outcomeBar(data.requests)))));
    topSlot?.replaceChildren(data.top_shops
      ? section({
        title: t('ร้านค้าที่รับเงินมากที่สุด'), en: 'Top shops',
        aside: can('platform.reports.view') ? h('a', { href: `#/reports/daily?from=${r.from}&to=${r.to}` }, t('รายงานเต็ม')) : null,
      },
        h('div', { 'data-chart': 'top-shops' }, cur ? topShops(data.top_shops, cur) : empty(t('ยังไม่มีเงินเข้าในช่วงนี้'))))
      : '');
  };
  const load = async (again = false) => {
    const mine = ++seq;
    if (!again && data) body.classList.add('loading');
    try {
      const r = currentRange(state);
      const d = await api(`${url}?from=${r.from}&to=${r.to}`);
      if (mine !== seq) return; // another range was picked meanwhile
      const json = JSON.stringify(d);
      if (json === seen) return;
      seen = json;
      data = d;
      draw();
    } catch (err) {
      if (mine === seq && !again && !err.handled) {
        seen = ''; // the next answer is drawn even when it equals the last one shown
        body.replaceChildren(errorBox(err, () => load()));
      }
    } finally {
      if (mine === seq) body.classList.remove('loading');
    }
  };
  load();
  return { tools, body, refresh: () => load(true) };
}

// ---------- report pages: daily, monthly, statement, amounts (shop and platform) ----------

/** The report API of a page: the shop's own, or every shop's. */
const reportApi = (ctx, page) => (ctx.mid ? `${ctx.base}/reports/${page}` : `/global/reports/${page}`);
/** A console link to a report page of the same side. */
const reportHref = (ctx, page, query = '') => `#${ctx.mid ? `${ctx.base}/reports` : '/reports'}/${page}${query}`;
const canExportReports = (ctx) => (ctx.mid ? can('reports.export') : can('platform.reports.view'));
/**
 * A day range passed in the address (?from=&to=, e.g. from a monthly row), or null. It is used once: it leaves the
 * address, so a later redraw of the page keeps the range picked since.
 */
const rangeFromAddress = (ctx) => {
  const [from, to] = [ctx.query.get('from'), ctx.query.get('to')];
  if (from == null && to == null) return null;
  ctx.query.delete('from');
  ctx.query.delete('to');
  const tail = ctx.query.toString();
  history.replaceState(history.state, '', `#${ctx.path}${tail ? `?${tail}` : ''}`);
  return /^\d{4}-\d{2}-\d{2}$/.test(from ?? '') && /^\d{4}-\d{2}-\d{2}$/.test(to ?? '') && from <= to ? { from, to } : null;
};
/** The shared report currency has no data here (this shop or period) while another currency has. */
const currencyMissing = (d) => d.currencies.length > 0 && !d.currencies.includes(d.currency);

/** Change from before to now: "+12%" / "−8.5%" / "ใหม่" (nothing before) / "—" (nothing either side). */
function change(now, before) {
  const a = Number(now);
  const b = Number(before);
  if (!(b > 0)) return a > 0 ? { text: t('ใหม่'), tone: 'up' } : { text: '—', tone: '' };
  const p = ((a - b) / b) * 100;
  const v = Math.abs(p) < 10 ? Math.abs(p).toFixed(1) : String(Math.round(Math.abs(p)));
  return { text: `${p > 0 ? '+' : p < 0 ? '−' : ''}${v}%`, tone: p > 0 ? 'up' : p < 0 ? 'down' : '' };
}
/** Rate cell text and tone: ≥ 90% ok, ≥ 60% wait, below err (the number is always shown). */
function rate(n, of) {
  if (!(of > 0)) return { text: '—', tone: '' };
  const p = Math.round((n / of) * 100); // the whole percent shown
  return { text: pct(n, of), tone: p >= 90 ? 'ok' : p >= 60 ? 'wait' : 'err' };
}

/** Report KPI tiles: [key, label, value, sub, swatch class]. */
const reportTiles = (tiles) => h('div', { class: 'kpis' }, tiles.map(([key, label, value, sub, cls]) => h('div', { class: 'kpi', 'data-kpi': key },
  h('span', { class: 'kpi-label' }, cls ? h('i', { class: `key ${cls}` }) : null, h('span', { text: label })),
  h('b', { class: 'kpi-value', text: value }),
  sub ? h('span', { class: 'kpi-sub', text: sub }) : null)));

/** A report table in its own scroll box: header rows, body rows (or a note when empty), an optional total row. */
function reportTable({ head, rows, foot = null, cols, emptyText, cls = '' }) {
  const thead = h('thead', null, head);
  for (const th of thead.querySelectorAll('th')) th.setAttribute('scope', th.colSpan > 1 ? 'colgroup' : 'col');
  return h('div', { class: `table-wrap${cls ? ` ${cls}-wrap` : ''}` }, h('table', { class: `table rpt ${cls}`.trim() },
    thead,
    h('tbody', null, rows.length ? rows : h('tr', null, h('td', { class: 'muted', colspan: cols, text: emptyText }))),
    foot ? h('tfoot', null, foot) : null));
}
/** Numeric cells: a "—" for zero in body rows (the total row shows the number). */
const numCell = (v, { zero = '—', cls = 'n' } = {}) => h('td', { class: cls, text: Number(v) ? int(v) : zero });
const moneyCell = (v, cur, { zero = '—', cls = 'm' } = {}) => h('td', { class: cls, text: Number(v) ? money(v, cur) : zero });
const toneCell = ({ text, tone }, cls) => h('td', { class: `n ${cls}${tone ? ` ${tone}` : ''}`, text });

/** Loads a report into slot (dimmed on reload); the switch shows the currencies with data. */
function reportLoader(ctx, { slot, curSlot, url, query, csv = null, draw }) {
  let seq = 0;
  // shown: the currency on screen when the shared choice has no data here (the choice stays for other pages)
  const load = async (shown = null) => {
    const mine = ++seq;
    if (slot.firstChild && !slot.querySelector('.skel')) slot.classList.add('loading');
    else slot.replaceChildren(skeleton(3));
    try {
      const q = query();
      const cur = shown ?? S.reportCurrency;
      if (cur) q.set('currency', cur);
      const d = await api(`${url}?${q}`);
      if (mine !== seq || !ctx.alive()) return;
      if (!shown && currencyMissing(d)) return load(d.currencies[0]);
      q.set('currency', d.currency);
      if (csv) csv.href = `/admin/api${url}.csv?${q}`;
      curSlot.replaceChildren(currencySwitch(d.currencies.includes(d.currency) ? d.currencies : [d.currency, ...d.currencies], d.currency, (c) => {
        S.reportCurrency = c;
        load();
      }) ?? '');
      slot.replaceChildren(...nodes(draw(d)));
    } catch (err) {
      if (mine === seq && !err.handled) slot.replaceChildren(errorBox(err, () => load()));
    } finally {
      if (mine === seq) slot.classList.remove('loading');
    }
  };
  return load;
}

/** Daily report: the range's money and requests per bank account (shop) or per shop (platform), against the period before. */
function reportDailyPage(ctx) {
  const state = S.reportRanges.daily;
  const given = rangeFromAddress(ctx);
  if (given) Object.assign(state, { preset: 'custom', ...given });
  const slot = h('div', { class: 'stack' });
  const curSlot = h('div', { class: 'dash-switch' });
  const csv = canExportReports(ctx) ? h('a', { class: 'btn', href: '#', download: '' }, t('ส่งออก CSV')) : null;
  const load = reportLoader(ctx, {
    slot, curSlot, csv, url: reportApi(ctx, 'daily'),
    query: () => {
      const r = currentRange(state);
      return new URLSearchParams({ from: r.from, to: r.to });
    },
    draw: (d) => [dailyTiles(d), section({ flush: true }, dailyReportTable(ctx, d))],
  });
  renderShell(ctx, pageFrame({ title: t('รายงานรายวัน'), en: 'Daily', crumb: ctx.mid ? crumbFor(ctx) : null, actions: csv },
    h('p', { class: 'note', text: ctx.mid ? t('เงินเข้าและคำขอชำระเงินแยกตามบัญชีธนาคาร เทียบกับช่วงก่อนหน้าที่ยาวเท่ากัน')
      : t('เงินเข้าและคำขอชำระเงินแยกตามร้าน เทียบกับช่วงก่อนหน้าที่ยาวเท่ากัน') }),
    h('div', { class: 'dash-tools' }, rangePicker(() => load(), state), curSlot),
    slot));
  load();
}

function dailyTiles(d) {
  const tt = d.totals;
  const cur = d.currency;
  return reportTiles([
    ['received', t('เงินเข้า'), money(tt.received.total, cur), t('{int} รายการ · เทียบช่วงก่อน {v}', { int: int(tt.received.count), v: change(tt.received.total, tt.prev_received_total).text })],
    ['matched', t('จับคู่สำเร็จ'), money(tt.matched.total, cur), t('{int} รายการ · {pct} ของทั้งหมด', { int: int(tt.matched.count), pct: pct(tt.matched.count, tt.received.count) }), 's-matched'],
    ['unmatched', t('ยังไม่จับคู่'), money(tt.unmatched.total, cur), t('{int} รายการ', { int: int(tt.unmatched.count) }), 's-unmatched'],
    ['requests', t('คำขอที่ชำระแล้ว'), `${int(tt.requests.paid)}/${int(tt.requests.created)}`, t('อัตราสำเร็จ {pct}', { pct: pct(tt.requests.paid, tt.requests.created) })],
    ...feeTiles(tt, cur),
  ]);
}

/** The superadmin's fee tile of a report (the answer of everyone else has no fees). */
const feeTiles = (tt, cur) => (tt.received.fee === undefined ? [] : [['fee', t('ค่าธรรมเนียม'), money(tt.received.fee, cur), feeSplit(tt, cur)]]);

/** The money and request columns shared by the daily and monthly tables (after the name / date); total: the total
 *  row, which shows its zeros ($0.00, 0) where body rows show "—". */
const moneyCells = (x, cur, total = false) => {
  const nz = total ? { zero: '0' } : {};
  const mz = total ? { zero: money(0, cur) } : {};
  // the superadmin's report: each part's platform fee after its count
  const fee = (part) => (part.fee === undefined ? [] : [moneyCell(part.fee, cur, { ...mz, cls: 'm fee' })]);
  return [
    moneyCell(x.received.total, cur, mz), numCell(x.received.count, nz), ...fee(x.received),
    ...(x.change ? [toneCell(x.change, 'chg')] : []),
    moneyCell(x.matched.total, cur, mz), numCell(x.matched.count, nz), ...fee(x.matched),
    moneyCell(x.unmatched.total, cur, mz), numCell(x.unmatched.count, nz), ...fee(x.unmatched),
    numCell(x.requests.created, nz), numCell(x.requests.paid, nz), toneCell(rate(x.requests.paid, x.requests.created), 'rate'),
  ];
};
/** The two header rows of those columns (withChange: the "vs previous" column of the daily report; fees: a fee
 *  column in each money group, for the superadmin). */
const moneyHead = (first, withChange, fees = false) => {
  const span = fees ? 3 : 2;
  const part = fees ? [t('ยอด'), t('รายการ'), t('ค่าธรรมเนียม')] : [t('ยอด'), t('รายการ')];
  return [
    h('tr', null, h('th', { class: 'rank', rowspan: 2, text: '#' }), h('th', { class: 'l', rowspan: 2, text: first }),
      h('th', { class: 'grp', colspan: span, text: t('เงินเข้า') }), withChange ? h('th', { rowspan: 2, text: t('เทียบช่วงก่อน') }) : null,
      h('th', { class: 'grp', colspan: span, text: t('จับคู่สำเร็จ') }), h('th', { class: 'grp', colspan: span, text: t('ยังไม่จับคู่') }),
      h('th', { class: 'grp', colspan: 3, text: t('คำขอชำระเงิน') })),
    h('tr', null, [...part, ...part, ...part, t('สร้าง'), t('ชำระแล้ว'), t('อัตรา')].map((x) => h('th', { text: x }))),
  ];
};

function dailyReportTable(ctx, d) {
  const cur = d.currency;
  const q = `?from=${d.range.from}&to=${d.range.to}`;
  const rows = d.rows.map((r, i) => h('tr', null,
    h('td', { class: 'rank', text: String(i + 1) }),
    h('td', { class: 'name' },
      // a shop's row is a bank account: its bank (logo and name), then the account's name
      !ctx.mid && canOpenShops() ? h('a', { href: `#/m/${r.id}/reports/daily${q}`, text: r.name }) : r.bank ? bankMark(r.bank, 18) : h('span', { text: r.name }),
      r.code ? h('small', { class: 'mono', text: r.code }) : null,
      r.bank ? h('small', { text: r.name }) : null),
    moneyCells({ ...r, change: change(r.received.total, r.prev_received_total) }, cur)));
  const tt = d.totals;
  const fees = tt.received.fee !== undefined;
  return reportTable({
    cols: fees ? 15 : 12, emptyText: t('ยังไม่มีข้อมูลในช่วงนี้'),
    head: moneyHead(ctx.mid ? t('บัญชีธนาคาร') : t('ร้านค้า'), true, fees),
    rows,
    foot: h('tr', null, h('td', null), h('td', { class: 'name', text: t('รวมทั้งหมด') }),
      moneyCells({ ...tt, change: change(tt.received.total, tt.prev_received_total) }, cur, true)),
  });
}

/** Monthly report: every day of a month (one of the last 24), its chart, and the average per day so far. */
function reportMonthlyPage(ctx) {
  const now = todayKey().slice(0, 7);
  const months = Array.from({ length: 24 }, (_, i) => {
    const d = new Date(`${now}-15T00:00:00Z`);
    d.setUTCMonth(d.getUTCMonth() - i);
    return d.toISOString().slice(0, 7);
  });
  if (!months.includes(S.reportMonth)) S.reportMonth = now;
  const slot = h('div', { class: 'stack' });
  const curSlot = h('div', { class: 'dash-switch' });
  const csv = canExportReports(ctx) ? h('a', { class: 'btn', href: '#', download: '' }, t('ส่งออก CSV')) : null;
  const load = reportLoader(ctx, {
    slot, curSlot, csv, url: reportApi(ctx, 'monthly'),
    query: () => new URLSearchParams({ month: S.reportMonth }),
    draw: (d) => [
      monthlyTiles(d),
      d.totals.received.count ? section({}, dailyChart({
        rows: d.days.map((x) => ({
          day: x.day, currency: d.currency, matched_count: x.matched.count, matched_total: x.matched.total, unmatched_count: x.unmatched.count, unmatched_total: x.unmatched.total,
        })),
        from: d.range.from, to: d.range.to, currency: d.currency, series: MATCH_SERIES,
      })) : null,
      section({ flush: true }, monthlyReportTable(ctx, d)),
    ],
  });
  const select = h('select', { class: 'inp', 'data-month': '', 'aria-label': t('เดือน'), on: { change: (e) => { S.reportMonth = e.target.value; load(); } } },
    months.map((m) => h('option', { value: m, text: F.monthLong.format(new Date(`${m}-15T12:00:00Z`)), selected: m === S.reportMonth })));
  renderShell(ctx, pageFrame({ title: t('รายงานรายเดือน'), en: 'Monthly', crumb: ctx.mid ? crumbFor(ctx) : null, actions: csv },
    h('p', { class: 'note', text: t('เงินเข้าและคำขอชำระเงินของทุกวันในเดือนที่เลือก') }),
    h('div', { class: 'dash-tools' }, h('label', { class: 'pager-size' }, h('span', { text: t('เดือน') }), select), curSlot),
    slot));
  load();
}

function monthlyTiles(d) {
  const tt = d.totals;
  const cur = d.currency;
  const avg = d.days_elapsed ? Number(tt.received.total) / d.days_elapsed : 0;
  return reportTiles([
    ['received', t('เงินเข้า'), money(tt.received.total, cur),
      t('{int} รายการ · เฉลี่ย {money} ต่อวัน ({n} วัน)', { int: int(tt.received.count), money: money(avg, cur), n: d.days_elapsed })],
    ['matched', t('จับคู่สำเร็จ'), money(tt.matched.total, cur), t('{int} รายการ · {pct} ของทั้งหมด', { int: int(tt.matched.count), pct: pct(tt.matched.count, tt.received.count) }), 's-matched'],
    ['unmatched', t('ยังไม่จับคู่'), money(tt.unmatched.total, cur), t('{int} รายการ', { int: int(tt.unmatched.count) }), 's-unmatched'],
    ['requests', t('คำขอที่ชำระแล้ว'), `${int(tt.requests.paid)}/${int(tt.requests.created)}`, t('อัตราสำเร็จ {pct}', { pct: pct(tt.requests.paid, tt.requests.created) })],
    ...feeTiles(tt, cur),
  ]);
}

function monthlyReportTable(ctx, d) {
  const cur = d.currency;
  const today = todayKey();
  const rows = d.days.map((x, i) => {
    const date = new Date(`${x.day}T12:00:00Z`);
    const label = `${F.dayShort.format(date)} ${F.weekday.format(date)}`;
    const future = x.day > today;
    return h('tr', { class: future ? 'future' : null },
      h('td', { class: 'rank', text: String(i + 1) }),
      h('td', { class: 'name' }, future ? h('span', { text: label }) : h('a', { href: reportHref(ctx, 'daily', `?from=${x.day}&to=${x.day}`), text: label })),
      moneyCells(x, cur));
  });
  const fees = d.totals.received.fee !== undefined;
  return reportTable({
    cols: fees ? 14 : 11, emptyText: t('ยังไม่มีข้อมูลในช่วงนี้'),
    head: moneyHead(t('วันที่'), false, fees),
    rows,
    foot: h('tr', null, h('td', null), h('td', { class: 'name', text: t('รวมทั้งหมด') }), moneyCells(d.totals, cur, true)),
  });
}

/** Statement: received money with the running total of the period (newest first), per account (shop) or shop (platform). */
async function reportStatementPage(ctx) {
  const state = S.reportRanges.statement;
  const given = rangeFromAddress(ctx);
  if (given) Object.assign(state, { preset: 'custom', ...given });
  const query = listQuery(ctx, { account: '', shop: '' });
  const slot = h('div');
  const curSlot = h('div', { class: 'dash-switch' });
  const sumLine = h('p', { class: 'note', 'data-sum': '' });
  const csv = canExportReports(ctx) ? h('a', { class: 'btn', href: '#', download: '' }, t('ส่งออก CSV')) : null;
  let shown = null; // the currency on screen when the shared choice has no data here (the choice stays for other pages)
  const params = () => {
    const r = currentRange(state);
    const q = new URLSearchParams({ from: r.from, to: r.to });
    const cur = shown ?? S.reportCurrency;
    if (cur) q.set('currency', cur);
    if (ctx.mid && /^\d+$/.test(query.state.account)) q.set('account_id', query.state.account);
    if (!ctx.mid && /^\d+$/.test(query.state.shop)) q.set('merchant_id', query.state.shop);
    return q;
  };
  const url = reportApi(ctx, 'statement');
  const list = serverList(ctx, {
    slot, url, query, params, sizeInPager: false,
    onData: (d) => {
      if (!shown && currencyMissing(d)) {
        shown = d.currencies[0];
        list.load(); // the same page in the currency that has data
        return false;
      }
      const q = params();
      q.set('currency', d.currency);
      if (csv) csv.href = `/admin/api${url}.csv?${q}`;
      curSlot.replaceChildren(currencySwitch(d.currencies.includes(d.currency) ? d.currencies : [d.currency, ...d.currencies], d.currency, (c) => {
        S.reportCurrency = c;
        reload();
      }) ?? '');
      sumLine.textContent = d.fee_sum === undefined
        ? t('รวมในช่วงนี้ {money} · {int} รายการ', { money: money(d.sum, d.currency), int: int(d.total) })
        : t('รวมในช่วงนี้ {money} · {int} รายการ · ค่าธรรมเนียม {fee}', { money: money(d.sum, d.currency), int: int(d.total), fee: money(d.fee_sum, d.currency) });
    },
    renderRows: (rows) => statementTable(ctx, rows, (query.state.page - 1) * S.pageSize),
    emptyView: () => empty(t('ไม่มีรายการในช่วงนี้'), t('ลองเปลี่ยนช่วงวันที่หรือตัวกรอง')),
  });
  // a new period, filter or currency asks for the shared choice again
  const reload = () => {
    shown = null;
    list.reload();
  };
  const accounts = ctx.mid ? await accountOptions(ctx).catch(() => []) : [];
  const shops = ctx.mid ? [] : await loadMerchants().catch(() => []);
  if (!ctx.alive()) return;
  const shopSelect = shops.length > 1 ? h('select', { class: 'inp', 'aria-label': t('ร้านค้า'), on: { change: (e) => { query.state.shop = e.target.value; reload(); } } },
    h('option', { value: '', text: t('ทุกร้าน') }), shops.map((m) => h('option', { value: m.id, text: m.name, selected: String(m.id) === query.state.shop }))) : null;
  renderShell(ctx, pageFrame({ title: t('รายการเดินบัญชี'), en: 'Statement', crumb: ctx.mid ? crumbFor(ctx) : null, actions: csv },
    h('p', { class: 'note', text: t('เงินเข้าทุกรายการพร้อมยอดสะสมของช่วงที่เลือก (เงินเข้าบัญชีธนาคารของร้านโดยตรง ระบบไม่ได้ถือเงิน จึงไม่มียอดคงเหลือ)') }),
    h('div', { class: 'dash-tools' }, rangePicker(() => reload(), state), curSlot),
    h('div', { class: 'toolbar' },
      ctx.mid ? accountSelect(accounts, query.state.account, (v) => { query.state.account = v; reload(); }) : shopSelect,
      h('span', { class: 'spacer' }), pageSizeSelect((n) => list.setSize(n))),
    sumLine,
    section({ flush: true }, slot)));
  list.load();
}

function statementTable(ctx, rows, offset) {
  const withShop = !ctx.mid;
  const fees = rows.some((x) => 'fee' in x); // the superadmin's answer only
  const label = {
    shop: t('ร้านค้า'), order: t('เลข order'), status: t('สถานะ'), amt: t('ยอดเงิน'), fee: t('ค่าธรรมเนียม'), before: t('ยอดสะสมก่อน'), after: t('ยอดสะสมหลัง'), time: t('เวลา'),
  };
  const head = [label.order, label.status, label.amt, ...(fees ? [label.fee] : []), label.before, label.after, label.time];
  const body = rows.map((x, i) => {
    // short states keep the column narrow ("not matched" rather than "not linked to an order")
    const [stateText, stateCls, stateTitle] = x.intent_id || x.review_flag || x.reviewed_at ? txState(x, { short: true }) : [t('ยังไม่จับคู่'), ''];
    const orderLink = x.intent_id && x.order_id && (ctx.mid ? can('payments.view') : canOpenShops())
      ? h('a', { class: 'mono', href: `#/m/${x.merchant_id}/payments?q=${encodeURIComponent(x.order_id)}`, title: x.claimed_ref, text: shortRef(x.claimed_ref) }) : null;
    return h('tr', null,
      h('td', { class: 'rank', text: String(offset + i + 1) }),
      withShop ? h('td', { class: 'c-shop name', 'data-label': label.shop, text: x.merchant_name ?? '—' }) : null,
      h('td', { class: 'c-trx', 'data-label': 'Trx ID' }, h('div', { class: 'line' }, h('span', { class: 'mono', text: x.trx_id }), copyBtn(x.trx_id, `Trx ${x.trx_id}`))),
      h('td', { class: 'c-order', 'data-label': label.order },
        x.intent_id ? h('div', { class: 'line' }, orderLink ?? h('span', { class: 'mono', title: x.claimed_ref, text: shortRef(x.claimed_ref) }), copyBtn(x.claimed_ref, `order ${x.claimed_ref}`))
          : h('span', { class: 'muted', text: '—' }),
        x.customer_ref ? h('span', { class: 'cust', title: x.customer_ref, text: t('ลูกค้า {v}', { v: x.customer_ref }) }) : null),
      h('td', { class: 'c-status', 'data-label': label.status }, badge([stateText, stateCls], stateTitle || null),
        h('span', { class: 'sub', text: x.intent_id ? t('จ่ายคำขอ') : t('เงินเข้าตรง') })),
      h('td', { class: 'm c-amt pos', 'data-label': label.amt, text: `+${money(x.amount, x.currency)}` }),
      fees ? h('td', { class: 'n c-fee', 'data-label': label.fee, text: x.fee == null ? '—' : money(x.fee, x.currency) }) : null,
      h('td', { class: 'n c-before', 'data-label': label.before, text: money(x.balance_before, x.currency) }),
      h('td', { class: 'm c-after', 'data-label': label.after, text: money(x.balance_after, x.currency) }),
      h('td', { class: 'n c-time', 'data-label': label.time, text: stamp(x.received_at) }));
  });
  const colCls = ['c-order', 'c-status', 'c-amt', ...(fees ? ['c-fee'] : []), 'c-before', 'c-after', 'c-time'];
  return reportTable({
    cls: 'stm', cols: (withShop ? 10 : 9) + (fees ? 1 : 0), emptyText: t('ไม่มีรายการในช่วงนี้'),
    head: h('tr', null, h('th', { class: 'rank', text: '#' }), withShop ? h('th', { class: 'l c-shop', text: label.shop }) : null, h('th', { class: 'l c-trx', text: 'Trx ID' }),
      head.map((x, i) => h('th', { class: `${i < 2 ? 'l ' : ''}${colCls[i]}`, text: x }))),
    rows: body,
  });
}

/** A small switch of options ([key, label]) named label; the pressed one follows the pick. */
function segmented(options, value, onPick, { label, attr = 'data-view' }) {
  const group = h('div', { class: 'seg', role: 'group', 'aria-label': label });
  for (const [key, label] of options) {
    group.append(h('button', {
      type: 'button', [attr]: key, 'aria-pressed': String(key === value),
      on: {
        click: () => {
          for (const btn of group.children) btn.setAttribute('aria-pressed', String(btn.getAttribute(attr) === key));
          onPick(key);
        },
      },
    }, label));
  }
  return group;
}
/** "$10–$20" / "$1,000+" (riel likewise): an amount range without cents. */
const rangeLabel = (bk, cur) => {
  const m = (n) => `${cur === 'KHR' ? '៛' : '$'}${Number(n).toLocaleString('en-US')}`;
  return bk.to == null ? `${m(bk.from)}+` : `${m(bk.from)}–${m(bk.to)}`;
};
/**
 * The statuses of each view: [key, label, series class, the status it is a part of] (the first is the success).
 * Received: "needs review" is a part of "not matched", which counts every payment without an order.
 */
const AMOUNT_VIEWS = {
  requests: [['paid', tk('ชำระแล้ว'), 's-paid'], ['cancelled', tk('ยกเลิก@@status'), 's-cancelled'], ['expired', tk('หมดอายุ'), 's-expired'], ['pending', tk('รอจ่าย'), 's-pending']],
  received: [['matched', tk('จับคู่สำเร็จ'), 's-matched'], ['unmatched', tk('ยังไม่จับคู่'), 's-unmatched'], ['review', tk('ในนั้นต้องตรวจ'), 's-cancelled', 'unmatched']],
};

/** Amounts: how many requests (or payments) at each amount and how many succeeded: ranges and the 20 most frequent. */
async function reportAmountsPage(ctx) {
  const state = S.reportRanges.amounts;
  const given = rangeFromAddress(ctx);
  if (given) Object.assign(state, { preset: 'custom', ...given });
  const query = listQuery(ctx, { view: 'requests', shop: '' }, { view: Object.keys(AMOUNT_VIEWS) });
  const slot = h('div', { class: 'stack' });
  const curSlot = h('div', { class: 'dash-switch' });
  const load = reportLoader(ctx, {
    slot, curSlot, url: reportApi(ctx, 'amounts'),
    query: () => {
      const r = currentRange(state);
      const q = new URLSearchParams({ from: r.from, to: r.to, kind: query.state.view });
      if (!ctx.mid && /^\d+$/.test(query.state.shop)) q.set('merchant_id', query.state.shop);
      return q;
    },
    draw: (d) => amountsView(d),
  });
  const shops = ctx.mid ? [] : await loadMerchants().catch(() => []);
  if (!ctx.alive()) return;
  const shopSelect = shops.length > 1 ? h('select', { class: 'inp', 'aria-label': t('ร้านค้า'), on: { change: (e) => { query.state.shop = e.target.value; query.save(); load(); } } },
    h('option', { value: '', text: t('ทุกร้าน') }), shops.map((m) => h('option', { value: m.id, text: m.name, selected: String(m.id) === query.state.shop }))) : null;
  renderShell(ctx, pageFrame({ title: t('การกระจายตัวของจำนวนเงิน'), en: 'Amounts', crumb: ctx.mid ? crumbFor(ctx) : null },
    h('p', { class: 'note', text: t('จำนวนรายการและอัตราสำเร็จ แยกตามยอดเงิน') }),
    h('div', { class: 'dash-tools' }, rangePicker(() => load(), state), curSlot),
    h('div', { class: 'toolbar' },
      segmented([['requests', t('คำขอชำระเงิน')], ['received', t('เงินเข้า')]], query.state.view, (k) => {
        query.state.view = k;
        query.save();
        load();
      }, { label: t('มุมมอง') }),
      h('span', { class: 'spacer' }), shopSelect),
    slot));
  load();
}

function amountsView(d) {
  const view = AMOUNT_VIEWS[d.kind] ?? AMOUNT_VIEWS.requests;
  const [ok, failed] = view;
  const tt = d.totals;
  const requests = d.kind !== 'received';
  const tiles = reportTiles([
    ['total', requests ? t('คำขอทั้งหมด') : t('เงินเข้าทั้งหมด'), int(tt.total), t('ในช่วงที่เลือก')],
    ['ok', t(ok[1]), int(tt[ok[0]]), t('{pct} ของทั้งหมด', { pct: pct(tt[ok[0]], tt.total) }), ok[2]],
    ['failed', t(failed[1]), int(tt[failed[0]]), requests ? t('+{n} หมดอายุ', { n: int(tt.expired) }) : t('ในนั้นต้องตรวจ {n}', { n: int(tt.review) }), failed[2]],
    ['rate', requests ? t('อัตราสำเร็จ') : t('อัตราจับคู่'), pct(tt[ok[0]], tt.total), t('{int} จาก {total}', { int: int(tt[ok[0]]), total: int(tt.total) })],
  ]);
  const parts = view.map(([k, label, cls, partOf]) => ({ key: k, n: tt[k], cls, label, partOf }));
  // the bar's segments do not overlap: a status shows without the statuses that are a part of it
  const segments = parts.map((p) => ({ ...p, n: p.n - parts.filter((x) => x.partOf === p.key).reduce((a, x) => a + x.n, 0) }));
  const share = h('div', { class: 'outcomes', 'data-chart': 'share' },
    segBar(segments, parts.map((p) => `${t(p.label)} ${int(p.n)}`).join(', ')),
    h('ul', { class: 'legend legend-list' }, parts.map((p) => h('li', { class: 'legend-item' },
      h('i', { class: `key ${p.cls}` }), h('span', { text: t(p.label) }), h('b', { class: 'num', text: int(p.n) }), h('span', { class: 'muted', text: pct(p.n, tt.total) })))));
  // the busiest range, the weakest range (at least 5 items) and the overall rate
  const busiest = [...d.buckets].sort((a, b) => b.total - a.total)[0];
  const weakest = d.buckets.filter((b) => b.total >= 5).sort((a, b) => a[ok[0]] / a.total - b[ok[0]] / b.total)[0];
  const lowest = (v) => (requests ? t('อัตราสำเร็จต่ำสุด {range} ({pct})', v) : t('อัตราจับคู่ต่ำสุด {range} ({pct})', v));
  const overall = (v) => (requests ? t('อัตราสำเร็จโดยรวม {pct}', v) : t('อัตราจับคู่โดยรวม {pct}', v));
  const insight = tt.total ? h('p', { class: 'callout', 'data-insight': '' }, [
    t('ช่วงที่มีรายการมากที่สุด {range}', { range: rangeLabel(busiest, d.currency) }),
    weakest ? lowest({ range: rangeLabel(weakest, d.currency), pct: pct(weakest[ok[0]], weakest.total) }) : null,
    overall({ pct: pct(tt[ok[0]], tt.total) }),
  ].filter(Boolean).join(' · ')) : null;
  const statusHead = view.map(([, label]) => h('th', { text: t(label) }));
  const statusCells = (x) => view.map(([k]) => numCell(x[k]));
  const ranges = reportTable({
    cols: view.length + 3, emptyText: t('ยังไม่มีข้อมูลในช่วงนี้'),
    head: h('tr', null, h('th', { class: 'l', text: t('ช่วงยอดเงิน') }), h('th', { text: t('ทั้งหมด') }), statusHead, h('th', { text: t('อัตรา') })),
    rows: d.buckets.map((bk) => h('tr', null, h('td', { class: 'name', text: rangeLabel(bk, d.currency) }), numCell(bk.total), statusCells(bk), toneCell(rate(bk[ok[0]], bk.total), 'rate'))),
  });
  ranges.querySelector('table').dataset.table = 'ranges';
  const top = reportTable({
    cols: view.length + 4, emptyText: t('ยังไม่มีข้อมูลในช่วงนี้'),
    head: h('tr', null, h('th', { class: 'rank', text: '#' }), h('th', { class: 'l', text: t('ยอดเงิน') }), h('th', { text: t('ทั้งหมด') }), statusHead.map((x) => x.cloneNode(true)), h('th', { text: t('อัตรา') })),
    rows: d.top.map((x, i) => h('tr', null, h('td', { class: 'rank', text: String(i + 1) }), h('td', { class: 'm l', text: money(x.amount, d.currency) }),
      numCell(x.total), statusCells(x), toneCell(rate(x[ok[0]], x.total), 'rate'))),
  });
  top.querySelector('table').dataset.table = 'top';
  return [
    tiles,
    section({ title: requests ? t('สัดส่วนตามผลของคำขอ') : t('สัดส่วนตามการจับคู่') }, share),
    insight,
    section({ title: t('ตามช่วงยอดเงิน'), flush: true }, ranges),
    section({ title: t('20 อันดับยอดเงินที่พบบ่อยที่สุด'), sub: requests ? t('ยอดที่ถูกขอมากที่สุด แยกตามผล') : t('ยอดที่โอนเข้ามาบ่อยที่สุด แยกตามการจับคู่'), flush: true }, top),
  ];
}

// ---------- platform fees (the superadmin only) ----------

/** A rate in % as text: "0.8%", "1.25%". */
const pctText = (rate) => `${Number(rate ?? 0)}%`;
/** A shop's rate now, and whether it is the platform default or the shop's own. */
function feeSetting(m) {
  return h('span', { class: 'fee-rate' }, h('b', { class: 'num', text: pctText(m.fee_rate ?? m.fee_rate_now ?? m.rate) }),
    h('small', { class: 'muted', text: m.fee_rate == null ? t('ค่ามาตรฐาน') : t('เฉพาะร้านนี้') }));
}

/** A rate field in % (0 to 20, up to 3 decimals). */
const rateInput = (attrs) => input({ type: 'number', inputmode: 'decimal', min: 0, max: 20, step: '0.001', ...attrs });

/**
 * The superadmin picks a shop's fee: the platform default (defaultRate) or a rate of its own. Later payments only.
 */
function feeDialog(m, defaultRate, onDone) {
  const own = m.fee_rate != null;
  const choice = (value, label) => h('label', { class: 'check' },
    h('input', { type: 'radio', name: 'mode', value, checked: (value === 'own') === own, on: { change: () => { rate.disabled = value !== 'own'; if (value === 'own') rate.focus(); } } }),
    h('span', { text: label }));
  const rate = rateInput({ name: 'rate', value: own ? String(Number(m.fee_rate)) : '', disabled: !own, 'aria-label': t('อัตราของร้านนี้ (%)') });
  const form = h('form', { class: 'form', novalidate: true },
    h('p', { class: 'note', text: t('คิดเป็น % ของเงินเข้าทุกรายการของร้านนี้ ทั้งที่จับคู่สำเร็จและยังไม่จับคู่ ใช้กับเงินที่เข้าหลังจากบันทึก รายการเดิมไม่เปลี่ยน') }),
    choice('default', t('ใช้ค่ามาตรฐาน ({rate})', { rate: pctText(defaultRate) })),
    choice('own', t('กำหนดเองสำหรับร้านนี้')),
    field(t('อัตราของร้านนี้ (%)'), rate, t('0 ถึง 20 ทศนิยมไม่เกิน 3 ตำแหน่ง ใส่ 0 ถ้าไม่คิดค่าธรรมเนียม')),
    formMsg(),
    h('div', { class: 'modal-foot' }, h('button', { class: 'btn primary', type: 'submit' }, t('บันทึก'))));
  const dlg = modal({ title: t('ค่าธรรมเนียมของ {name}', { name: m.name }), content: form });
  onSubmit(form, async (fd) => {
    const value = fd.get('mode') === 'own' ? String(fd.get('rate') ?? '').trim() : null;
    await api(`/fees/merchants/${m.id}`, { method: 'PUT', body: { rate: value } });
    dlg.close();
    toast(t('บันทึกค่าธรรมเนียมแล้ว'));
    onDone?.();
  });
  (own ? rate : form.querySelector('input[type="radio"]'))?.focus();
}

/** The superadmin changes the rate every shop without its own pays. Later payments only. */
function defaultFeeDialog(defaultRate, onDone) {
  const rate = rateInput({ name: 'rate', required: true, value: String(Number(defaultRate ?? 0)) });
  const form = h('form', { class: 'form', novalidate: true },
    h('p', { class: 'note', text: t('ใช้กับทุกร้านที่ไม่ได้กำหนดอัตราเอง รวมร้านที่เพิ่มใหม่ มีผลกับเงินที่เข้าหลังจากบันทึก รายการเดิมไม่เปลี่ยน') }),
    field(t('ค่าธรรมเนียมมาตรฐาน (%)'), rate, t('0 ถึง 20 ทศนิยมไม่เกิน 3 ตำแหน่ง ใส่ 0 ถ้าไม่คิดค่าธรรมเนียม')),
    formMsg(),
    h('div', { class: 'modal-foot' }, h('button', { class: 'btn primary', type: 'submit' }, t('บันทึก'))));
  const dlg = modal({ title: t('ค่าธรรมเนียมมาตรฐาน'), content: form });
  onSubmit(form, async (fd) => {
    await api('/fees/default', { method: 'PUT', body: { rate: String(fd.get('rate') ?? '').trim() } });
    dlg.close();
    toast(t('บันทึกค่าธรรมเนียมแล้ว'));
    onDone?.();
  });
  rate.focus();
}

/**
 * The superadmin works out fees for earlier payments (stored before fees existed) at each shop's rate now: a range
 * and a shop (or all), a preview of what it adds, then the real thing. Payments with a fee stay as they are.
 */
function backfillDialog(range, shops, onDone) {
  const from = input({ type: 'date', name: 'from', value: range.from, max: todayKey(), required: true });
  const to = input({ type: 'date', name: 'to', value: range.to, max: todayKey(), required: true });
  const shop = h('select', { class: 'inp', name: 'shop' }, h('option', { value: '', text: t('ทุกร้าน') }),
    shops.map((m) => h('option', { value: m.id, text: m.name })));
  const preview = h('p', { class: 'callout', 'data-backfill-preview': '', 'aria-live': 'polite' });
  const recalc = h('input', { type: 'checkbox', name: 'recalc', 'data-recalc': '' });
  const submit = h('button', { class: 'btn primary', type: 'submit', disabled: true }, t('คำนวณ'));
  const form = h('form', { class: 'form', novalidate: true },
    h('p', { class: 'note', text: t('คิดค่าธรรมเนียมให้เงินเข้าที่ยังไม่มีค่าธรรมเนียม (เข้ามาก่อนเริ่มคิดค่าธรรมเนียม) ด้วยอัตราตอนนี้ของแต่ละร้าน รายการที่มีค่าธรรมเนียมแล้วไม่เปลี่ยน') }),
    field(t('ตั้งแต่วันที่'), from), field(t('ถึงวันที่'), to), field(t('ร้านค้า'), shop),
    h('label', { class: 'check' }, recalc, h('span', null,
      h('span', { text: t('คิดใหม่ทั้งหมด รวมรายการที่มีค่าธรรมเนียมแล้ว') }),
      h('span', { class: 'hint', text: t('ใช้อัตราตอนนี้กับทุกรายการในช่วงนี้ เช่น ร้านที่ตั้งอัตราเป็น 0 แล้วต้องการล้างค่าธรรมเนียมที่คิดไปแล้ว') }))),
    preview, formMsg(),
    h('div', { class: 'modal-foot' }, submit));
  const dlg = modal({ title: t('คำนวณค่าธรรมเนียมย้อนหลัง'), content: form });
  const body = () => ({ from: from.value, to: to.value, ...(shop.value ? { merchant_id: Number(shop.value) } : {}), ...(recalc.checked ? { recalc: true } : {}) });
  let seq = 0;
  const check = async () => {
    const mine = ++seq;
    submit.disabled = true;
    if (!from.value || !to.value || from.value > to.value) {
      preview.textContent = t('เลือกช่วงวันที่ให้ถูกต้อง');
      return;
    }
    preview.textContent = t('กำลังตรวจ…');
    try {
      const d = await api(`/fees/backfill?${new URLSearchParams(body())}`);
      if (mine !== seq) return;
      const change = (c) => `${money(c.fee_before, c.currency)} → ${money(c.fee, c.currency)}`;
      preview.textContent = !d.count ? t('ไม่มีรายการที่ต้องคำนวณในช่วงนี้')
        : d.recalc ? t('จะเปลี่ยนค่าธรรมเนียม {int} รายการ: {fees}', { int: int(d.count), fees: d.currencies.map(change).join(' · ') })
          : t('พบ {int} รายการที่ยังไม่มีค่าธรรมเนียม จะคิดเป็น {fees}', { int: int(d.count), fees: d.currencies.map((c) => money(c.fee, c.currency)).join(' · ') });
      submit.disabled = !d.count;
    } catch (err) {
      if (mine === seq && !err.handled) preview.textContent = err.message;
    }
  };
  for (const el of [from, to, shop, recalc]) el.addEventListener('change', check);
  onSubmit(form, async () => {
    const r = await api('/fees/backfill', { method: 'POST', body: body() });
    dlg.close();
    toast(t('คำนวณค่าธรรมเนียมย้อนหลังแล้ว {int} รายการ', { int: int(r.updated) }));
    onDone?.();
  });
  check();
}

/** The hour of the daily Telegram report, "09:00". */
const atHour = (st) => `${String(st.hour ?? 9).padStart(2, '0')}:00`;

/**
 * Linking the superadmin's private Telegram chat: a one-time link opens the bot, pressing Start there links the chat.
 * The dialog waits for that (asks every 3 seconds) and closes itself once linked.
 */
async function telegramLinkDialog(onLinked) {
  let link;
  try {
    link = (await api('/fees/telegram/link', { method: 'POST' })).data;
  } catch (err) {
    fail(err);
    return;
  }
  const waiting = h('p', { class: 'callout', 'aria-live': 'polite', text: t('รอให้กด Start ในแชตกับบอท…') });
  const m = modal({
    title: t('เชื่อม Telegram'),
    content: h('div', { class: 'form' },
      h('p', { class: 'note', text: t('กดปุ่มด้านล่างเพื่อเปิดแชตกับบอทใน Telegram แล้วกด Start (เริ่ม) ลิงก์ใช้ได้ครั้งเดียวภายใน 10 นาที') }),
      h('a', { class: 'btn primary', href: safeHref(link.url), target: '_blank', rel: 'noopener noreferrer', 'data-tg-link': '' }, t('เปิด Telegram')),
      secretBox(t('หรือเปิดลิงก์นี้ในมือถือ'), link.url),
      waiting),
  });
  const timer = setInterval(async () => {
    try {
      const st = (await api('/fees/telegram', { quiet: true, background: true })).data;
      if (!st.linked) return;
      clearInterval(timer);
      m.close();
      toast(t('เชื่อม Telegram แล้ว'));
      onLinked?.();
    } catch { /* tried again in 3 seconds */ }
  }, 3000);
  m.dlg.addEventListener('close', () => clearInterval(timer));
}

/** The superadmin's own fee report in Telegram (daily and monthly, every day at 09:00): status and actions. */
function telegramReportSection() {
  const body = h('div', { class: 'tg-report', 'data-tg-report': '' }, skeleton(1));
  const load = () => fill(body, () => api('/fees/telegram'), ({ data: st }) => {
    const what = t('รายงานค่าธรรมเนียมรายวัน (เมื่อวาน) และรายเดือน (ตั้งแต่วันที่ 1) ส่งเข้า Telegram ส่วนตัวของคุณทุกวันเวลา {at}', { at: atHour(st) });
    if (!st.linked) {
      return h('div', { class: 'tg-row' }, h('p', { text: what }), st.ready
        ? h('button', { class: 'btn primary', type: 'button', 'data-tg-connect': '', on: { click: () => telegramLinkDialog(load) } }, t('เชื่อม Telegram'))
        : h('p', { class: 'muted', text: t('บอท Telegram ยังไม่ทำงาน ตรวจ TG_BOT_TOKEN ที่ server') }));
    }
    const sendNow = h('button', {
      class: 'btn', type: 'button', 'data-tg-send': '',
      on: {
        click: async () => {
          busy(sendNow, true);
          try {
            await api('/fees/telegram/test', { method: 'POST' });
            toast(t('ส่งรายงานเข้า Telegram แล้ว'));
          } catch (err) {
            fail(err);
          } finally {
            busy(sendNow, false);
          }
        },
      },
    }, t('ส่งรายงานตอนนี้'));
    const unlink = h('button', {
      class: 'btn danger', type: 'button',
      on: {
        click: async () => {
          if (!(await confirmDialog(t('ยกเลิกการส่งรายงานค่าธรรมเนียมเข้า Telegram นี้?'), { title: t('ยกเลิกการเชื่อม Telegram'), confirm: t('ยกเลิกการเชื่อม'), danger: true }))) return;
          try {
            await api('/fees/telegram/unlink', { method: 'POST' });
            toast(t('ยกเลิกการเชื่อม Telegram แล้ว'));
            load();
          } catch (err) {
            fail(err);
          }
        },
      },
    }, t('ยกเลิกการเชื่อม'));
    return h('div', { class: 'tg-row' },
      h('div', null,
        h('p', { 'data-tg-linked': '', text: t('ส่งเข้า Telegram ของ {name} ทุกวันเวลา {at}', { name: st.name ?? (st.username ? `@${st.username}` : t('คุณ')), at: atHour(st) }) }),
        h('p', { class: 'muted small', text: st.last_sent_day ? t('ส่งล่าสุดวันที่ {day}', { day: dayLabel(st.last_sent_day) }) : t('ยังไม่เคยส่งตามเวลา') })),
      h('div', { class: 'actions' }, sendNow, unlink));
  });
  load();
  return section({ title: t('รายงานทาง Telegram'), en: 'Telegram' }, body);
}

/** Fees: the default rate, per shop its rate and the fees locked on the range's received payments, with the total. */
function reportFeesPage(ctx) {
  const state = S.reportRanges.fees;
  const given = rangeFromAddress(ctx);
  if (given) Object.assign(state, { preset: 'custom', ...given });
  const slot = h('div', { class: 'stack' });
  const curSlot = h('div', { class: 'dash-switch' });
  const rateLine = h('p', { class: 'fee-default', 'data-fee-default': '' });
  const csv = h('a', { class: 'btn', href: '#', download: '' }, t('ส่งออก CSV'));
  const backfill = h('button', {
    class: 'btn', type: 'button', 'data-backfill': '',
    on: { click: async () => backfillDialog(currentRange(state), await loadMerchants().catch(() => []), () => load()) },
  }, t('คำนวณย้อนหลัง'));
  const reload = () => {
    loadMerchants(true).catch(() => {});
    load();
  };
  const load = reportLoader(ctx, {
    slot, curSlot, csv, url: '/fees/report',
    query: () => {
      const r = currentRange(state);
      return new URLSearchParams({ from: r.from, to: r.to });
    },
    draw: (d) => {
      rateLine.replaceChildren(
        h('span', { text: t('ค่าธรรมเนียมมาตรฐาน') }), h('b', { class: 'num', text: pctText(d.default_rate) }),
        h('span', { class: 'muted', text: t('ของเงินเข้าแต่ละรายการ ใช้กับทุกร้านที่ไม่ได้กำหนดอัตราเอง') }),
        h('button', { class: 'btn sm', type: 'button', on: { click: () => defaultFeeDialog(d.default_rate, reload) } }, t('แก้ค่ามาตรฐาน')));
      return [feeReportTiles(d), section({ flush: true }, feeReportTable(d, reload))];
    },
  });
  renderShell(ctx, pageFrame({ title: t('ค่าธรรมเนียม'), en: 'Fees', actions: [backfill, csv] },
    h('p', { class: 'note', text: t('แต่ละรายการคิดค่าธรรมเนียมตามอัตราตอนที่เงินเข้า เปลี่ยนอัตราแล้วมีผลกับเงินที่เข้าหลังจากนั้น เห็นเฉพาะ superadmin') }),
    rateLine,
    h('div', { class: 'dash-tools' }, rangePicker(() => load(), state), curSlot),
    slot,
    telegramReportSection()));
  load();
}

function feeReportTiles(d) {
  const tt = d.totals;
  const cur = d.currency;
  const tiles = reportTiles([
    ['fee', t('ค่าธรรมเนียม'), money(tt.received.fee, cur), t('จาก {int} รายการเงินเข้า', { int: int(tt.received.count) })],
    ['matched', t('จับคู่สำเร็จ'), money(tt.matched.fee, cur), t('{int} รายการ', { int: int(tt.matched.count) }), 's-matched'],
    ['unmatched', t('ยังไม่จับคู่'), money(tt.unmatched.fee, cur), t('{int} รายการ', { int: int(tt.unmatched.count) }), 's-unmatched'],
    ['no-fee', t('รายการที่ไม่มีค่าธรรมเนียม'), int(tt.no_fee_count), t('เงินที่เข้ามาก่อนเริ่มคิดค่าธรรมเนียม')],
  ]);
  tiles.prepend(feeTodayTile(d));
  return tiles;
}

/**
 * Today's fees so far, whatever range is picked, with the change against the whole of yesterday ("↘ 87.6%", one
 * decimal like the user's example) and yesterday's fees under it. No change is shown when yesterday had none.
 */
function feeTodayTile(d) {
  const cur = d.currency;
  const before = Number(d.yesterday.fee);
  const p = before > 0 ? ((Number(d.today.fee) - before) / before) * 100 : 0;
  const size = `${Math.abs(p).toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`;
  const vs = t('เทียบกับยอดทั้งวันของเมื่อวาน');
  return h('div', { class: 'kpi kpi-today', 'data-kpi': 'today' },
    h('span', { class: 'kpi-label', text: t('ค่าธรรมเนียม · วันนี้') }),
    h('span', { class: 'kpi-line' },
      h('b', { class: 'kpi-value', text: money(d.today.fee, cur) }),
      p ? h('span', { class: `kpi-chg ${p > 0 ? 'up' : 'down'}`, title: vs },
        h('span', { 'aria-hidden': 'true', text: `${p > 0 ? '↗' : '↘'} ${size}` }),
        h('span', { class: 'sr-only', text: `${p > 0 ? '+' : '−'}${size} ${vs}` })) : null),
    h('span', { class: 'kpi-sub', text: t('เมื่อวาน {money}', { money: money(d.yesterday.fee, cur) }) }));
}

function feeReportTable(d, reload) {
  const cur = d.currency;
  const q = `?from=${d.range.from}&to=${d.range.to}`;
  const cells = (x, total = false) => {
    const nz = total ? { zero: '0' } : {};
    const mz = total ? { zero: money(0, cur) } : {};
    const fz = { ...mz, cls: 'm fee' };
    return [
      moneyCell(x.received.total, cur, mz), numCell(x.received.count, nz), moneyCell(x.received.fee, cur, fz),
      numCell(x.matched.count, nz), moneyCell(x.matched.fee, cur, fz),
      numCell(x.unmatched.count, nz), moneyCell(x.unmatched.fee, cur, fz),
      numCell(x.no_fee_count, nz),
    ];
  };
  const rows = d.rows.map((m, i) => h('tr', { 'data-shop': m.id },
    h('td', { class: 'rank', text: String(i + 1) }),
    h('td', { class: 'name' }, h('a', { href: `#/m/${m.id}/reports/daily${q}`, text: m.name }), h('small', { class: 'mono', text: m.code }),
      m.status === 'suspended' ? badge([t('ระงับ@@status'), 'b-err'], t('ร้านที่ระงับไม่อยู่ในรายงานทาง Telegram')) : null),
    h('td', { class: 'n c-per' }, feeSetting(m)),
    cells(m),
    h('td', null, h('button', { class: 'btn sm', type: 'button', on: { click: () => feeDialog(m, d.default_rate, reload) } }, t('ตั้งค่าธรรมเนียม')))));
  return reportTable({
    cols: 12, emptyText: t('ยังไม่มีร้านค้า'),
    head: [
      h('tr', null, h('th', { class: 'rank', rowspan: 2, text: '#' }), h('th', { class: 'l', rowspan: 2, text: t('ร้านค้า') }),
        h('th', { rowspan: 2, text: t('อัตราตอนนี้') }),
        h('th', { class: 'grp', colspan: 3, text: t('เงินเข้า') }), h('th', { class: 'grp', colspan: 2, text: t('จับคู่สำเร็จ') }),
        h('th', { class: 'grp', colspan: 2, text: t('ยังไม่จับคู่') }), h('th', { rowspan: 2, text: t('ไม่มีค่าธรรมเนียม') }),
        h('th', { rowspan: 2 }, h('span', { class: 'sr-only', text: t('ตั้งค่าธรรมเนียม') }))),
      h('tr', null, [t('ยอด'), t('รายการ'), t('ค่าธรรมเนียม'), t('รายการ'), t('ค่าธรรมเนียม'), t('รายการ'), t('ค่าธรรมเนียม')].map((x) => h('th', { text: x }))),
    ],
    rows,
    foot: h('tr', null, h('td', null), h('td', { class: 'name', text: t('รวมทั้งหมด') }), h('td', null), cells(d.totals, true), h('td', null)),
  });
}

// ---------- platform pages ----------

async function platformOverview(ctx) {
  const attn = h('div');
  const top = h('div');
  const live = h('span', { class: 'live on' }, h('i'), h('span', { text: t('อัปเดตอัตโนมัติ') }));
  const dash = dashboardView({ url: '/global/dashboard', topSlot: top, range: S.platformRange });
  const needs = section({ title: t('ต้องดูแล'), en: 'Needs attention' }, attn);
  renderShell(ctx, pageFrame({ title: t('ภาพรวมทั้งระบบ'), en: 'Platform', actions: live },
    dash.tools,
    dash.body,
    can('platform.reports.view') ? h('div', { class: 'split' }, top, needs) : needs));
  loadMerchants().catch(() => {});
  const refresh = (again = false) => {
    fill(attn, () => api('/global/summary'), ({ data }) => {
      S.platform = data;
      return attention([
        { n: data.unrouted_month, tone: 'err', text: t('เงินเข้าในกลุ่มที่ยังไม่ผูกกับบัญชี'), hint: t('30 วันล่าสุด ต้องผูกกลุ่มให้ถูกร้าน'), href: can('platform.unrouted.view') ? '/unrouted' : null },
        { n: data.flagged_today, tone: 'err', text: t('รายการที่ชื่อร้านไม่ตรงกับบัญชี (วันนี้)'), hint: t('ไม่ถูกจับคู่อัตโนมัติ ตรวจในหน้าเงินเข้าของร้าน') },
        { n: data.requests.pending, tone: 'warn', text: t('คำขอชำระเงินที่รอจ่ายตอนนี้') },
        { n: data.unlinked_today, text: t('เงินเข้าวันนี้ที่ไม่ได้มาจากคำขอชำระเงิน'), hint: t('เช่น ลูกค้าสแกน QR ร้านโดยตรง') },
      ]);
    }, { refresh: again });
  };
  refresh();
  ctx.every(15_000, () => {
    refresh(true);
    dash.refresh();
  });
}

const SHOP_FILTERS = [['', tk('ทั้งหมด')], ['active', tk('ใช้งาน')], ['suspended', tk('ระงับ@@status')]];

function merchantsPage(ctx) {
  const list = h('div');
  const { state, save } = listQuery(ctx, { status: '', group: '' }, { status: SHOP_FILTERS.map(([k]) => k) });
  let all = null;
  let groups = [];
  const redraw = () => {
    if (all) list.replaceChildren(render(all));
  };
  const inGroup = (m) => !state.group || (state.group === 'none' ? m.group_id == null : String(m.group_id) === state.group);
  const groupSel = h('select', { class: 'inp', 'aria-label': t('กลุ่ม'), hidden: true, on: { change: (e) => { state.group = e.target.value; state.page = 1; save(); redraw(); } } });
  const fillGroupSel = () => {
    groupSel.replaceChildren(h('option', { value: '', text: t('ทุกกลุ่ม') }),
      ...groups.map((g) => h('option', { value: String(g.id), text: g.name, selected: String(g.id) === state.group })),
      h('option', { value: 'none', text: t('ไม่มีกลุ่ม'), selected: state.group === 'none' }));
    groupSel.hidden = !groups.length;
  };
  const render = (shops) => {
    if (!shops.length) return empty(t('ยังไม่มีร้านค้า'), t('กด "เพิ่มร้านค้า" เพื่อเริ่ม'));
    const found = shops.filter((m) => (!state.status || m.status === state.status) && inGroup(m) && matches(state.q, m.name, m.code, m.group_name));
    if (!found.length) return state.q ? noMatch(state.q) : empty(t('ไม่มีร้านค้าในสถานะนี้'));
    const { rows, pager: nav } = localPage(found, { state, save, redraw });
    const fees = isSuper(); // the server sends fee settings to the superadmin only
    return h('div', null, h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
      h('thead', null, h('tr', null, [t('ร้านค้า'), t('รหัส'), t('กลุ่ม'), t('สถานะ'), t('บัญชีธนาคาร'), t('ผู้ใช้'), ...(fees ? [t('ค่าธรรมเนียม')] : []), t('สร้างเมื่อ'), '']
        .map((label, i) => h('th', { class: i >= 4 && i <= 5 ? 'r' : null, text: label })))),
      h('tbody', null, rows.map((m) => h('tr', null,
        h('td', null, canOpenShops() ? h('a', { href: `#/m/${m.id}`, text: m.name }) : m.name),
        h('td', { class: 'mono nowrap', text: m.code }),
        h('td', { class: m.group_name ? null : 'muted', text: m.group_name ?? '—' }),
        h('td', null, badge(m.status === 'active' ? [t('ใช้งาน'), 'b-ok'] : [t('ระงับ@@status'), 'b-err'])),
        h('td', { class: 'r num', text: int(m.accounts) }),
        h('td', { class: 'r num', text: int(m.users) }),
        fees ? h('td', { class: 'c-fee' }, feeSetting(m)) : null,
        h('td', { class: 'nowrap', text: whenFull(m.created_at) }),
        h('td', null, h('div', { class: 'actions' },
          fees ? h('button', { class: 'btn sm', type: 'button', on: { click: () => feeDialog(m, S.feeDefault, reload) } }, t('ตั้งค่าธรรมเนียม')) : null,
          isSuper() ? h('button', { class: 'btn sm', type: 'button', on: { click: () => shopGroupDialog(m, groups, reload) } }, t('ตั้งกลุ่ม')) : null,
          isSuper() && m.status !== 'active' ? h('button', { class: 'btn sm danger', type: 'button', on: { click: () => deleteShopDialog(m, reload).catch(fail) } }, t('ลบร้าน')) : null,
          m.users === 0 && can('platform.merchants.edit') ? h('button', {
            class: 'btn sm primary', type: 'button',
            on: { click: () => ownerDialog(m, reload) },
          }, t('เพิ่มเจ้าของร้าน')) : null,
          canOpenShops() ? h('a', { class: 'btn sm', href: `#/m/${m.id}` }, t('เปิด@@open')) : null,
          can('platform.merchants.edit') ? h('button', {
            class: 'btn sm', type: 'button', on: { click: () => renameMerchant(m, { url: `/merchants/${m.id}`, onDone: reload }) },
          }, t('แก้ชื่อ')) : null,
          can('platform.merchants.edit') ? h('button', {
            class: `btn sm ${m.status === 'active' ? 'danger' : ''}`, type: 'button',
            on: { click: () => toggleMerchant(m) },
          }, m.status === 'active' ? t('ระงับ') : t('เปิดใช้งาน')) : null))))))), nav);
  };
  const keep = ([shops, gs]) => {
    all = shops;
    groups = gs;
    fillGroupSel();
    return render(shops);
  };
  const load = () => Promise.all([loadMerchants(true), loadGroups(true).catch(() => [])]);
  const reload = () => fill(list, load, keep, { refresh: true });
  const toggleMerchant = async (m) => {
    const suspend = m.status === 'active';
    const ok = await confirmDialog(suspend
      ? t('ระงับร้าน "{name}"? ผู้ใช้ของร้านจะเข้าระบบไม่ได้และ API key จะใช้ไม่ได้จนกว่าจะเปิดใช้งานอีกครั้ง เงินที่เข้ามายังถูกบันทึกตามปกติ', { name: m.name })
      : t('เปิดใช้งานร้าน "{name}" อีกครั้ง?', { name: m.name }), { title: suspend ? t('ระงับร้านค้า') : t('เปิดใช้งานร้านค้า'), confirm: suspend ? t('ระงับ') : t('เปิดใช้งาน'), danger: suspend });
    if (!ok) return;
    try {
      await api(`/merchants/${m.id}`, { method: 'PATCH', body: { status: suspend ? 'suspended' : 'active' } });
      S.merchantCache.delete(m.id);
      toast(suspend ? t('ระงับร้านค้าแล้ว') : t('เปิดใช้งานร้านค้าแล้ว'));
      reload();
    } catch (err) {
      fail(err);
    }
  };
  // a new shop is in nobody's list: staff limited to some shops cannot add one (the server refuses it too)
  const addBtn = can('platform.merchants.edit') && !isLimited()
    ? h('button', { class: 'btn primary', type: 'button', on: { click: () => createMerchantDialog(reload, groups) } }, t('เพิ่มร้านค้า')) : null;
  const groupsBtn = isSuper() ? h('button', { class: 'btn', type: 'button', on: { click: () => groupsDialog(reload).catch(fail) } }, t('จัดการกลุ่ม')) : null;
  const backups = isSuper() ? h('div') : null;
  renderShell(ctx, pageFrame({ title: t('ร้านค้า'), en: 'Merchants', actions: [groupsBtn, addBtn] },
    h('div', { class: 'toolbar' },
      searchBox({ value: state.q, placeholder: t('ค้นหาชื่อร้านหรือรหัสร้าน'), onSearch: (q) => { state.q = q; state.page = 1; save(); redraw(); } }),
      filterChips(SHOP_FILTERS.map(([k, label]) => [k, t(label)]), state.status, (k) => { state.status = k; state.page = 1; save(); redraw(); }),
      groupSel),
    section({ flush: true }, list),
    backups ? section({ title: t('ไฟล์ backup'), en: 'Backups', sub: t('ร้านที่ลบและบัญชีที่ย้าย'), flush: true }, backups) : null));
  fill(list, load, keep);
  if (backups) fill(backups, () => api('/backups'), ({ data }) => backupList(data));
}

/** The superadmin's backup files (deleted shops, moved accounts), each a download. */
function backupList(rows) {
  if (!rows.length) return empty(t('ยังไม่มีไฟล์ backup'));
  return h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
    h('thead', null, h('tr', null, [t('ไฟล์'), t('ประเภท'), t('ขนาด'), t('เมื่อ')].map((label) => h('th', { text: label })))),
    h('tbody', null, rows.map((b) => h('tr', null,
      h('td', null, h('a', { href: `/admin/api/backups/${encodeURIComponent(b.name)}`, download: b.name, class: 'mono small', text: b.name })),
      h('td', { text: b.kind === 'shop' ? t('ลบร้าน') : t('ย้ายบัญชี') }),
      h('td', { class: 'nowrap', text: `${int(Math.max(1, Math.round(b.size / 1024)))} KB` }),
      h('td', { class: 'nowrap', text: whenFull(b.at) }))))));
}

/** The superadmin deletes a suspended shop: what goes, who loses it, type its code, a reason; then the backup file. */
async function deleteShopDialog(merchant, onDone) {
  const { data: p } = await api(`/merchants/${merchant.id}/delete-preview`);
  const c = p.counts;
  const sums = p.money.map((x) => money(x.total, x.currency)).join(' · ');
  const losing = p.staff.map((u) => u.name);
  const blind = p.staff.filter((u) => u.left_empty).map((u) => u.name);
  const code = input({ name: 'code', required: true, autocomplete: 'off', 'aria-label': t('รหัสร้าน') });
  const submit = h('button', { class: 'btn danger', type: 'submit', disabled: true }, t('ลบร้านถาวร'));
  code.addEventListener('input', () => { submit.disabled = code.value.trim().toUpperCase() !== merchant.code; });
  const form = h('form', { class: 'form', novalidate: true },
    h('p', { class: 'callout err', text: t('จะลบถาวร: บัญชีธนาคาร {accounts} · ผู้ใช้ {users} · API key {keys} · คำขอชำระเงิน {requests} · เงินเข้า {payments} รายการ{v} · ข้อความที่อ่านไม่ออก {unparsed} · ข้อความรอส่ง {notices}', {
      accounts: int(c.accounts), users: int(c.users), keys: int(c.api_keys), requests: int(c.requests), payments: int(c.payments), v: sums ? ` (${sums})` : '',
      unparsed: int(c.unparsed), notices: int(c.notices),
    }) }),
    losing.length ? h('p', { class: 'note', text: t('ทีมงานที่จะเสียร้านนี้จากรายการ: {v}', { v: losing.join(', ') }) }) : null,
    blind.length ? h('p', { class: 'note', text: t('และจะไม่เห็นร้านไหนเลย: {v}', { v: blind.join(', ') }) }) : null,
    h('p', { class: 'note', text: t('ระบบเก็บทุกแถวไว้ในไฟล์ backup บน server (ไม่รวมรหัสผ่านและ secret) log การเปลี่ยนแปลงและ log คำขอยังอยู่ เงินและค่าธรรมเนียมของร้านนี้จะหายจากทุกรายงาน รวมรายงานย้อนหลัง') }),
    field(t('พิมพ์รหัสร้าน {code} เพื่อยืนยัน', { code: merchant.code }), code),
    field(t('เหตุผล'), h('textarea', { class: 'inp', name: 'reason', rows: 2, maxlength: 500, required: true })),
    formMsg(),
    h('div', { class: 'modal-foot' }, submit));
  const m = modal({ title: t('ลบร้าน {name}', { name: merchant.name }), content: form });
  onSubmit(form, async (fd) => {
    const reason = String(fd.get('reason') ?? '').trim();
    if (reason.length < 3) throw new Error(t('ใส่เหตุผลอย่างน้อย 3 ตัวอักษร'));
    const { data } = await api(`/merchants/${merchant.id}/delete`, { method: 'POST', body: { code: String(fd.get('code')).trim(), reason } });
    m.close();
    S.merchantCache.delete(merchant.id);
    S.merchants = null;
    onDone();
    modal({
      title: t('ลบร้าน {name} แล้ว', { name: merchant.name }),
      content: h('div', { class: 'stack' },
        h('p', { class: 'note', text: t('ไฟล์ backup อยู่บน server และดาวน์โหลดได้จากหน้านี้ทุกเมื่อ') }),
        h('a', { class: 'btn primary', href: `/admin/api/backups/${encodeURIComponent(data.backup)}`, download: data.backup }, t('ดาวน์โหลด backup'))),
    });
  });
}

/** The superadmin puts a shop into a group (or none): staff given the group see it at once. */
function shopGroupDialog(merchant, groups, onDone) {
  const sel = h('select', { class: 'inp', name: 'group_id' }, h('option', { value: '', text: t('ไม่มีกลุ่ม') }),
    groups.map((g) => h('option', { value: String(g.id), text: g.name, selected: g.id === merchant.group_id })));
  const form = h('form', { class: 'form', novalidate: true },
    field(t('กลุ่ม'), sel, groups.length ? t('ทีมงานที่ได้กลุ่มนี้จะเห็นร้านนี้ทันที') : t('ยังไม่มีกลุ่ม สร้างได้ที่ "จัดการกลุ่ม"')),
    formMsg(),
    h('div', { class: 'modal-foot' }, h('button', { class: 'btn primary', type: 'submit' }, t('บันทึก'))));
  const m = modal({ title: t('กลุ่มของร้าน {name}', { name: merchant.name }), content: form });
  onSubmit(form, async (fd) => {
    const groupId = fd.get('group_id') ? Number(fd.get('group_id')) : null;
    if (groupId !== (merchant.group_id ?? null)) await api(`/merchants/${merchant.id}`, { method: 'PATCH', body: { group_id: groupId } });
    m.close();
    toast(t('บันทึกกลุ่มแล้ว'));
    onDone();
  });
}

/** The superadmin's groups: add, rename, delete (naming the staff who lose the group, and who would see no shop). */
async function groupsDialog(onDone) {
  const box = h('div', { class: 'stack' });
  const m = modal({ title: t('จัดการกลุ่ม'), content: box });
  const draw = async () => {
    const [groups, people] = await Promise.all([loadGroups(true), api('/users').then((r) => r.data)]);
    const staff = people.filter((u) => u.kind === 'platform');
    const rows = groups.map((g) => {
      const name = input({ value: g.name, maxlength: 100, 'aria-label': t('ชื่อกลุ่ม') });
      const save = h('button', { class: 'btn sm', type: 'button' }, t('บันทึก'));
      save.addEventListener('click', () => act(save, async () => {
        await api(`/groups/${g.id}`, { method: 'PATCH', body: { name: name.value } });
        toast(t('บันทึกแล้ว'));
      }));
      const del = h('button', { class: 'btn sm danger', type: 'button' }, t('ลบ'));
      del.addEventListener('click', async () => {
        const losing = staff.filter((u) => (u.group_ids ?? []).includes(g.id));
        const blind = losing.filter((u) => !(u.merchant_ids ?? []).length && (u.group_ids ?? []).length === 1);
        const text = [t('ลบกลุ่ม "{v}"? ร้าน {int} ร้านในกลุ่มนี้จะไม่มีกลุ่ม', { v: g.name, int: int(g.shops) }),
          losing.length ? t('ทีมงานที่จะเสียกลุ่มนี้ (ต้องเข้าระบบใหม่): {v}', { v: losing.map((u) => u.name).join(', ') }) : null,
          blind.length ? t('และจะไม่เห็นร้านไหนเลย: {v}', { v: blind.map((u) => u.name).join(', ') }) : null].filter(Boolean).join(' ');
        if (!(await confirmDialog(text, { title: t('ลบกลุ่ม'), confirm: t('ลบกลุ่ม'), danger: true }))) return;
        await act(del, () => api(`/groups/${g.id}`, { method: 'DELETE' }));
      });
      return h('li', { class: 'group-row' }, name, h('span', { class: 'muted small nowrap', text: t('{int} ร้าน', { int: int(g.shops) }) }), save, del);
    });
    const add = input({ maxlength: 100, placeholder: t('ชื่อกลุ่มใหม่'), 'aria-label': t('ชื่อกลุ่มใหม่') });
    const addBtn = h('button', { class: 'btn sm primary', type: 'button' }, t('เพิ่มกลุ่ม'));
    addBtn.addEventListener('click', () => act(addBtn, () => api('/groups', { method: 'POST', body: { name: add.value } })));
    box.replaceChildren(
      h('p', { class: 'note', text: t('ร้านหนึ่งอยู่ได้ 1 กลุ่ม ทีมงานที่ได้กลุ่มจะเห็นทุกร้านในกลุ่ม รวมร้านที่เพิ่มเข้ากลุ่มภายหลัง') }),
      groups.length ? h('ul', { class: 'group-list' }, rows) : empty(t('ยังไม่มีกลุ่ม')),
      h('div', { class: 'group-row' }, add, addBtn));
  };
  // an action, then the list again (and the page behind it)
  async function act(btn, run) {
    busy(btn, true);
    try {
      await run();
      await draw();
      onDone?.();
    } catch (err) {
      fail(err);
    } finally {
      busy(btn, false);
    }
  }
  await draw();
  return m;
}

/** An owner for a shop that has none (whoever may add shops may add their owners). */
function ownerDialog(merchant, onDone) {
  const email = input({ name: 'email', type: 'email', required: true });
  const form = h('form', { class: 'form', novalidate: true },
    field(t('อีเมลเจ้าของร้าน'), email),
    field(t('ชื่อเจ้าของร้าน'), input({ name: 'name', required: true, maxlength: 150 })),
    formMsg(),
    h('div', { class: 'modal-foot' }, h('button', { class: 'btn primary', type: 'submit' }, t('เพิ่มเจ้าของร้าน'))));
  const m = modal({ title: t('เพิ่มเจ้าของร้าน {name}', { name: merchant.name }), content: form });
  onSubmit(form, async (fd) => {
    const r = await api(`/merchants/${merchant.id}/owner`, { method: 'POST', body: Object.fromEntries(fd) });
    m.close();
    onDone?.();
    revealDialog({
      title: t('เพิ่ม {name} เป็นเจ้าของร้านแล้ว', { name: r.data.name }),
      intro: t('ส่งข้อมูลเข้าสู่ระบบนี้ให้เจ้าของร้านผ่านช่องทางที่ปลอดภัย รหัสผ่านใช้ได้ครั้งเดียวและต้องเปลี่ยนตอนเข้าครั้งแรก'),
      items: [
        { label: t('หน้าเข้าสู่ระบบ'), value: `${location.origin}/admin` },
        { label: t('อีเมล'), value: r.data.email },
        { label: t('รหัสผ่านชั่วคราว'), value: r.temporary_password },
      ],
    });
  });
  email.focus();
}

function createMerchantDialog(onDone, groups = []) {
  const name = input({ name: 'name', required: true, maxlength: 150 });
  // the superadmin puts the new shop into a group right away
  const groupSel = isSuper() && groups.length ? h('select', { class: 'inp', name: 'group_id' }, h('option', { value: '', text: t('ไม่มีกลุ่ม') }),
    groups.map((g) => h('option', { value: String(g.id), text: g.name }))) : null;
  const form = h('form', { class: 'form', novalidate: true },
    field(t('ชื่อร้าน'), name, t('ระบบสร้างรหัสร้านให้เอง (เช่น M7K2Q9XD) ใช้ในรายงานและ CSV')),
    groupSel ? field(t('กลุ่ม'), groupSel) : null,
    field(t('อีเมลเจ้าของร้าน'), input({ name: 'owner_email', type: 'email', required: true })),
    field(t('ชื่อเจ้าของร้าน'), input({ name: 'owner_name', required: true, maxlength: 150 })),
    formMsg(),
    h('div', { class: 'modal-foot' }, h('button', { class: 'btn primary', type: 'submit' }, t('สร้างร้านค้า'))));
  const m = modal({ title: t('เพิ่มร้านค้า'), content: form });
  onSubmit(form, async (fd) => {
    const { group_id: groupId, ...body } = Object.fromEntries(fd);
    const r = await api('/merchants', { method: 'POST', body: groupId ? { ...body, group_id: Number(groupId) } : body });
    m.close();
    onDone?.();
    revealDialog({
      title: t('สร้างร้าน {name} ({code}) แล้ว', { name: r.data.name, code: r.data.code }),
      intro: t('ส่งข้อมูลเข้าสู่ระบบนี้ให้เจ้าของร้านผ่านช่องทางที่ปลอดภัย รหัสผ่านใช้ได้ครั้งเดียวและต้องเปลี่ยนตอนเข้าครั้งแรก'),
      items: [
        { label: t('หน้าเข้าสู่ระบบ'), value: `${location.origin}/admin` },
        { label: t('อีเมล'), value: r.owner.email },
        { label: t('รหัสผ่านชั่วคราว'), value: r.temporary_password },
      ],
    });
  });
  name.focus();
}

/** A custom staff member's role with the menus it opens, e.g. "กำหนดเอง: ภาพรวม, บันทึก (log)". */
function staffRoleText(u) {
  if (u.role !== 'platform_custom') return roleLabel(u.role);
  const have = new Set(u.custom_permissions ?? []);
  const menus = (S.meta?.platform?.menus ?? [])
    .filter((m) => have.has(m.view) || (m.edit && have.has(m.edit)))
    .map((m) => (m.edit && have.has(m.edit) ? t('{label} (แก้ไข)', { label: t(m.label) }) : t(m.label)));
  return menus.length ? `${roleLabel(u.role)}: ${menus.join(', ')}` : roleLabel(u.role);
}

/** What a staff member sees, for the staff table: "every shop", or up to three groups / shops and how many more. */
function staffShopsText(u, names, groupNames) {
  if (u.is_superadmin || !u.limited) return h('span', { text: t('ทุกร้าน') });
  const all = [...(u.group_ids ?? []).map((id) => t('กลุ่ม {v}', { v: groupNames.get(id) ?? `#${id}` })), ...(u.merchant_ids ?? []).map((id) => names.get(id) ?? `#${id}`)];
  if (!all.length) return h('span', { class: 'muted', text: t('ไม่เห็นร้านไหน') });
  const shown = all.slice(0, 3).join(', ');
  return h('span', { title: all.join(', '), text: all.length > 3 ? t('{v} และอีก {int} ร้าน', { v: shown, int: int(all.length - 3) }) : shown });
}

const USER_FILTERS = [['', tk('ทั้งหมด')], ['active', tk('ใช้งาน')], ['disabled', tk('ปิดใช้งาน@@status')]];

async function usersPage(ctx) {
  const list = h('div');
  const { state, save } = listQuery(ctx, { status: '' }, { status: USER_FILTERS.map(([k]) => k) });
  const reload = () => route(); // redrawn from the address, so the search and filter stay
  let data = null;
  const redraw = () => {
    if (data) list.replaceChildren(draw(data));
  };
  const editShopUsers = can('platform.users.edit');
  const addBtn = editShopUsers || isSuper() ? h('button', { class: 'btn primary', type: 'button', on: { click: () => addUserDialog(reload).catch(fail) } }, t('เพิ่มผู้ใช้')) : null;
  renderShell(ctx, pageFrame({ title: t('ผู้ใช้ทั้งหมด'), en: 'Users', actions: addBtn },
    h('p', { class: 'note', text: t('ทีมงานแพลตฟอร์มเห็นเฉพาะเมนูและร้านที่ได้รับสิทธิ์ และต้องใช้ 2FA ทุกการกระทำถูกบันทึกใน log') }),
    h('div', { class: 'toolbar' },
      searchBox({ value: state.q, placeholder: t('ค้นหาชื่อ อีเมล หรือร้านค้า'), onSearch: (q) => { state.q = q; state.page = 1; save(); redraw(); } }),
      filterChips(USER_FILTERS.map(([k, label]) => [k, t(label)]), state.status, (k) => { state.status = k; state.page = 1; save(); redraw(); })),
    list));
  const confirmThen = async (message, opts, fn) => {
    if (!(await confirmDialog(message, opts))) return;
    try {
      await fn();
    } catch (err) {
      fail(err);
    }
  };
  const statusBadge = (u) => badge(u.status === 'active' ? (u.must_change_password ? [t('รอเปลี่ยนรหัสผ่าน'), 'b-wait'] : [t('ใช้งาน'), 'b-ok']) : [t('ปิดใช้งาน@@status'), 'b-err']);
  const toggleBody = (u) => ({ status: u.status === 'active' ? 'disabled' : 'active' });
  const toggleText = (u) => (u.status === 'active' ? t('ปิดบัญชีของ {name}? ผู้ใช้จะออกจากระบบทุกเครื่องทันที', { name: u.name }) : t('เปิดบัญชีของ {name} อีกครั้ง?', { name: u.name }));
  const toggleOpts = (u) => ({ title: u.status === 'active' ? t('ปิดบัญชี') : t('เปิดบัญชี'), confirm: u.status === 'active' ? t('ปิดบัญชี') : t('เปิดบัญชี'), danger: u.status === 'active' });

  const staffActions = (u) => {
    if (u.is_superadmin) return h('span', { class: 'muted small', text: u.id === S.me.user.id ? t('คุณ') : '' });
    if (!isSuper()) return null;
    return h('div', { class: 'actions' },
      h('button', { class: 'btn sm', type: 'button', on: { click: () => platformUserDialog(u, reload).catch(fail) } }, t('แก้ไข')),
      h('button', {
        class: 'btn sm', type: 'button',
        on: {
          click: () => confirmThen(t('รีเซ็ตรหัสผ่านของ {name}? ผู้ใช้จะออกจากระบบทุกเครื่อง', { name: u.name }), { title: t('รีเซ็ตรหัสผ่าน'), confirm: t('รีเซ็ต') }, async () => {
            const r = await api(`/platform-users/${u.id}/reset-password`, { method: 'POST' });
            revealDialog({ title: t('รหัสผ่านชั่วคราว'), intro: t('ส่งให้ {name} โดยตรง ใช้ได้ครั้งเดียว', { name: u.name }), items: signInItems(u.email, r.temporary_password) });
          }),
        },
      }, t('รีเซ็ตรหัสผ่าน')),
      u.totp_enabled ? h('button', {
        class: 'btn sm', type: 'button',
        on: {
          click: async () => {
            const why = await reasonDialog({ title: t('รีเซ็ต 2FA ของ {name}', { name: u.name }), intro: t('ผู้ใช้จะออกจากระบบทุกเครื่อง และต้องตั้ง 2FA ใหม่ตอนเข้าครั้งถัดไป'), confirm: t('รีเซ็ต 2FA'), danger: true, optional: true });
            if (why == null) return;
            try {
              await api(`/platform-users/${u.id}/reset-2fa`, { method: 'POST', body: why ? { reason: why } : {} });
              toast(t('รีเซ็ต 2FA ของ {name} แล้ว', { name: u.name }));
              reload();
            } catch (err) {
              fail(err);
            }
          },
        },
      }, t('รีเซ็ต 2FA')) : null,
      h('button', {
        class: `btn sm ${u.status === 'active' ? 'danger' : ''}`, type: 'button',
        on: { click: () => confirmThen(toggleText(u), toggleOpts(u), async () => { await api(`/platform-users/${u.id}`, { method: 'PATCH', body: toggleBody(u) }); reload(); }) },
      }, u.status === 'active' ? t('ปิดบัญชี') : t('เปิดบัญชี')));
  };
  const shopActions = (u) => {
    if (!editShopUsers || !mayManage(u)) return null;
    const uctx = { base: `/m/${u.merchant_id}` };
    return h('div', { class: 'actions' },
      h('button', { class: 'btn sm', type: 'button', on: { click: () => userDialog(uctx, u, reload) } }, t('แก้ไข')),
      h('button', { class: 'btn sm', type: 'button', on: { click: () => resetPassword(uctx, u) } }, t('รีเซ็ตรหัสผ่าน')),
      u.totp_enabled ? h('button', { class: 'btn sm', type: 'button', on: { click: () => resetTwoFactor(uctx, u, reload) } }, t('รีเซ็ต 2FA')) : null,
      h('button', {
        class: `btn sm ${u.status === 'active' ? 'danger' : ''}`, type: 'button',
        on: { click: () => confirmThen(toggleText(u), toggleOpts(u), async () => { await api(`/m/${u.merchant_id}/users/${u.id}`, { method: 'PATCH', body: toggleBody(u) }); reload(); }) },
      }, u.status === 'active' ? t('ปิดบัญชี') : t('เปิดบัญชี')));
  };
  const table = (head, rows) => h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
    h('thead', null, h('tr', null, head.map((label) => h('th', { text: label })))), h('tbody', null, rows)));
  const draw = ({ users, names, groupNames }) => {
    const keep = (u) => (!state.status || u.status === state.status) && matches(state.q, u.name, u.email, u.kind === 'shop' ? names.get(u.merchant_id) : null);
    const staff = users.filter((u) => u.kind !== 'shop' && keep(u));
    const shop = users.filter((u) => u.kind === 'shop' && keep(u));
    const filtered = Boolean(state.q || state.status);
    const none = () => (state.q ? noMatch(state.q) : empty(t('ไม่มีผู้ใช้ในสถานะนี้')));
    // shop staff can run long: they get pages; the platform team is a handful of people
    const shopPage = localPage(shop, { state, save, redraw });
    return h('div', { class: 'stack' },
      // staff limited to some shops get the people of those shops only, not the platform team
      isLimited() ? null : section({ title: t('ทีมงานแพลตฟอร์ม'), flush: true }, !staff.length ? none() : table([t('ชื่อ'), t('บทบาท'), t('ร้านที่เห็น'), '2FA', t('สถานะ'), t('เข้าระบบล่าสุด'), ''], staff.map((u) => h('tr', null,
        h('td', null, h('div', { text: u.name }), h('div', { class: 'muted small', text: u.email })),
        h('td', { text: staffRoleText(u) }),
        h('td', null, staffShopsText(u, names, groupNames)),
        h('td', null, badge(u.totp_enabled ? [t('เปิด'), 'b-ok'] : [t('ยังไม่ตั้ง'), 'b-wait'])),
        h('td', null, statusBadge(u)),
        h('td', { class: 'nowrap', text: whenFull(u.last_login_at) }),
        h('td', null, staffActions(u)))))),
      section({ title: t('พนักงานร้าน'), flush: true }, shop.length ? [table([t('ชื่อ'), t('ร้านค้า'), t('บทบาท'), '2FA', t('สถานะ'), t('เข้าระบบล่าสุด'), ''], shopPage.rows.map((u) => h('tr', null,
        h('td', null, h('div', { text: u.name }), h('div', { class: 'muted small', text: u.email })),
        h('td', { text: names.get(u.merchant_id) ?? `#${u.merchant_id}` }),
        h('td', { text: roleLabel(u.role) }),
        h('td', null, badge(u.totp_enabled ? [t('เปิด'), 'b-ok'] : [t('ปิด'), ''])),
        h('td', null, statusBadge(u)),
        h('td', { class: 'nowrap', text: whenFull(u.last_login_at) }),
        h('td', null, shopActions(u))))), shopPage.pager] : filtered ? none() : empty(t('ยังไม่มีพนักงานร้าน'))));
  };
  fill(list, async () => {
    const [users, merchants, groups] = await Promise.all([api('/users'), loadMerchants(), loadGroups(true).catch(() => [])]);
    return { users: users.data, names: new Map(merchants.map((m) => [m.id, m.name])), groupNames: new Map(groups.map((g) => [g.id, g.name])) };
  }, (loaded) => {
    data = loaded;
    return draw(loaded);
  });
}

/** Platform role preset + per-menu table (see / change). value() → { role, permissions? } for the API. */
function platformRoleFields(initialRole = 'platform_finance', initialPerms = []) {
  const meta = S.meta.platform;
  const select = h('select', { class: 'inp', name: 'prole' },
    Object.entries(meta.roles).map(([key, r]) => h('option', { value: key, text: t(r.label), selected: key === initialRole })));
  const boxes = new Map();
  const box = (key) => {
    const b = h('input', { type: 'checkbox', 'aria-label': meta.permissions[key] });
    boxes.set(key, b);
    return b;
  };
  // menus about every shop: marked while the shop field says "chosen shops" (those rights do not apply then)
  const allShops = new Set(meta.all_shops ?? []);
  const offRows = [];
  const rows = meta.menus.map((mn) => {
    const off = allShops.has(mn.view) || (mn.edit && allShops.has(mn.edit))
      ? h('span', { class: 'off-hint small muted', hidden: true, text: t('ใช้ไม่ได้เมื่อเห็นเฉพาะบางร้าน') }) : null;
    const tr = h('tr', null,
      h('td', null, h('span', { text: t(mn.label) }), off),
      h('td', { class: 'c' }, box(mn.view)),
      h('td', { class: 'c' }, mn.edit ? box(mn.edit) : h('span', { class: 'muted', text: '—' })));
    if (off) offRows.push({ tr, off });
    return tr;
  });
  const checked = () => [...boxes].filter(([, b]) => b.checked).map(([k]) => k);
  const setTo = (keys) => {
    for (const [k, b] of boxes) b.checked = keys.includes(k);
  };
  const matchingRole = () => {
    const have = checked();
    return Object.entries(meta.roles).find(([key, r]) => key !== 'platform_custom'
      && r.permissions.length === have.length && r.permissions.every((p) => have.includes(p)))?.[0] ?? 'platform_custom';
  };
  setTo(initialRole === 'platform_custom' ? initialPerms : meta.roles[initialRole]?.permissions ?? []);
  select.addEventListener('change', () => {
    if (select.value !== 'platform_custom') setTo(meta.roles[select.value].permissions);
  });
  for (const mn of meta.menus) {
    boxes.get(mn.view).addEventListener('change', (e) => {
      if (!e.target.checked && mn.edit) boxes.get(mn.edit).checked = false; // no change without seeing
      select.value = matchingRole();
    });
    if (mn.edit) {
      boxes.get(mn.edit).addEventListener('change', (e) => {
        if (e.target.checked) boxes.get(mn.view).checked = true; // change implies see
        select.value = matchingRole();
      });
    }
  }
  return {
    el: [
      field(t('บทบาท'), select, t('เลือกบทบาทสำเร็จรูป หรือติ๊กเมนูเอง (บทบาทจะเป็น "กำหนดเอง")')),
      h('div', { class: 'table-wrap' }, h('table', { class: 'table perm-matrix' },
        h('thead', null, h('tr', null, h('th', { text: t('เมนู') }), h('th', { class: 'c', text: t('ดู') }), h('th', { class: 'c', text: t('แก้ไข') }))),
        h('tbody', null, rows))),
    ],
    value: () => (select.value === 'platform_custom' ? { role: 'platform_custom', permissions: checked() } : { role: select.value }),
    /** The shop field chose "chosen shops" (true) or every shop (false). */
    setLimited: (on) => {
      for (const { tr, off } of offRows) {
        tr.classList.toggle('is-off', on);
        off.hidden = !on;
      }
    },
  };
}

/**
 * Which shops a staff member sees: every shop (also those added later), or the groups and shops ticked (a ticked
 * group's shops show ticked and locked: they come with the group, also those added to it later).
 * initial: null = every shop, else { merchant_ids, group_ids }. value() → null | { merchant_ids, group_ids }; nothing
 * ticked is refused here as on the server.
 */
function shopScopeFields(merchants, groups, initial = null, { onChange = () => {} } = {}) {
  const every = h('input', { type: 'radio', name: 'shop_scope', value: 'all', checked: initial == null });
  const some = h('input', { type: 'radio', name: 'shop_scope', value: 'some', checked: initial != null });
  const chosenShops = new Set(initial?.merchant_ids ?? []);
  const chosenGroups = new Set(initial?.group_ids ?? []);
  const groupPicks = groups.map((g) => {
    const box = h('input', { type: 'checkbox', value: g.id, checked: chosenGroups.has(g.id), 'aria-label': g.name });
    return { g, box, row: h('label', { class: 'check' }, box, h('span', null, g.name, ' ', h('span', { class: 'small muted', text: t('({int} ร้าน)', { int: int(g.shops) }) }))) };
  });
  const groupName = new Map(groups.map((g) => [g.id, g.name]));
  const picks = merchants.map((m) => {
    const box = h('input', { type: 'checkbox', value: m.id, checked: chosenShops.has(m.id), 'aria-label': m.name });
    const via = h('span', { class: 'small muted', hidden: true });
    return {
      m, box, via,
      row: h('label', { class: 'check' }, box, h('span', null, m.name, ' ', h('span', { class: 'mono small muted', text: m.code }), ' ', via),
        m.status === 'active' ? null : badge([t('ระงับ@@status'), 'b-err'])),
    };
  });
  const tickedGroups = () => new Set(groupPicks.filter((x) => x.box.checked).map((x) => x.g.id));
  // a shop of a ticked group: ticked and locked, saved through the group
  const lockGroupShops = () => {
    const ticked = tickedGroups();
    for (const x of picks) {
      const covered = x.m.group_id != null && ticked.has(x.m.group_id);
      x.box.disabled = covered;
      if (covered) x.box.checked = true;
      else if (x.box.dataset.covered === '1') x.box.checked = chosenShops.has(x.m.id);
      x.box.dataset.covered = covered ? '1' : '';
      x.via.hidden = !covered;
      x.via.textContent = covered ? t('(ผ่านกลุ่ม {v})', { v: groupName.get(x.m.group_id) ?? '' }) : '';
    }
  };
  for (const x of groupPicks) x.box.addEventListener('change', lockGroupShops);
  for (const x of picks) x.box.addEventListener('change', () => (x.box.checked ? chosenShops.add(x.m.id) : chosenShops.delete(x.m.id)));
  const filter = merchants.length > 8 ? h('input', { class: 'inp', type: 'search', placeholder: t('ค้นหาชื่อร้านหรือรหัสร้าน'), 'aria-label': t('ค้นหาร้าน') }) : null;
  filter?.addEventListener('input', () => {
    for (const x of picks) x.row.hidden = !matches(filter.value.trim(), x.m.name, x.m.code);
  });
  const picker = h('div', { class: 'stack shop-picker', hidden: initial == null },
    groupPicks.length ? h('div', { class: 'stack' }, h('span', { class: 'small', text: t('กลุ่มร้าน') }), h('div', { class: 'checks shop-picks' }, groupPicks.map((x) => x.row))) : null,
    h('span', { class: 'small', text: t('ร้าน') }),
    filter,
    h('div', { class: 'checks shop-picks' }, picks.map((x) => x.row)),
    h('p', { class: 'note', text: t('คนที่เห็นเฉพาะบางร้าน: หน้าภาพรวม รายงานรวม ผู้ใช้ และ log จะนับเฉพาะร้านที่เลือก ไม่เห็นเงินเข้าที่ยังไม่ระบุร้านและสถานะระบบ และเพิ่มร้านใหม่ไม่ได้ (ร้านใหม่ต้องมาติ๊กเพิ่มที่นี่ หรือใส่เข้ากลุ่มที่เขาได้)') }));
  const sync = () => {
    picker.hidden = !some.checked;
    onChange(some.checked);
  };
  every.addEventListener('change', sync);
  some.addEventListener('change', sync);
  lockGroupShops();
  sync();
  return {
    el: h('div', { class: 'field shop-scope', role: 'radiogroup', 'aria-label': t('ร้านที่เห็น') },
      h('span', { text: t('ร้านที่เห็น') }),
      h('label', { class: 'check' }, every, h('span', { text: t('ทุกร้าน (รวมร้านที่เพิ่มภายหลัง)') })),
      h('label', { class: 'check' }, some, h('span', { text: t('เฉพาะกลุ่มหรือร้านที่เลือก') })),
      picker),
    value: () => {
      if (every.checked) return null;
      const groupIds = [...tickedGroups()].sort((a, b) => a - b);
      const shopIds = picks.filter((x) => x.box.checked && !x.box.disabled).map((x) => x.m.id);
      if (!groupIds.length && !shopIds.length) throw new Error(t('เลือกอย่างน้อย 1 กลุ่มหรือ 1 ร้าน หรือให้เห็นทุกร้าน'));
      return { merchant_ids: shopIds, group_ids: groupIds };
    },
  };
}

/** What the staff dialogs send for a scope (null = every shop). */
const scopeBody = (v) => ({ merchant_ids: v?.merchant_ids ?? null, group_ids: v?.group_ids ?? null });
/** A staff member's scope as the dialogs hold it: null = every shop. */
const scopeOf = (u) => (u.limited ? { merchant_ids: u.merchant_ids ?? [], group_ids: u.group_ids ?? [] } : null);

/** Superadmin and staff with "users: edit" add shop staff; only the superadmin adds platform staff. */
async function addUserDialog(onDone) {
  const [merchants, groups] = await Promise.all([loadMerchants(), isSuper() ? loadGroups(true) : []]);
  const kind = isSuper() ? h('select', { class: 'inp', name: 'kind' },
    h('option', { value: 'shop', text: t('พนักงานร้าน') }), h('option', { value: 'platform', text: t('ทีมงานแพลตฟอร์ม') })) : null;
  const shopSel = h('select', { class: 'inp', name: 'merchant_id' }, h('option', { value: '', text: t('เลือกร้าน') }),
    merchants.map((m) => h('option', { value: m.id, text: `${m.name} (${m.code})` })));
  const shopRole = roleFields('viewer', []);
  const staffRole = isSuper() ? platformRoleFields('platform_finance', []) : null;
  const staffShops = isSuper() ? shopScopeFields(merchants, groups, null, { onChange: (on) => staffRole.setLimited(on) }) : null;
  const shopPart = h('div', { class: 'stack' }, field(t('ร้าน'), shopSel), shopRole.el);
  const staffPart = staffRole ? h('div', { class: 'stack', hidden: true }, staffRole.el, staffShops.el,
    h('p', { class: 'note', text: t('ทีมงานแพลตฟอร์มต้องตั้ง 2FA ตอนเข้าระบบครั้งแรก') })) : null;
  kind?.addEventListener('change', () => {
    shopPart.hidden = kind.value === 'platform';
    staffPart.hidden = kind.value !== 'platform';
  });
  const form = h('form', { class: 'form', novalidate: true },
    kind ? field(t('ประเภทผู้ใช้'), kind) : null,
    field(t('อีเมล'), input({ name: 'email', type: 'email', required: true })),
    field(t('ชื่อ'), input({ name: 'name', required: true, maxlength: 150 })),
    shopPart, staffPart,
    formMsg(),
    h('div', { class: 'modal-foot' }, h('button', { class: 'btn primary', type: 'submit' }, t('เพิ่มผู้ใช้'))));
  const m = modal({ title: t('เพิ่มผู้ใช้'), content: form });
  onSubmit(form, async (fd) => {
    const who = { email: String(fd.get('email') ?? '').trim(), name: String(fd.get('name') ?? '').trim() };
    const platform = kind?.value === 'platform';
    let r;
    if (platform) {
      r = await api('/platform-users', { method: 'POST', body: { ...who, ...staffRole.value(), ...scopeBody(staffShops.value()) } });
    } else {
      if (!fd.get('merchant_id')) throw new Error(t('เลือกร้านที่จะเพิ่มพนักงาน'));
      const body = { ...who, role: fd.get('role') };
      if (body.role === 'custom') body.permissions = fd.getAll('perm');
      r = await api(`/m/${fd.get('merchant_id')}/users`, { method: 'POST', body });
    }
    m.close();
    onDone?.();
    revealDialog({
      title: t('เพิ่ม {name} แล้ว', { name: r.data.name }),
      intro: platform
        ? t('ส่งข้อมูลนี้ให้ผู้ใช้โดยตรง รหัสผ่านใช้ได้ครั้งเดียวและต้องเปลี่ยนตอนเข้าครั้งแรก จากนั้นต้องตั้ง 2FA')
        : t('ส่งข้อมูลนี้ให้ผู้ใช้โดยตรง รหัสผ่านใช้ได้ครั้งเดียวและต้องเปลี่ยนตอนเข้าครั้งแรก'),
      items: [{ label: t('หน้าเข้าสู่ระบบ'), value: `${location.origin}/admin` }, { label: t('อีเมล'), value: r.data.email }, { label: t('รหัสผ่านชั่วคราว'), value: r.temporary_password }],
    });
  });
}

async function platformUserDialog(u, onDone) {
  const roleUi = platformRoleFields(u.role, u.custom_permissions ?? []);
  const [merchants, groups] = await Promise.all([loadMerchants(), loadGroups(true)]);
  const shopsUi = shopScopeFields(merchants, groups, scopeOf(u), { onChange: (on) => roleUi.setLimited(on) });
  const form = h('form', { class: 'form', novalidate: true },
    field(t('อีเมล'), input({ name: 'email', type: 'email', required: true, value: u.email }), t('เปลี่ยนอีเมล สิทธิ์ ร้านที่เห็น หรือสถานะแล้ว ผู้ใช้ต้องเข้าระบบใหม่')),
    field(t('ชื่อ'), input({ name: 'name', required: true, maxlength: 150, value: u.name })),
    roleUi.el,
    shopsUi.el,
    field(t('สถานะ'), h('select', { class: 'inp', name: 'status' },
      h('option', { value: 'active', text: t('ใช้งาน'), selected: u.status === 'active' }),
      h('option', { value: 'disabled', text: t('ปิดใช้งาน (ออกจากระบบทุกเครื่องทันที)'), selected: u.status !== 'active' }))),
    formMsg(),
    h('div', { class: 'modal-foot' }, h('button', { class: 'btn primary', type: 'submit' }, t('บันทึก'))));
  const m = modal({ title: t('แก้ไข {name}', { name: u.name }), content: form });
  onSubmit(form, async (fd) => {
    const body = {};
    const name = String(fd.get('name') ?? '').trim();
    const email = String(fd.get('email') ?? '').trim().toLowerCase();
    if (name !== u.name) body.name = name;
    if (email !== u.email) body.email = email;
    const rv = roleUi.value();
    const sameList = (a, b) => JSON.stringify([...(a ?? [])].sort()) === JSON.stringify([...(b ?? [])].sort());
    if (rv.role !== u.role || (rv.role === 'platform_custom' && !sameList(rv.permissions, u.custom_permissions))) {
      body.role = rv.role;
      if (rv.permissions) body.permissions = rv.permissions;
    }
    const scope = shopsUi.value();
    if (JSON.stringify(scope) !== JSON.stringify(scopeOf(u))) Object.assign(body, scopeBody(scope)); // ids sorted on both sides
    if (fd.get('status') !== u.status) body.status = fd.get('status');
    if (Object.keys(body).length) await api(`/platform-users/${u.id}`, { method: 'PATCH', body });
    m.close();
    toast(t('บันทึกแล้ว'));
    onDone();
  });
}

function unroutedPage(ctx) {
  const slot = h('div');
  const query = listQuery(ctx);
  const list = serverList(ctx, {
    slot, url: '/unrouted', query,
    renderItem: (tx) => h('li', { class: 'rowi' },
      h('div', { class: 'amt' }, money(tx.amount, tx.currency), h('small', { text: when(tx.received_at) })),
      h('div', { class: 'main-col' },
        h('div', { class: 'who', text: tx.payer_name || t('ไม่ทราบชื่อผู้จ่าย') }),
        h('div', { class: 'meta' },
          h('span', { text: t('ชื่อร้านในแจ้งเตือน: {v}', { v: tx.notice_name ?? '—' }) }),
          h('span', null, tn('กลุ่ม {chat}', { chat: h('span', { class: 'mono', text: tx.tg_chat_id ?? '—' }) })),
          h('span', null, 'Trx ', h('span', { class: 'mono', text: tx.trx_id })),
          bankMark(tx.bank))),
      h('div', { class: 'state' }, badge([t('ยังไม่ระบุร้าน'), 'b-err']),
        can('platform.unrouted.edit') ? h('button', { class: 'btn sm', type: 'button', on: { click: () => moveTxDialog(tx).catch(fail) } }, t('ย้ายไปร้าน')) : null)),
    emptyView: () => empty(t('ไม่มีรายการค้าง'), t('ทุกกลุ่มที่มีเงินเข้าถูกผูกกับบัญชีแล้ว')),
  });
  renderShell(ctx, pageFrame({ title: t('เงินเข้าที่ยังไม่ระบุร้าน'), en: 'Unrouted' },
    h('div', { class: 'callout' },
      h('strong', { text: t('แจ้งเตือนจากธนาคารในกลุ่ม Telegram ที่ยังไม่ได้ผูกกับบัญชีใด') }),
      h('span', { text: t('ระบบเก็บไว้ครบแต่ยังไม่นับให้ร้านไหน เมื่อร้านผูกกลุ่มนั้นกับบัญชี (ด้วยรหัสจับคู่) รายการของธนาคารเดียวกับบัญชีจะย้ายไปที่บัญชีนั้นโดยอัตโนมัติ') })),
    h('div', { class: 'toolbar' }, searchBox({ value: query.state.q, placeholder: t('ค้นหา Trx ID, ชื่อผู้จ่าย หรือยอดเงิน'), onSearch: (q) => list.search(q) })),
    section({ flush: true }, slot)));
  list.load();
}

const ACTIONS = {
  login: tk('เข้าสู่ระบบ@@event'), 'login.failed': tk('ใส่รหัสผ่านผิด@@event'), 'login.locked': tk('บัญชีถูกล็อก (รหัสผิดหลายครั้ง)@@event'), 'login.mfa_failed': tk('รหัส 2FA ผิดหลายครั้ง@@event'),
  'superadmin.create': tk('สร้าง superadmin@@event'), 'superadmin.reset_password': tk('รีเซ็ตรหัสผ่าน superadmin (จาก server)@@event'),
  'superadmin.reset_password_2fa': tk('รีเซ็ตรหัสผ่านและ 2FA superadmin (จาก server)@@event'),
  'user.create': tk('เพิ่มผู้ใช้@@event'), 'user.update': tk('แก้ไขผู้ใช้@@event'), 'user.reset_password': tk('รีเซ็ตรหัสผ่านผู้ใช้@@event'), 'user.change_password': tk('เปลี่ยนรหัสผ่าน@@event'),
  'user.2fa_enabled': tk('เปิด 2FA@@event'), 'user.2fa_disabled': tk('ปิด 2FA@@event'),
  'merchant.create': tk('เพิ่มร้านค้า@@event'), 'merchant.update': tk('แก้ไขร้านค้า@@event'),
  'account.create': tk('เพิ่มบัญชีธนาคาร@@event'), 'account.update': tk('แก้ไขบัญชีธนาคาร@@event'), 'account.pairing_code': tk('สร้างรหัสจับคู่กลุ่ม@@event'),
  'account.auto_group': tk('สร้างกลุ่ม Telegram อัตโนมัติ@@event'), 'account.telegram_linked': tk('ผูกกลุ่ม Telegram@@event'), 'account.telegram_unlinked': tk('ยกเลิกการผูกกลุ่ม Telegram@@event'),
  'api_key.create': tk('สร้าง API key@@event'), 'api_key.revoke': tk('ยกเลิก API key@@event'),
  'webhook.update': tk('ตั้ง webhook URL@@event'), 'webhook.rotate_secret': tk('สร้าง webhook secret ใหม่@@event'),
  'payment.cancel': tk('ยกเลิกคำขอชำระเงิน@@event'), 'payment.manual_link': tk('ผูกเงินเข้ากับ order ด้วยมือ@@event'),
  'report.export': tk('ส่งออกรายงาน@@event'), 'report.export_global': tk('ส่งออกรายงานรวม@@event'), 'transactions.export': tk('ส่งออกรายการเงินเข้า@@event'),
  logout: tk('ออกจากระบบ@@event'), 'user.profile_update': tk('แก้ชื่อตัวเอง@@event'), 'user.email_change': tk('เปลี่ยนอีเมลตัวเอง@@event'), 'user.reset_2fa': tk('รีเซ็ต 2FA ผู้ใช้@@event'),
  'account.replace_qr': tk('เปลี่ยน QR บัญชีธนาคาร@@event'), 'api_key.update': tk('แก้ไข API key@@event'),
  'payment.link': tk('ผูกเงินเข้ากับ order@@event'), 'payment.unlink': tk('ยกเลิกการผูกเงินกับ order@@event'),
  'transaction.reviewed': tk('ตรวจรายการที่ต้องตรวจแล้ว@@event'), 'transaction.moved': tk('ย้ายรายการเงินไปร้าน/บัญชีอื่น@@event'),
  'telegram.bot_added': tk('บอทถูกเพิ่มเข้ากลุ่ม@@event'), 'telegram.bot_removed': tk('บอทถูกนำออกจากกลุ่ม@@event'), 'telegram.pairing_failed': tk('ผูกกลุ่มไม่สำเร็จ (รหัสผิด)@@event'),
  'system.start': tk('ระบบเริ่มทำงาน@@event'), 'system.stop': tk('ระบบหยุดทำงาน@@event'),
  'system.bot_reconnect': tk('เชื่อมต่อบอท Telegram ใหม่@@event'), 'system.notices_retry': tk('ส่งแจ้งเตือน Telegram ที่ค้างใหม่@@event'),
  'system.notices_dropped': tk('ทิ้งแจ้งเตือน Telegram ที่ค้าง@@event'), 'system.bot_test': tk('ทดสอบบอทในกลุ่ม Telegram@@event'), 'audit.verified': tk('ตรวจ log: ถูกต้อง@@event'), 'audit.broken': tk('ตรวจ log: พบความผิดปกติ@@event'),
  'logs.export': tk('ส่งออก log@@event'),
  'fee.set': tk('ตั้งค่าธรรมเนียมร้าน@@event'), 'fee.default_set': tk('แก้ค่าธรรมเนียมมาตรฐาน@@event'), 'fee.export': tk('ส่งออกรายงานค่าธรรมเนียม@@event'),
  'fee.backfill': tk('คำนวณค่าธรรมเนียมย้อนหลัง@@event'),
  'fee.telegram_linked': tk('เชื่อม Telegram สำหรับรายงานค่าธรรมเนียม@@event'), 'fee.telegram_unlinked': tk('ยกเลิกการเชื่อม Telegram รายงานค่าธรรมเนียม@@event'),
};
const ACTION_GROUPS = [
  ['', tk('ทุกประเภท')], ['login.', tk('การเข้าสู่ระบบ (รวมที่ไม่สำเร็จ)')], ['user.', tk('ผู้ใช้')], ['merchant.', tk('ร้านค้า')], ['account.', tk('บัญชีธนาคาร')],
  ['api_key.', 'API key'], ['webhook.', 'Webhook'], ['payment.', tk('คำขอชำระเงิน')], ['transaction.', tk('รายการเงินเข้า')],
  ['telegram.', 'Telegram'], ['report.', tk('รายงาน')], ['audit.', tk('การตรวจ log')], ['logs.', tk('ส่งออก log')], ['system.', tk('ระบบ')],
  ['fee.', tk('ค่าธรรมเนียม')],
];
const KIND_LABELS = { console: 'Console', api: 'API', pay: tk('หน้าจ่ายเงิน'), public: tk('อื่นๆ'), webhook_out: tk('Webhook ขาออก') };
const ACTOR_TYPES = { user: tk('คน'), api_key: 'API key', system: tk('ระบบ') };
const FIELD_LABELS = {
  name: tk('ชื่อ'), email: tk('อีเมล'), role: tk('บทบาท'), permissions: tk('สิทธิ์'), status: tk('สถานะ'), webhook_url: 'Webhook URL', khqr_name: tk('ชื่อใน QR'),
  label: tk('ชื่อบัญชี'), tg_alerts: tk('แจ้งเตือนในกลุ่ม'), tg_chat_id: tk('กลุ่ม Telegram'), ip_allowlist: tk('IP ที่อนุญาต'), trx_id: 'Trx ID',
  matched_by: tk('ผูกโดย'), merchant_id: tk('ร้าน'), account_id: tk('บัญชี'), totp_enabled: '2FA',
  fee_rate: tk('อัตราค่าธรรมเนียม (%)'),
};
const showValue = (v) => {
  if (v == null || v === '') return '—';
  if (typeof v === 'boolean') return v ? t('เปิด') : t('ปิด');
  if (Array.isArray(v)) return v.length ? v.join(', ') : t('(ว่าง)');
  if (typeof v === 'object') return JSON.stringify(v);
  return dataLabel(String(v)); // the stored "(เปลี่ยนแล้ว)" mark is the only value shown translated
};

/**
 * Logs: the change log (who changed what, old -> new, why) and the request log (every page view, API call,
 * payment page and outgoing webhook). Superadmin sees every shop and can check the hash chain.
 */
function logsPage(ctx, mid) {
  const canChanges = !mid || can('audit.view');
  let tab = canChanges && ctx.query.get('tab') !== 'requests' ? 'changes' : 'requests';
  const f = { merchant: '', actor: '', type: '', result: '', q: ctx.query.get('q') ?? '', background: false };
  const base = mid ? `/m/${mid}/logs` : '/logs';
  const names = new Map();
  const box = h('div');
  const more = h('button', { class: 'btn sm', type: 'button' }, t('โหลดเพิ่ม'));
  let before = null;

  const params = (extra = {}) => {
    const p = new URLSearchParams();
    const r = currentRange();
    if (r.from) p.set('from', r.from);
    if (r.to) p.set('to', r.to);
    if (f.merchant) p.set('merchant_id', f.merchant);
    if (f.actor) p.set('actor_type', f.actor);
    if (f.q.trim()) p.set('q', f.q.trim());
    if (tab === 'changes' && f.type) p.set('action', f.type);
    if (tab === 'requests') {
      if (f.type) p.set('kind', f.type);
      if (f.result) p.set('status', f.result);
      if (f.background) p.set('background', 'true');
    }
    for (const [k, v] of Object.entries(extra)) p.set(k, v);
    return p;
  };
  const csvLink = h('a', { class: 'btn sm', download: '' }, t('ส่งออก CSV'));
  const syncCsv = () => csvLink.setAttribute('href', `/admin/api${base}/${tab}.csv?${params()}`);

  const merchantName = (id) => (id == null ? '—' : names.get(id) ?? `#${id}`);
  const statusBadge = (st) => badge(st == null ? [t('ไม่มีคำตอบ'), 'b-err'] : st >= 500 ? [String(st), 'b-err'] : st >= 400 ? [String(st), 'b-wait'] : [String(st), 'b-ok']);
  const detailBtn = (fn) => h('button', { class: 'btn sm quiet', type: 'button', on: { click: fn } }, t('รายละเอียด'));

  const changeRow = (a) => h('tr', null,
    h('td', { class: 'nowrap', text: whenFull(a.at) }),
    h('td', null, h('div', { text: a.actor ? dataLabel(a.actor) : labelOf(ACTOR_TYPES, a.actor_type, '—') }), a.actor ? h('div', { class: 'muted small', text: labelOf(ACTOR_TYPES, a.actor_type) }) : null),
    h('td', null, h('div', { text: labelOf(ACTIONS, a.action) }), a.target ? h('div', { class: 'muted small mono', text: a.target }) : null),
    mid ? null : h('td', { text: merchantName(a.merchant_id) }),
    h('td', { class: 'mono small', text: a.ip ?? '' }),
    h('td', null, detailBtn(() => changeDetail(a))));
  const requestRow = (r) => h('tr', null,
    h('td', { class: 'nowrap', text: whenFull(r.at) }),
    h('td', null, h('div', { class: 'mono small' }, h('strong', { text: `${r.method} ` }), r.path), h('div', { class: 'muted small', text: [labelOf(KIND_LABELS, r.kind), r.summary].filter(Boolean).join(' · ') })),
    h('td', null, statusBadge(r.status), r.error_code ? h('div', { class: 'muted small mono', text: r.error_code }) : null),
    h('td', null, h('div', { text: r.actor ? dataLabel(r.actor) : labelOf(ACTOR_TYPES, r.actor_type, '—') }), r.actor ? h('div', { class: 'muted small', text: labelOf(ACTOR_TYPES, r.actor_type, '') }) : null),
    h('td', { class: 'r num nowrap', text: r.duration_ms == null ? '—' : `${int(r.duration_ms)} ms` }),
    mid ? null : h('td', { text: merchantName(r.merchant_id) }),
    h('td', null, detailBtn(() => requestDetail(r))));

  function changeDetail(a) {
    const diff = a.changes && typeof a.changes === 'object' ? Object.entries(a.changes) : [];
    modal({
      title: labelOf(ACTIONS, a.action),
      content: h('div', { class: 'stack' },
        h('dl', { class: 'kv' },
          h('dt', { text: t('เวลา') }), h('dd', { text: whenFull(a.at) }),
          h('dt', { text: t('ผู้ทำ') }), h('dd', { text: `${a.actor ? dataLabel(a.actor) : t('ระบบ')} (${labelOf(ACTOR_TYPES, a.actor_type)})` }),
          a.target ? [h('dt', { text: t('เป้าหมาย') }), h('dd', { class: 'mono', text: a.target })] : null,
          mid ? null : [h('dt', { text: t('ร้าน') }), h('dd', { text: merchantName(a.merchant_id) })],
          a.reason ? [h('dt', { text: t('เหตุผล') }), h('dd', { text: a.reason })] : null,
          a.ip ? [h('dt', { text: 'IP' }), h('dd', { class: 'mono', text: a.ip })] : null,
          a.user_agent ? [h('dt', { text: t('อุปกรณ์') }), h('dd', { class: 'small', text: a.user_agent })] : null),
        diff.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'table diff' },
          h('thead', null, h('tr', null, [t('ฟิลด์'), t('ค่าเดิม'), t('ค่าใหม่')].map((label) => h('th', { text: label })))),
          h('tbody', null, diff.map(([k, v]) => h('tr', null,
            h('td', { text: labelOf(FIELD_LABELS, k) }),
            ...(Array.isArray(v)
              ? [h('td', { class: 'old', text: showValue(v[0]) }), h('td', { class: 'new', text: showValue(v[1]) })]
              : [h('td', { colspan: 2, class: 'muted', text: t('เปลี่ยนแล้ว (ไม่แสดงค่าที่เป็นความลับ)') })])))))) : null,
        a.details ? h('details', null, h('summary', { text: t('ข้อมูลเพิ่มเติม') }), h('pre', { class: 'code', text: JSON.stringify(a.details, null, 2) })) : null,
        a.request_id ? h('div', null, h('button', {
          class: 'btn sm', type: 'button',
          on: { click: () => { document.querySelector('dialog.modal[open]')?.close(); showTab('requests', a.request_id); } },
        }, t('ดูคำขอที่ทำรายการนี้'))) : null),
    });
  }
  function requestDetail(r) {
    modal({
      title: `${r.method} ${r.path}`,
      content: h('dl', { class: 'kv' },
        h('dt', { text: t('เวลา') }), h('dd', { text: whenFull(r.at) }),
        h('dt', { text: t('ประเภท') }), h('dd', { text: labelOf(KIND_LABELS, r.kind) }),
        h('dt', { text: t('ผลลัพธ์') }), h('dd', null, statusBadge(r.status), r.error_code ? ` ${r.error_code}` : ''),
        h('dt', { text: t('ใช้เวลา') }), h('dd', { text: r.duration_ms == null ? '—' : `${int(r.duration_ms)} ms` }),
        h('dt', { text: t('ผู้ทำ') }), h('dd', { text: `${r.actor ? dataLabel(r.actor) : '—'} ${r.actor_type ? `(${labelOf(ACTOR_TYPES, r.actor_type)})` : ''}` }),
        r.summary ? [h('dt', { text: t('สรุป') }), h('dd', { text: r.summary })] : null,
        r.ip ? [h('dt', { text: 'IP' }), h('dd', { class: 'mono', text: r.ip })] : null,
        r.user_agent ? [h('dt', { text: t('อุปกรณ์') }), h('dd', { class: 'small', text: r.user_agent })] : null,
        r.request_id ? [h('dt', { text: 'Request ID' }), h('dd', { class: 'mono', text: r.request_id })] : null,
        r.background ? [h('dt', { text: t('หมายเหตุ') }), h('dd', { text: t('การรีเฟรชอัตโนมัติของหน้าจอ') })] : null),
    });
  }

  const tbody = h('tbody');
  const load = async () => {
    busy(more, true);
    try {
      if (!mid && !names.size) for (const m of await loadMerchants()) names.set(m.id, m.name);
      const { data } = await api(`${base}/${tab}?${params(before ? { before_id: before } : {})}`);
      if (!before) {
        const head = tab === 'changes'
          ? [t('เวลา'), t('ผู้ทำ'), t('การกระทำ'), mid ? null : t('ร้าน'), 'IP', '']
          : [t('เวลา'), t('คำขอ'), t('ผล'), t('ผู้ทำ'), t('ใช้เวลา'), mid ? null : t('ร้าน'), ''];
        tbody.replaceChildren();
        box.replaceChildren(data.length
          ? h('div', { class: 'table-wrap' }, h('table', { class: 'table log-table' },
            h('thead', null, h('tr', null, head.filter((label) => label !== null).map((label) => h('th', { class: label === t('ใช้เวลา') ? 'r' : null, text: label })))), tbody))
          : empty(t('ไม่พบรายการ'), t('ลองเปลี่ยนช่วงวันที่หรือตัวกรอง')));
      }
      tbody.append(...data.map(tab === 'changes' ? changeRow : requestRow));
      before = data.length ? data[data.length - 1].id : before;
      more.hidden = data.length < 100;
    } catch (err) {
      fail(err);
    } finally {
      busy(more, false);
    }
  };
  const reload = () => {
    before = null;
    syncCsv();
    load();
  };
  more.addEventListener('click', load);

  // filters (one row above the table)
  const typeSel = h('select', { class: 'inp', 'aria-label': t('ประเภท'), on: { change: (e) => { f.type = e.target.value; reload(); } } });
  const resultSel = h('select', { class: 'inp', 'aria-label': t('ผลลัพธ์'), on: { change: (e) => { f.result = e.target.value; reload(); } } },
    [['', t('ทุกผลลัพธ์')], ['ok', t('สำเร็จ')], ['rejected', t('ถูกปฏิเสธ (4xx)')], ['error', t('ผิดพลาด (5xx)')]].map(([v, label]) => h('option', { value: v, text: label })));
  const bgBox = h('label', { class: 'check' },
    h('input', { type: 'checkbox', on: { change: (e) => { f.background = e.target.checked; reload(); } } }),
    h('span', { text: t('แสดงการรีเฟรชอัตโนมัติ') }));
  const search = h('input', {
    class: 'inp', type: 'search', placeholder: t('ค้นหา IP, order, Trx, request id'), value: f.q, 'aria-label': t('ค้นหา'),
    on: { change: (e) => { f.q = e.target.value; reload(); } },
  });
  const actorSel = h('select', { class: 'inp', 'aria-label': t('ผู้ทำ'), on: { change: (e) => { f.actor = e.target.value; reload(); } } },
    [['', t('ผู้ทำทั้งหมด')], ['user', t('คน')], ['api_key', 'API key'], ['system', t('ระบบ')]].map(([v, label]) => h('option', { value: v, text: label })));
  const merchantSel = mid ? null : h('select', { class: 'inp', 'aria-label': t('ร้าน'), on: { change: (e) => { f.merchant = e.target.value; reload(); } } },
    h('option', { value: '', text: t('ทุกร้าน') }));
  if (merchantSel) loadMerchants().then((ms) => merchantSel.append(...ms.map((m) => h('option', { value: m.id, text: m.name })))).catch(() => {});
  const fillTypes = () => {
    const opts = tab === 'changes'
      ? ACTION_GROUPS.filter(([v]) => v !== 'fee.' || isSuper()).map(([v, label]) => [v, t(label)])
      : [['', t('ทุกประเภท')], ...Object.entries(KIND_LABELS).filter(([k]) => !mid || can('audit.view') || ['api', 'webhook_out'].includes(k)).map(([k, label]) => [k, t(label)])];
    typeSel.replaceChildren(...opts.map(([v, label]) => h('option', { value: v, text: label })));
    f.type = '';
    resultSel.hidden = tab !== 'requests';
    bgBox.hidden = tab !== 'requests';
  };

  const tabs = h('div', { class: 'tabs', role: 'tablist' });
  function showTab(next, q = null) {
    tab = next;
    if (q != null) {
      f.q = q;
      search.value = q;
      f.background = true;
      bgBox.querySelector('input').checked = true;
    }
    for (const b of tabs.children) b.setAttribute('aria-selected', String(b.dataset.tab === tab));
    fillTypes();
    reload();
  }
  for (const [key, label] of [['changes', t('การเปลี่ยนแปลง')], ['requests', t('คำขอ')]]) {
    if (key === 'changes' && !canChanges) continue;
    tabs.append(h('button', { class: 'tab', type: 'button', role: 'tab', 'data-tab': key, 'aria-selected': String(tab === key), on: { click: () => showTab(key) } }, label));
  }

  // integrity of the change log (the whole chain: not for staff limited to some shops)
  const chain = mid || isLimited() ? null : h('div', { class: 'chain' });
  if (chain) {
    const status = h('span', { class: 'muted', text: t('ตรวจว่ามีใครแก้หรือลบ log หรือไม่: ระบบตรวจเองทุกวัน หรือกดตรวจตอนนี้') });
    const btn = h('button', { class: 'btn sm', type: 'button' }, t('ตรวจตอนนี้'));
    btn.addEventListener('click', async () => {
      busy(btn, true);
      try {
        const { data } = await api('/logs/verify', { method: 'POST' });
        status.replaceChildren(data.ok
          ? badge([t('ถูกต้องทั้งหมด (ตรวจ {int} แถว)', { int: int(data.checked) }), 'b-ok'])
          : badge([t('พบความผิดปกติ {int} แถว (แถวแรก #{brokenAt} {reason})', { int: int(data.breakCount), brokenAt: data.brokenAt, reason: data.reason }), 'b-err']));
        if (tab === 'changes') reload();
      } catch (err) {
        fail(err);
      } finally {
        busy(btn, false);
      }
    });
    chain.append(h('strong', { text: t('ความถูกต้องของ log') }), status, btn);
  }

  renderShell(ctx, pageFrame({ title: t('บันทึก (log)'), en: 'Logs', crumb: mid ? crumbFor(ctx) : null, actions: csvLink },
    h('p', { class: 'note', text: mid
      ? t('ทุกการเปลี่ยนแปลงในร้านนี้ (ใคร ทำอะไร เมื่อไร ค่าเดิมและค่าใหม่) และทุกคำขอที่เข้ามา แก้ไขหรือลบไม่ได้')
      : t('ทุกการเปลี่ยนแปลงในระบบและทุกคำขอที่เข้ามา บันทึกการเปลี่ยนแปลงแก้ไขหรือลบไม่ได้ บันทึกคำขอเก็บตามจำนวนวันที่ตั้งไว้') }),
    chain,
    tabs,
    h('div', { class: 'filters' }, rangePicker(reload), merchantSel, actorSel, typeSel, resultSel, search, bgBox),
    section({ flush: true }, box, h('div', { class: 'more' }, more))));
  fillTypes();
  reload();
}

const READING = {
  ok: [tk('ปกติ'), 'b-ok'], starting: [tk('กำลังเชื่อมต่อ'), 'b-info'], stuck: [tk('ค้าง'), 'b-err'], stopped: [tk('หยุด'), 'b-err'], off: [tk('ปิด'), 'b-wait'],
};
const SENDING = { ok: [tk('ปกติ'), 'b-ok'], waiting: [tk('กำลังส่ง'), 'b-info'], stuck: [tk('ค้าง'), 'b-err'], off: [tk('ปิด'), 'b-wait'] };
const PHASES = {
  idle: tk('ยังไม่เริ่ม'), poll: tk('รอข้อความจาก Telegram'), handle: tk('กำลังอ่านข้อความ'), store: tk('กำลังบันทึกลงฐานข้อมูล'),
  wait: tk('รอลองใหม่หลังผิดพลาด'), stopped: tk('หยุด'),
};
const FATAL = {
  webhook: tk('บอทนี้มี webhook ตั้งอยู่ จึงดึงข้อความแบบ long polling ไม่ได้ ใช้บอทแยกสำหรับระบบนี้'),
  unauthorized: tk('Telegram ไม่รับ token ของบอท (TG_BOT_TOKEN)'),
};
/** Minutes since an ISO time (0 when unknown). */
const minutesSince = (iso) => (iso ? Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 60_000)) : 0);

/** One group's sending state: Telegram's wait, the bot cannot post, failures in a row, or fine. */
function groupState(g) {
  const n = g.notices;
  if (g.merchant_status === 'suspended') return badge([t('ร้านถูกระงับ: ไม่ส่ง'), 'b-wait']);
  if (g.alerts === false) return badge([t('ปิดแจ้งเตือนในกลุ่มนี้'), 'b-wait']);
  if (!n?.last_error || !n.wait_until) return n?.pending ? badge([t('กำลังส่ง'), 'b-info']) : badge([t('ปกติ'), 'b-ok']);
  const why = n.last_error_kind === 'rate_limited' ? t('Telegram ให้รอถึง {v}', { v: when(n.wait_until) })
    : n.last_error_kind === 'chat_blocked' ? t('บอทโพสต์ในกลุ่มนี้ไม่ได้')
      : t('ส่งไม่สำเร็จ {int} ครั้งติดกัน', { int: int(n.failures) });
  return h('span', { class: 'stack-xs' }, badge([why, 'b-err']), h('span', { class: 'muted small mono', text: n.last_error }));
}

/** A plain list table (left-aligned headings; report tables right-align theirs for numbers). */
function listTable({ head, rows, cols, emptyText }) {
  const thead = h('thead', null, head);
  for (const th of thead.querySelectorAll('th')) th.setAttribute('scope', 'col');
  return h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
    thead,
    h('tbody', null, rows.length ? rows : h('tr', null, h('td', { class: 'muted', colspan: cols, text: emptyText })))));
}

function systemPage(ctx) {
  const slot = h('div');
  renderShell(ctx, pageFrame({ title: t('สถานะระบบ'), en: 'System' }, slot));
  const reload = () => fill(slot, () => api('/system'), render, { refresh: true });
  const act = async (btn, run, done) => {
    busy(btn, true);
    try {
      done(await run());
      reload();
    } catch (err) {
      fail(err);
    } finally {
      busy(btn, false);
    }
  };
  const groupName = (g) => (g.platform ? t('แชตแพลตฟอร์ม')
    : g.unknown ? t('กลุ่มที่ไม่ได้ผูกกับบัญชีแล้ว') : `${g.merchant_name} · ${g.label}`);

  const testGroup = (g, btn) => act(btn, () => api('/system/telegram/test', { method: 'POST', body: { chat_id: g.chat_id } }), ({ data }) => {
    const m = data.member;
    modal({
      title: t('ทดสอบกลุ่ม {v}', { v: groupName(g) }),
      content: h('dl', { class: 'kv' },
        h('dt', { text: t('บอทในกลุ่มนี้') }),
        h('dd', null, m.error ? h('span', { class: 'mono', text: m.error })
          : [m.status, ' ', badge(m.can_send ? [t('ส่งข้อความได้'), 'b-ok'] : [t('ส่งข้อความไม่ได้'), 'b-err'])]),
        h('dt', { text: t('ข้อความทดสอบ') }),
        h('dd', null, data.send.ok ? badge([t('ส่งสำเร็จ'), 'b-ok'])
          : [badge([t('ส่งไม่สำเร็จ'), 'b-err']), ' ', h('span', { class: 'mono', text: data.send.error })])),
      actions: [],
    });
  });

  const render = (d) => {
    const tg = d.telegram ?? {};
    const rowsKv = (pairs) => h('dl', { class: 'kv' }, pairs.filter(Boolean).flatMap(([k, v]) => [h('dt', { text: k }), h('dd', null, v)]));
    if (!tg.enabled) {
      return h('div', { class: 'stack' }, section({ title: t('บอท Telegram ของระบบ'), en: 'Platform bot' },
        h('p', { class: 'callout warn', text: t('ยังไม่ได้ตั้ง TG_BOT_TOKEN บน server ระบบจึงยังไม่อ่านแจ้งเตือนธนาคาร') })));
    }
    const bot = tg.bot ?? {};
    const notices = tg.notices ?? {};
    const health = tg.health ?? {};
    const readingText = health.reading === 'ok' ? t('ตอบล่าสุด {v}', { v: when(bot.lastPollOkAt) })
      : health.reading === 'stopped' ? t(FATAL[bot.fatal] ?? PHASES.stopped)
        : health.reading === 'stuck' ? t('ไม่ได้อ่านข้อความใหม่ {int} นาที · ตอนนี้: {v}', { int: int(minutesSince(bot.lastPollOkAt ?? bot.startedAt)), v: t(PHASES[bot.phase] ?? bot.phase) })
          : t(PHASES[bot.phase] ?? '—');
    const sendingText = notices.paused_until ? t(FATAL.unauthorized)
      : notices.pending ? t('รอส่ง {int} ข้อความ เก่าสุดรอมา {v} นาที', { int: int(notices.pending), v: int(minutesSince(notices.oldest_pending_at)) })
        : t('ไม่มีข้อความค้าง');
    const superButtons = isSuper() ? h('div', { class: 'row-actions' },
      h('button', {
        class: 'btn sm primary', type: 'button',
        on: { click: (e) => act(e.currentTarget, () => api('/system/telegram/reconnect', { method: 'POST' }),
          ({ data }) => toast(t('เชื่อมต่อบอทใหม่แล้ว ส่งข้อความที่ค้าง {int} ข้อความ', { int: int(data.retried) }))) },
      }, t('เชื่อมต่อบอทใหม่')),
      notices.pending ? h('button', {
        class: 'btn sm danger', type: 'button',
        on: {
          click: async (e) => {
            const btn = e.currentTarget;
            if (!(await confirmDialog(t('ทิ้งข้อความที่รอส่งทั้งหมด {int} ข้อความ? ข้อความเหล่านี้จะไม่ถูกส่งเข้ากลุ่มอีก', { int: int(notices.pending) }),
              { title: t('ทิ้งข้อความที่ค้าง'), confirm: t('ทิ้งข้อความ'), danger: true }))) return;
            act(btn, () => api('/system/telegram/drop', { method: 'POST', body: {} }), ({ data }) => toast(t('ทิ้งแล้ว {int} ข้อความ', { int: int(data.rows) })));
          },
        },
      }, t('ทิ้งข้อความที่ค้าง')) : null) : null;

    const groupRows = (tg.groups ?? []).map((g) => {
      const n = g.notices ?? {};
      return h('tr', null,
        h('td', null, h('strong', { text: groupName(g) }), g.bank ? h('div', { class: 'muted small' }, bankMark(g.bank, 14)) : null),
        h('td', null, g.title ?? '—', h('div', { class: 'muted small mono', text: g.chat_id })),
        h('td', { class: 'r', text: n.pending ? int(n.pending) : '—' }),
        h('td', { text: when(n.last_sent_at) }),
        h('td', null, groupState(g)),
        isSuper() ? h('td', { class: 'r' }, h('div', { class: 'row-actions' },
          h('button', { class: 'btn sm', type: 'button', on: { click: (e) => testGroup(g, e.currentTarget) } }, t('ทดสอบ')),
          n.pending ? h('button', {
            class: 'btn sm', type: 'button',
            on: { click: (e) => act(e.currentTarget, () => api('/system/telegram/retry', { method: 'POST', body: { chat_id: g.chat_id } }),
              ({ data }) => toast(t('ส่งใหม่ {int} ข้อความ', { int: int(data.rows) }))) },
          }, t('ส่งที่ค้าง')) : null)) : null);
    });
    const names = new Map((tg.groups ?? []).map((g) => [g.chat_id, groupName(g)]));
    const errorRows = (tg.errors ?? []).map((e) => h('tr', null,
      h('td', { text: when(e.at) }),
      h('td', { text: e.side === 'reading' ? t('อ่านข้อความ') : t('ส่งแจ้งเตือน') }),
      h('td', { text: e.chat_id ? names.get(e.chat_id) ?? e.chat_id : '—' }),
      h('td', { class: 'mono', text: e.error })));

    return h('div', { class: 'stack' },
      section({ title: t('บอท Telegram ของระบบ'), en: 'Platform bot', aside: superButtons },
        rowsKv([
          [t('บอท'), d.bot ? h('a', { href: safeHref(`https://t.me/${d.bot.username}`), target: '_blank', rel: 'noopener', text: `@${d.bot.username}` }) : t('กำลังเชื่อมต่อ')],
          [t('อ่านข้อความธนาคาร'), h('span', null, badge(READING[health.reading] ? [t(READING[health.reading][0]), READING[health.reading][1]] : ['—', 'b-wait']), ' ', readingText)],
          [t('ส่งแจ้งเตือนเข้ากลุ่ม'), h('span', null, badge(SENDING[health.sending] ? [t(SENDING[health.sending][0]), SENDING[health.sending][1]] : ['—', 'b-wait']), ' ', sendingText)],
          [t('ข้อความธนาคารที่รับ'), int(bot.received)],
          [t('ในกลุ่มที่ยังไม่ผูก'), int(bot.unrouted)],
          [t('ข้อความปลอมที่ถูกทิ้ง'), int(bot.ignoredUntrusted)],
          [t('ส่งแจ้งเตือนแล้วใน 1 ชั่วโมง'), int(notices.sent_last_hour)],
          [t('ส่งไม่ได้ (24 ชม.)'), int(notices.failed)],
          [t('อัปเดตล่าสุด'), whenFull(bot.lastUpdateAt)],
          bot.lastError ? [t('ข้อผิดพลาดล่าสุด'), h('span', { class: 'mono', text: bot.lastError })] : null,
        ]),
        isSuper() ? h('p', { class: 'muted small', text: t('เชื่อมต่อบอทใหม่: เริ่มดึงข้อความจาก Telegram ใหม่ทันที และส่งข้อความที่รอหรือส่งไม่สำเร็จตอนนี้ (ถ้า Telegram สั่งให้รอ ระบบจะรอตามนั้น)') }) : null),
      section({ title: t('กลุ่ม Telegram'), en: 'Groups', flush: true },
        listTable({
          head: h('tr', null, h('th', { text: t('ร้าน · บัญชี') }), h('th', { text: t('กลุ่ม') }), h('th', { class: 'r', text: t('รอส่ง') }),
            h('th', { text: t('ส่งล่าสุด') }), h('th', { text: t('สถานะ') }), isSuper() ? h('th', { class: 'r', text: '' }) : null),
          rows: groupRows, cols: isSuper() ? 6 : 5, emptyText: t('ยังไม่มีกลุ่มที่ผูกกับบัญชี'),
        })),
      section({ title: t('ข้อผิดพลาดล่าสุดจาก Telegram'), en: 'Recent errors', flush: true },
        listTable({
          head: h('tr', null, h('th', { text: t('เวลา') }), h('th', { text: t('ส่วน') }), h('th', { text: t('กลุ่ม') }), h('th', { text: t('ข้อผิดพลาด') })),
          rows: errorRows, cols: 4, emptyText: t('ไม่มีข้อผิดพลาดตั้งแต่ระบบเริ่มทำงาน'),
        })),
      section({ title: t('สร้างกลุ่ม Telegram อัตโนมัติ'), en: 'Auto groups' },
        d.auto_groups === 'ready'
          ? h('p', { class: 'callout ok', text: t('พร้อมใช้: ร้านค้ากดสร้างกลุ่มได้เองในหน้าบัญชีธนาคาร') })
          : h('div', { class: 'callout' }, h('span', { text: t('ปิดอยู่ ร้านค้าใช้รหัสจับคู่ (/pair) กับกลุ่มที่สร้างเองแทน') }),
            h('span', { class: 'muted small', text: t('เปิดได้โดยตั้ง TG_API_ID / TG_API_HASH ของบัญชี Telegram สำหรับระบบ แล้วรัน npm run tg:login บน server หนึ่งครั้ง') }))),
      section({ title: 'Server' }, rowsKv([[t('ทำงานต่อเนื่อง'), t('{v} ชม. {v2} นาที', { v: Math.floor(d.uptime_sec / 3600), v2: Math.floor((d.uptime_sec % 3600) / 60) })]])));
  };
  fill(slot, () => api('/system'), render);
  ctx.every(10_000, () => fill(slot, () => api('/system'), render, { refresh: true }));
}

function accountPage(ctx) {
  const u = S.me.user;
  const mfaSlot = h('div');
  const renderMfa = () => {
    const me = S.me.user;
    if (me.totp_enabled) {
      if (isPlatformSide()) {
        mfaSlot.replaceChildren(h('p', { class: 'callout ok', text: t('เปิดอยู่ (superadmin และทีมงานแพลตฟอร์มต้องเปิดตลอดเวลา)') }));
        return;
      }
      const form = h('form', { class: 'form', novalidate: true },
        h('p', { class: 'callout ok', text: t('เปิดอยู่: ทุกครั้งที่เข้าสู่ระบบต้องใส่รหัสจากแอป') }),
        h('div', { class: 'row' },
          h('div', { class: 'grow' }, field(t('รหัสผ่าน'), input({ name: 'password', type: 'password', autocomplete: 'current-password', required: true }))),
          h('div', { class: 'grow' }, field(t('รหัส 2FA'), input({ name: 'code', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 6, required: true })))),
        formMsg(),
        h('div', null, h('button', { class: 'btn danger', type: 'submit' }, t('ปิด 2FA'))));
      onSubmit(form, async (fd) => {
        await api('/me/totp/disable', { method: 'POST', body: { password: fd.get('password'), code: fd.get('code') } });
        await reloadMe();
        toast(t('ปิด 2FA แล้ว'));
        renderMfa();
      });
      mfaSlot.replaceChildren(form);
    } else {
      mfaSlot.replaceChildren(
        h('p', { class: 'note', text: t('แนะนำให้เปิด: ถ้ารหัสผ่านรั่ว คนอื่นก็ยังเข้าบัญชีไม่ได้ถ้าไม่มีมือถือของคุณ') }),
        h('div', null, h('button', {
          class: 'btn primary', type: 'button',
          on: { click: () => mfaSlot.replaceChildren(totpSetup(async () => { await reloadMe(); renderMfa(); })) },
        }, t('เปิด 2FA'))));
    }
  };
  const nameForm = h('form', { class: 'form', novalidate: true },
    field(t('ชื่อที่แสดง'), input({ name: 'name', value: u.name, required: true, maxlength: 150 })),
    formMsg(),
    h('div', null, h('button', { class: 'btn', type: 'submit' }, t('บันทึกชื่อ'))));
  onSubmit(nameForm, async (fd) => {
    await api('/me', { method: 'PATCH', body: { name: String(fd.get('name')).trim() } });
    await reloadMe();
    toast(t('บันทึกชื่อแล้ว'));
    route();
  });
  const emailForm = h('form', { class: 'form', novalidate: true },
    field(t('อีเมลใหม่'), input({ name: 'email', type: 'email', required: true, autocomplete: 'email' })),
    field(t('รหัสผ่านปัจจุบัน'), input({ name: 'password', type: 'password', required: true, autocomplete: 'current-password' })),
    u.totp_enabled ? field(t('รหัส 2FA'), input({ name: 'code', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 6, required: true })) : null,
    formMsg(),
    h('div', null, h('button', { class: 'btn', type: 'submit' }, t('เปลี่ยนอีเมล'))));
  onSubmit(emailForm, async (fd) => {
    const body = { email: String(fd.get('email')).trim(), password: fd.get('password') };
    if (fd.get('code')) body.code = String(fd.get('code')).trim();
    await api('/me/email', { method: 'POST', body });
    await reloadMe();
    toast(t('เปลี่ยนอีเมลแล้ว ครั้งต่อไปให้เข้าระบบด้วยอีเมลใหม่ อุปกรณ์อื่นถูกออกจากระบบ'));
    route();
  });
  renderShell(ctx, pageFrame({ title: t('บัญชีของฉัน'), en: 'My account' },
    h('div', { class: 'split' },
      section({ title: t('ข้อมูล') }, h('div', { class: 'stack' }, h('dl', { class: 'kv' },
        h('dt', { text: t('อีเมล') }), h('dd', { text: u.email }),
        h('dt', { text: t('บทบาท') }), h('dd', { text: roleLabel(u.role) }),
        S.me.merchant ? [h('dt', { text: t('ร้านค้า') }), h('dd', null, S.me.merchant.name, ' ', h('span', { class: 'mono muted', text: S.me.merchant.code }))] : null),
      nameForm)),
      section({ title: t('เปลี่ยนอีเมลที่ใช้เข้าระบบ') }, emailForm)),
    h('div', { class: 'split' },
      section({ title: t('เปลี่ยนรหัสผ่าน') }, passwordForm({ onDone: () => toast(t('เปลี่ยนรหัสผ่านแล้ว อุปกรณ์อื่นถูกออกจากระบบ')) })),
      section({ title: t('ยืนยันตัวตน 2 ขั้นตอน'), en: '2FA' }, mfaSlot))));
  renderMfa();
}

async function reloadMe() {
  const me = await api('/me');
  S.me = me;
  S.csrf = me.csrf;
  S.features = me.features ?? {};
}

// ---------- merchant pages ----------

/** Rename a shop: from its own pages (PATCH /m/:id) or from the merchants menu (PATCH /merchants/:id). */
function renameMerchant(merchant, { url = `/m/${merchant.id}`, onDone = route } = {}) {
  const form = h('form', { class: 'form', novalidate: true },
    field(t('ชื่อร้าน'), input({ name: 'name', value: merchant.name, required: true, maxlength: 150 }), t('รหัสร้าน {code} ไม่เปลี่ยน', { code: merchant.code })),
    formMsg(),
    h('div', { class: 'modal-foot' }, h('button', { class: 'btn primary', type: 'submit' }, t('บันทึก'))));
  const m = modal({ title: t('แก้ชื่อร้าน'), content: form });
  onSubmit(form, async (fd) => {
    await api(url, { method: 'PATCH', body: { name: String(fd.get('name')).trim() } });
    S.merchantCache.delete(merchant.id);
    S.merchants = null;
    if (!isPlatformSide()) await reloadMe();
    m.close();
    toast(t('บันทึกชื่อร้านแล้ว'));
    onDone();
  });
}

const crumbFor = (ctx) => (isPlatformSide()
  ? h('span', null, can('platform.merchants.view') ? h('a', { href: '#/merchants' }, t('ร้านค้า')) : t('ร้านค้า'), ' / ', ctx.merchant.name)
  : null);

function merchantOverview(ctx) {
  const attn = h('div');
  const setup = h('div');
  const latest = h('div');
  const soundBtn = h('button', { class: 'btn sm quiet', type: 'button', 'aria-pressed': String(S.sound) }, S.sound ? t('เสียงแจ้งเตือน: เปิด') : t('เสียงแจ้งเตือน: ปิด'));
  soundBtn.addEventListener('click', () => {
    S.sound = !S.sound;
    localStorage.setItem('console.sound', S.sound ? 'on' : 'off');
    soundBtn.setAttribute('aria-pressed', String(S.sound));
    soundBtn.textContent = S.sound ? t('เสียงแจ้งเตือน: เปิด') : t('เสียงแจ้งเตือน: ปิด');
    if (S.sound) chime();
  });
  const live = h('span', { class: 'live on' }, h('i'), h('span', { text: t('อัปเดตอัตโนมัติ') }));
  const renameBtn = can('merchant.manage') ? h('button', { class: 'btn sm', type: 'button', on: { click: () => renameMerchant(ctx.merchant) } }, t('แก้ชื่อร้าน')) : null;
  const accountMark = h('span'); // the shop's only bank account, once the dashboard is in
  const dash = dashboardView({ url: `${ctx.base}/dashboard`, recentOnly: !can('reports.view'), shop: { ctx, markSlot: accountMark } });
  const today = section({ title: t('สถานะวันนี้'), en: 'Today' }, attn);
  renderShell(ctx, pageFrame({
    title: ctx.merchant.name, sub: t('ภาพรวม · {code}', { code: ctx.merchant.code }), subAfter: accountMark, tab: t('ภาพรวม'),
    crumb: crumbFor(ctx), actions: [live, can('transactions.view') ? soundBtn : null, renameBtn],
  },
    setup,
    dash.tools,
    dash.body,
    can('transactions.view')
      ? h('div', { class: 'split' }, section({ title: t('เงินเข้าล่าสุด'), en: 'Latest', flush: true, aside: h('a', { href: `#${ctx.base}/transactions` }, t('ดูทั้งหมด')) }, latest), today)
      : today));

  setupChecklist(ctx, setup);
  let lastTopId = null;
  const refresh = (again = false) => {
    fill(attn, () => api(`${ctx.base}/summary`), ({ data }) => {
      if (!data.requests.pending && !data.requests.paid_today && !data.flagged_today && !data.unlinked_today) {
        return h('p', { class: 'callout', text: t('วันนี้ยังไม่มีความเคลื่อนไหว') });
      }
      return attention([
        { n: data.requests.pending, tone: 'warn', text: t('คำขอชำระเงินที่รอลูกค้าจ่าย'), href: can('payments.view') ? `${ctx.base}/payments` : null },
        { n: data.requests.paid_today, text: t('order ที่ชำระแล้ววันนี้') },
        { n: data.flagged_today, tone: 'err', text: t('รายการที่ต้องตรวจ (ชื่อร้านไม่ตรงกับบัญชี)'), hint: t('ไม่ถูกจับคู่อัตโนมัติ ตรวจแล้วกด "ตรวจแล้ว" หรือ "ผูกกับ order" ในหน้าเงินเข้า') },
        { n: data.unlinked_today, text: t('เงินเข้าวันนี้ที่ไม่ได้มาจากคำขอชำระเงิน'), hint: t('เช่น ลูกค้าสแกน QR ร้านโดยตรง') },
      ]);
    }, { refresh: again });
    if (can('transactions.view')) {
      fill(latest, () => api(`${ctx.base}/transactions?page_size=10&count=0`), ({ data }) => {
        if (!data.length) return empty(t('ยังไม่มีเงินเข้า'), t('เมื่อลูกค้าจ่ายผ่าน KHQR รายการจะขึ้นที่นี่ภายในไม่กี่วินาที'));
        const fresh = lastTopId == null ? new Set() : new Set(data.filter((row) => row.id > lastTopId).map((row) => row.id));
        if (fresh.size) chime();
        lastTopId = Math.max(lastTopId ?? 0, ...data.map((row) => row.id));
        return h('ul', { class: 'rows' }, data.map((row) => txRow(row, { fresh: fresh.has(row.id) })));
      }, { refresh: again });
    }
  };
  refresh();
  ctx.every(10_000, () => {
    refresh(true);
    dash.refresh();
  });
}

/** First-run guide: shown until the merchant can take payments through its website. */
async function setupChecklist(ctx, slot) {
  if (!can('accounts.view')) return;
  try {
    const [accounts, keys, hook] = await Promise.all([
      api(`${ctx.base}/accounts`).then((r) => r.data),
      can('api_keys.manage') ? api(`${ctx.base}/api-keys`).then((r) => r.data) : null,
      can('webhooks.manage') ? api(`${ctx.base}/webhook`).then((r) => r.data) : null,
    ]);
    const steps = [
      { done: accounts.length > 0, title: t('เพิ่มบัญชีธนาคาร'), body: t('อัปโหลดรูป QR รับเงิน (KHQR) จากแอป ABA หรือ Woori'), href: `${ctx.base}/accounts` },
      { done: accounts.some((a) => a.telegram.linked), title: t('ผูกกลุ่ม Telegram กับบัญชี'), body: t('ให้ระบบสร้างกลุ่มให้ หรือใช้รหัสจับคู่กับกลุ่มที่มีอยู่'), href: `${ctx.base}/accounts` },
      { done: accounts.some((a) => a.status === 'active'), title: t('ตั้งแอปธนาคารให้ส่งแจ้งเตือนเข้ากลุ่ม'), body: t('เมื่อบอทของธนาคารอยู่ในกลุ่ม บัญชีจะพร้อมรับเงินทันที'), href: `${ctx.base}/accounts` },
      keys ? { done: keys.some((k) => k.status === 'active'), title: t('สร้าง API key ให้เว็บไซต์'), body: t('เว็บไซต์ใช้สร้าง QR ตามยอดของแต่ละ order และเช็กสถานะ'), href: `${ctx.base}/developers` } : null,
      hook ? { done: Boolean(hook.url && hook.secret_set), title: t('ตั้ง webhook (แนะนำ)'), body: t('ให้ระบบแจ้งเว็บไซต์ทันทีเมื่อ order ถูกชำระ'), href: `${ctx.base}/developers` } : null,
    ].filter(Boolean);
    if (!ctx.alive() || steps.every((x) => x.done)) return;
    const firstOpen = steps.findIndex((x) => !x.done);
    slot.replaceChildren(section({ title: t('เริ่มรับเงิน'), en: 'Setup', aside: t('{v}/{length} ขั้นตอน', { v: steps.filter((x) => x.done).length, length: steps.length }) },
      h('ol', { class: 'steps' }, steps.map((x, i) => h('li', { class: x.done ? 'done' : i === firstOpen ? 'now' : '' },
        h('div', null, h('span', { class: 'step-title', text: x.title }), x.done ? null : h('span', { class: 'step-body', text: x.body }),
          !x.done && i === firstOpen ? h('div', null, h('a', { class: 'btn sm primary', href: `#${x.href}` }, t('ทำขั้นตอนนี้'))) : null))))));
  } catch (err) {
    fail(err);
  }
}

// ---------- long lists: search, filters and pages ----------

/**
 * A list page's filters, search and page live in the address (#/path?status=…&q=…&page=2), so a redraw after an
 * action, a reload or a copied link shows the same rows. Saved with replaceState: typing never redraws the page.
 * allowed: the values a filter may take (anything else in the address falls back to the default).
 */
function listQuery(ctx, defaults = {}, allowed = {}) {
  const state = { ...defaults, q: '', page: 1 };
  for (const key of Object.keys(state)) {
    const v = ctx.query.get(key);
    if (v == null) continue;
    if (key === 'page') state.page = Math.min(100_000, Math.max(1, Number.parseInt(v, 10) || 1)); // the server's limit
    else if (!allowed[key] || allowed[key].includes(v)) state[key] = v.trim().slice(0, 100);
  }
  const save = () => {
    if (!ctx.alive()) return;
    const qs = new URLSearchParams();
    for (const [key, v] of Object.entries(state)) {
      if (v !== '' && v !== (key === 'page' ? 1 : defaults[key])) qs.set(key, String(v));
    }
    const tail = qs.toString();
    history.replaceState(history.state, '', `#${ctx.path}${tail ? `?${tail}` : ''}`);
  };
  return { state, save };
}

function setPageSize(n) {
  S.pageSize = n;
  localStorage.setItem('console.pageSize', String(n));
}

/** Brings the top of a list back into view after a page change (below the sticky top bar). */
function scrollToList(el) {
  const top = el.getBoundingClientRect().top;
  if (top < 72) window.scrollTo({ top: Math.max(0, top + window.scrollY - 84) });
}

/** "26–50 of 63", page numbers (first, last and around the current one), and the page size. */
function pager({ page, pageSize, total, onPage, onSize }) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const from = total ? (page - 1) * pageSize + 1 : 0;
  const to = Math.min(total, page * pageSize);
  const shown = [...new Set([1, page - 1, page, page + 1, pages])].filter((p) => p >= 1 && p <= pages).sort((a, b) => a - b);
  const nums = [];
  shown.forEach((p, i) => {
    if (i && p - shown[i - 1] > 1) nums.push(h('span', { class: 'pg-gap', 'aria-hidden': 'true', text: '…' }));
    nums.push(h('button', {
      class: 'pg', type: 'button', 'aria-current': p === page ? 'page' : null, 'aria-label': t('หน้า {n}', { n: p }), on: { click: () => onPage(p) },
    }, String(p)));
  });
  const step = (p, label, aria) => h('button', { class: 'pg', type: 'button', disabled: p < 1 || p > pages, 'aria-label': aria, on: { click: () => onPage(p) } }, label);
  const size = h('select', { class: 'inp', 'aria-label': t('จำนวนต่อหน้า'), on: { change: (e) => onSize(Number(e.target.value)) } },
    PAGE_SIZES.map((n) => h('option', { value: n, text: String(n), selected: n === pageSize })));
  return h('nav', { class: 'pager', 'aria-label': t('เปลี่ยนหน้า') },
    h('span', { class: 'pager-info', text: t('{from}–{to} จาก {total}', { from: int(from), to: int(to), total: int(total) }) }),
    pages > 1 ? h('div', { class: 'pager-pages' }, step(page - 1, '‹', t('หน้าก่อน')), nums, step(page + 1, '›', t('หน้าถัดไป'))) : null,
    onSize && total > PAGE_SIZES[0] ? h('label', { class: 'pager-size' }, h('span', { text: t('ต่อหน้า') }), size) : null);
}

/** The page-size select on its own (for a list that keeps it in its top toolbar). */
function pageSizeSelect(onSize) {
  return h('label', { class: 'pager-size' }, h('span', { text: t('ต่อหน้า') }),
    h('select', { class: 'inp', 'aria-label': t('จำนวนต่อหน้า'), on: { change: (e) => onSize(Number(e.target.value)) } },
      PAGE_SIZES.map((n) => h('option', { value: n, text: String(n), selected: n === S.pageSize }))));
}

/** Search box: searches 300 ms after typing stops; Enter searches at once, Esc clears. */
function searchBox({ value = '', placeholder, onSearch }) {
  const inp = h('input', { class: 'inp', type: 'search', value, placeholder, maxlength: 100, autocomplete: 'off', spellcheck: 'false', 'aria-label': placeholder });
  let timer = null;
  let last = value.trim();
  const run = () => {
    clearTimeout(timer);
    const v = inp.value.trim();
    if (v === last) return;
    last = v;
    onSearch(v);
  };
  inp.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(run, 300);
  });
  inp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      run();
    } else if (e.key === 'Escape' && inp.value) {
      e.preventDefault();
      inp.value = '';
      run();
    }
  });
  return h('div', { class: 'search' }, icon('search'), inp);
}

/** Status chips; the pressed one follows the pick. */
function filterChips(options, value, onPick) {
  const group = h('div', { class: 'chips', role: 'group', 'aria-label': t('สถานะ') });
  for (const [key, label] of options) {
    group.append(h('button', {
      class: 'chip', type: 'button', 'aria-pressed': String(value === key), 'data-k': key,
      on: {
        click: () => {
          for (const c of group.children) c.setAttribute('aria-pressed', String(c.dataset.k === key));
          onPick(key);
        },
      },
    }, label));
  }
  return group;
}

const noMatch = (q) => empty(t('ไม่พบรายการที่ตรงกับ "{q}"', { q }), t('ลองคำค้นอื่น หรือเปลี่ยนตัวกรอง'));

/**
 * A list paged and searched on the server ({ data, total, page, page_size }), drawn into slot with its pager.
 * A page past the end (the list shrank since, or an old link) falls back to the last page.
 */
function serverList(ctx, { slot, url, query, params = () => new URLSearchParams(), renderItem, renderRows = null, emptyView, wrapClass = 'rows', sizeInPager = true, onData = null }) {
  const { state, save } = query;
  let seq = 0;
  const load = async () => {
    const mine = ++seq;
    if (slot.firstChild && !slot.querySelector('.skel')) slot.classList.add('loading');
    else slot.replaceChildren(skeleton());
    try {
      const qs = params();
      qs.set('page', String(state.page));
      qs.set('page_size', String(S.pageSize));
      if (state.q) qs.set('q', state.q);
      const r = await api(`${url}?${qs}`);
      if (mine !== seq || !ctx.alive()) return;
      if (onData?.(r) === false) return; // it asked for other data (before the page is clamped to this answer)
      const pages = Math.max(1, Math.ceil(r.total / S.pageSize));
      if (state.page > pages) {
        state.page = pages;
        save();
        if (r.total > 0) return load();
      }
      slot.replaceChildren(!r.data.length ? (state.q ? noMatch(state.q) : emptyView())
        : h('div', null, renderRows ? renderRows(r.data) : h('ul', { class: wrapClass }, r.data.map(renderItem)), pager({
          page: state.page, pageSize: S.pageSize, total: r.total,
          onPage: (p) => {
            state.page = p;
            save();
            load().then(() => scrollToList(slot));
          },
          onSize: sizeInPager ? (n) => setSize(n) : null,
        })));
    } catch (err) {
      if (mine === seq && !err.handled) slot.replaceChildren(errorBox(err, () => load()));
    } finally {
      if (mine === seq) slot.classList.remove('loading');
    }
  };
  const setSize = (n) => {
    setPageSize(n);
    state.page = 1;
    save();
    return load();
  };
  return {
    /** Draws the page in the address (first draw). */
    load,
    /** Another page size: back to page 1. */
    setSize,
    /** Filters changed: back to page 1. */
    reload: () => {
      state.page = 1;
      save();
      return load();
    },
    search: (q) => {
      if (!ctx.alive()) return null;
      state.q = q;
      state.page = 1;
      save();
      return load();
    },
  };
}

/** Pages for a list already in the browser (shops, users): the rows to draw and the pager under them. */
function localPage(rows, { state, save, redraw }) {
  const pages = Math.max(1, Math.ceil(rows.length / S.pageSize));
  if (state.page > pages) {
    state.page = pages;
    save();
  }
  const start = (state.page - 1) * S.pageSize;
  return {
    rows: rows.slice(start, start + S.pageSize),
    pager: rows.length ? pager({
      page: state.page, pageSize: S.pageSize, total: rows.length,
      onPage: (p) => {
        state.page = p;
        save();
        redraw();
      },
      onSize: (n) => {
        setPageSize(n);
        state.page = 1;
        save();
        redraw();
      },
    }) : null,
  };
}
/** Case-insensitive "contains" over a few fields; an empty search matches everything. */
const matches = (q, ...fields) => !q || fields.some((f) => String(f ?? '').toLocaleLowerCase().includes(q.toLocaleLowerCase()));

/** "2 นาที 54 วินาที": how long from one time to another, in the chosen language. */
function duration(fromIso, toIso) {
  const sec = Math.round((Date.parse(toIso) - Date.parse(fromIso)) / 1000);
  if (!Number.isFinite(sec) || sec < 0) return null;
  if (sec < 60) return t('{s} วินาที', { s: sec });
  if (sec < 3600) return t('{m} นาที {s} วินาที', { m: Math.floor(sec / 60), s: sec % 60 });
  if (sec < 86_400) return t('{h} ชม. {m} นาที', { h: Math.floor(sec / 3600), m: Math.floor((sec % 3600) / 60) });
  return t('{d} วัน {h} ชม.', { d: Math.floor(sec / 86_400), h: Math.floor((sec % 86_400) / 3600) });
}
const stamp = (iso) => (iso ? F.stamp.format(new Date(iso)) : '—');
/** A small button that copies the full value (the cell may show it shortened). */
const copyBtn = (value, label) => h('button', {
  class: 'copy', type: 'button', title: t('คัดลอก'), 'aria-label': t('คัดลอก {v}', { v: label }),
  on: { click: (e) => { e.stopPropagation(); copy(value); } },
}, icon('copy'));
/** A <dl> of label / value pairs (empty pairs left out). */
const kvList = (pairs) => h('dl', { class: 'kv' }, pairs.filter(Boolean).flatMap(([k, v]) => [h('dt', { text: k }), h('dd', null, v)]));
/** A value in mono type with its copy button. */
const copyValue = (value, label) => h('span', { class: 'line' }, h('span', { class: 'mono', text: value }), copyBtn(value, label));
/** One "label value" line of a table cell (amounts, times). */
const cellPair = (cls, k, v) => h('div', { class: cls }, h('span', { class: 'k', text: k }), v);
/** A payment's platform fee as shown on the received page: only when the server sent it (the shop's own users and the
 * superadmin; never platform staff); "—" for a payment from before fees existed. null = do not show a fee at all. */
const feeOf = (tx) => (Object.hasOwn(tx, 'fee') ? (tx.fee == null ? '—' : money(tx.fee, tx.currency)) : null);
/** A table row's details button; its accessible name says which row it opens. */
const eyeBtn = (name, onClick) => h('button', {
  class: 'btn sm icon-btn', type: 'button', 'aria-label': name, title: t('ดูรายละเอียด'), on: { click: onClick },
}, icon('eye'));
/** A dialog action that closes its dialog first (the dialog is made after its buttons, hence getModal). */
const closing = (getModal, fn) => () => {
  getModal().close();
  fn();
};
/** Money received that is neither the QR amount nor the price (paying the price is accepted), or came in another
 *  currency (a forced link). */
const paidDiffers = ({ paid, paidCurrency, qr, price, currency }) => paid != null && qr != null
  && (paidCurrency !== currency || (Number(paid) !== Number(qr) && Number(paid) !== Number(price)));
/** [text, class, title] of a received payment's state; short: "needs review" without its reason (kept as the title). */
function txState(tx, { short = false } = {}) {
  if (tx.intent_id) return [t('จับคู่สำเร็จ'), 'b-ok'];
  if (tx.review_flag && !tx.reviewed_at) {
    const full = t('ต้องตรวจ: {v}', { v: labelOf(FLAGS, tx.review_flag) });
    return short ? [t('ต้องตรวจ'), 'b-err', full] : [full, 'b-err'];
  }
  if (tx.reviewed_at) return [t('ตรวจแล้ว@@status'), '', tx.review_note ?? ''];
  return [t('ยังไม่ผูก order'), ''];
}
/** The money received is neither the QR amount nor the order's price (paying the price is accepted), or came in
 *  another currency (a forced link). */
const amountDiffers = (tx) => paidDiffers({
  paid: tx.amount, paidCurrency: tx.currency, qr: tx.order_pay_amount, price: tx.order_amount, currency: tx.order_currency ?? tx.currency,
});

/** The shop-name warning of a payment, muted once it is reviewed or linked to an order. */
const warnChip = (tx) => (tx.review_flag
  ? h('span', { class: `warn-chip${tx.reviewed_at || tx.intent_id ? ' muted' : ''}`, text: `⚠ ${labelOf(FLAGS, tx.review_flag)}` }) : null);

/** Received payments as a table (cards on phones): order, status, Trx, payer, account, amounts, times. */
function txTable(ctx, rows) {
  const head = {
    order: t('เลข order'), status: t('สถานะ'), trx: 'Trx ID', payer: t('ผู้จ่าย'), acct: t('เข้าบัญชี'), amt: t('ยอดเงิน'), time: t('เวลา'),
  };
  const row = (tx) => {
    const [stateText, stateCls, stateTitle] = txState(tx, { short: true });
    const took = tx.intent_id && tx.order_created_at ? duration(tx.order_created_at, tx.received_at) : null;
    return h('tr', null,
      h('td', { class: 'c-view' }, eyeBtn(t('ดูรายละเอียด Trx {trx}', { trx: tx.trx_id }), () => txDetails(ctx, tx))),
      h('td', { class: 'c-order', 'data-label': head.order },
        tx.intent_id
          ? h('div', { class: 'line' },
            can('payments.view') ? h('a', { href: `#${ctx.base}/payments?q=${encodeURIComponent(tx.order_id ?? tx.claimed_ref)}`, title: tx.claimed_ref, text: shortRef(tx.claimed_ref) })
              : h('span', { class: 'mono', title: tx.claimed_ref, text: shortRef(tx.claimed_ref) }),
            copyBtn(tx.claimed_ref, `order ${tx.claimed_ref}`))
          : h('span', { class: 'muted', text: t('ยังไม่ผูก order') }),
        tx.customer_ref ? h('span', { class: 'cust', title: tx.customer_ref, text: t('ลูกค้า {v}', { v: tx.customer_ref }) }) : null),
      h('td', { class: 'c-status', 'data-label': head.status },
        badge([stateText, stateCls], stateTitle || null),
        took ? h('span', { class: 'sub', title: t('ตั้งแต่สร้าง QR จนเงินเข้า'), text: took }) : null),
      h('td', { class: 'c-trx', 'data-label': head.trx },
        h('div', { class: 'line' }, h('span', { class: 'mono', text: tx.trx_id }), copyBtn(tx.trx_id, `Trx ${tx.trx_id}`)),
        tx.method ? h('span', { class: 'sub', text: tx.method }) : null),
      h('td', { class: 'c-payer', 'data-label': head.payer },
        h('div', { class: 'strong', title: tx.payer_name || null, text: tx.payer_name || t('ไม่ทราบชื่อผู้จ่าย') }),
        tx.payer_account ? h('span', { class: 'sub mono', text: tx.payer_account }) : null),
      h('td', { class: 'c-acct', 'data-label': head.acct },
        h('div', { title: tx.account_label ?? null, text: tx.account_label ?? '—' }),
        h('span', { class: 'sub' }, bankMark(tx.bank, 14), tx.notice_name ? ` · ${tx.notice_name}` : '', warnChip(tx))),
      h('td', { class: 'c-amt', 'data-label': head.amt },
        cellPair('amt-line', t('ขอ'), h('b', { text: tx.order_pay_amount != null ? money(tx.order_pay_amount, tx.order_currency ?? tx.currency) : '—' })),
        cellPair('amt-line', t('โอน'), h('b', { class: amountDiffers(tx) ? 'amt-diff' : null, title: amountDiffers(tx) ? t('ยอดที่โอนไม่ตรงกับยอดใน QR') : null, text: money(tx.amount, tx.currency) })),
        feeOf(tx) == null ? null : cellPair('amt-line', t('ค่าธรรมเนียม'), h('span', { text: feeOf(tx) }))),
      h('td', { class: 'c-time', 'data-label': head.time },
        cellPair('time-line', t('สร้าง'), h('span', { text: stamp(tx.order_created_at) })),
        cellPair('time-line', t('รับ'), h('span', { text: stamp(tx.received_at) }))));
  };
  return h('div', { class: 'table-wrap tx-wrap' }, h('table', { class: 'table txt' },
    h('thead', null, h('tr', null, h('th', { class: 'c-view' }, h('span', { class: 'sr', text: t('ดูรายละเอียด') })),
      ['order', 'status', 'trx', 'payer', 'acct', 'amt', 'time'].map((k) => h('th', { class: `c-${k}${k === 'amt' ? ' r' : ''}`, text: head[k] })))),
    h('tbody', null, rows.map(row))));
}

/** Every field of one received payment, with the actions the user may take on it. */
function txDetails(ctx, tx) {
  const manage = can('payments.manage');
  const flagged = tx.review_flag && !tx.reviewed_at;
  let m = null;
  const then = (fn) => closing(() => m, fn);
  const actions = !manage ? [] : tx.intent_id
    ? [h('button', { class: 'btn danger', type: 'button', on: { click: then(() => unlinkTx(ctx.mid, tx)) } }, t('ยกเลิกการผูก'))]
    : [flagged ? h('button', { class: 'btn', type: 'button', on: { click: then(() => reviewTx(ctx.mid, tx)) } }, t('ตรวจแล้ว')) : null,
      h('button', { class: 'btn primary', type: 'button', on: { click: then(() => manualLinkDialog(ctx.mid, { trxId: tx.trx_id })) } }, t('ผูกกับ order'))].filter(Boolean);
  const [stateText, stateCls] = txState(tx);
  m = modal({
    title: t('เงินเข้า {money}', { money: money(tx.amount, tx.currency) }),
    content: h('div', { class: 'stack' },
      kvList([
        [t('สถานะ'), badge([stateText, stateCls])],
        ['Trx ID', copyValue(tx.trx_id, `Trx ${tx.trx_id}`)],
        tx.apv ? ['APV', h('span', { class: 'mono', text: tx.apv })] : null,
        [t('ผู้จ่าย'), tx.payer_name || t('ไม่ทราบชื่อผู้จ่าย')],
        tx.payer_account ? [t('บัญชีผู้จ่าย'), h('span', { class: 'mono', text: tx.payer_account })] : null,
        tx.method ? [t('ช่องทาง'), tx.method] : null,
        feeOf(tx) == null ? null : [t('ค่าธรรมเนียม'), feeOf(tx)],
        [t('เข้าบัญชี'), tx.account_label ?? '—'],
        [t('ธนาคารที่แจ้ง'), bankMark(tx.bank)],
        [t('ชื่อร้านในแจ้งเตือน'), h('span', null, tx.notice_name ?? '—', warnChip(tx))],
        [t('เวลาในแจ้งเตือน'), stamp(tx.paid_at)],
        [t('ระบบได้รับเมื่อ'), stamp(tx.received_at)],
        tx.reviewed_at ? [t('ตรวจแล้วเมื่อ'), stamp(tx.reviewed_at)] : null,
        tx.review_note ? [t('หมายเหตุการตรวจ'), tx.review_note] : null,
      ]),
      tx.intent_id ? section({ title: t('order ที่ผูกอยู่') }, kvList([
        [t('เลข order'), copyValue(tx.claimed_ref, `order ${tx.claimed_ref}`)],
        tx.customer_ref ? [t('ลูกค้า'), tx.customer_ref] : null,
        // the order's QR amount, price and times are payment-request data: without that right the server leaves them out
        ...(tx.order_pay_amount == null ? [] : [
          [t('ยอด QR'), h('b', { text: money(tx.order_pay_amount, tx.order_currency ?? tx.currency) })],
          [t('ยอดที่โอน'), h('b', {
            class: amountDiffers(tx) ? 'amt-diff' : null, title: amountDiffers(tx) ? t('ยอดที่โอนไม่ตรงกับยอดใน QR') : null, text: money(tx.amount, tx.currency),
          })],
          tx.order_amount != null && tx.order_amount !== tx.order_pay_amount ? [t('ราคา'), money(tx.order_amount, tx.order_currency ?? tx.currency)] : null,
          [t('สร้าง QR เมื่อ'), stamp(tx.order_created_at)],
          tx.order_created_at ? [t('ใช้เวลาจ่าย'), duration(tx.order_created_at, tx.received_at) ?? '—'] : null,
        ]),
      ])) : null),
    actions,
  });
}

const HOOK_STATE = {
  sent: [tk('แจ้งเว็บไซต์แล้ว'), 'ok'],
  pending: [tk('กำลังแจ้งเว็บไซต์'), 'wait'],
  failed: [tk('แจ้งเว็บไซต์ไม่สำเร็จ'), 'err'],
};
const MATCHED_BY = { auto: tk('จับคู่อัตโนมัติ'), manual: tk('ผูกด้วยมือ'), late: tk('จับคู่อัตโนมัติ (จ่ายหลัง QR หมดอายุ)') };
/** Webhook state as text, with ⚠ when the website could not be told. */
const hookText = (p) => {
  const hook = HOOK_STATE[p.webhook_status];
  return hook ? [hook[1] === 'err' ? `⚠ ${t(hook[0])}` : t(hook[0]), hook[1]] : null;
};
/** The money received for a request is neither its QR amount nor its price (paying the price is accepted), or came
 *  in another currency (a forced link). */
const requestAmountDiffers = (p) => paidDiffers({
  paid: p.paid_amount, paidCurrency: p.paid_currency ?? p.currency, qr: p.pay_amount, price: p.amount, currency: p.currency,
});
/** The Received page at the day the money arrived (it filters by date), searched for this Trx ID. */
const trxHref = (ctx, trx, iso) => {
  const day = iso ? F.dayKey.format(new Date(iso)) : null;
  return `#${ctx.base}/transactions?q=${encodeURIComponent(trx)}${day ? `&from=${day}&to=${day}` : ''}`;
};

/** Payment requests as a table, in the Received table's style (same classes, columns give way, cards on phones). */
function requestTable(ctx, rows) {
  const head = {
    order: t('เลข order'), status: t('สถานะ'), payer: t('ผู้จ่าย'), trx: 'Trx ID', acct: t('เข้าบัญชี'), amt: t('ยอดเงิน'), time: t('เวลา'),
  };
  const now = new Date().toISOString();
  // payer and the money received are received-payment data: without that right the server leaves them out
  const seePayments = can('transactions.view');
  const row = (p) => {
    const paid = p.status === 'paid';
    // when the money arrived: for a manual link paid_at is the moment someone linked it
    const moneyAt = p.money_at ?? p.paid_at;
    const left = p.status === 'pending' ? duration(now, p.expires_at) : null;
    const sub = left ? t('เหลือ {duration}', { duration: left }) : paid && moneyAt ? duration(p.created_at, moneyAt) : null;
    const hook = hookText(p);
    return h('tr', { 'data-id': p.id },
      h('td', { class: 'c-view' }, eyeBtn(t('ดูรายละเอียด order {ref}', { ref: p.order_ref }), () => requestDetails(ctx, p))),
      h('td', { class: 'c-order', 'data-label': head.order },
        h('div', { class: 'line' }, h('span', { class: 'mono', title: p.order_ref, text: shortRef(p.order_ref) }), copyBtn(p.order_ref, `order ${p.order_ref}`)),
        p.customer_ref ? h('span', { class: 'cust', title: p.customer_ref, text: t('ลูกค้า {v}', { v: p.customer_ref }) }) : null),
      h('td', { class: 'c-status', 'data-label': head.status },
        badge(labelPair(PAYMENT_STATUS, p.status)),
        sub ? h('span', { class: 'sub', title: paid ? t('ตั้งแต่สร้าง QR จนเงินเข้า') : null, text: sub }) : null,
        // the one webhook state that needs action stays in a column that never hides
        p.webhook_status === 'failed' ? h('span', { class: 'sub hook-err', text: `⚠ ${t('แจ้งเว็บไซต์ไม่สำเร็จ')}` }) : null),
      seePayments ? h('td', { class: 'c-payer', 'data-label': head.payer },
        h('div', { class: 'strong', title: p.payer_name || null, text: p.payer_name || (paid ? t('ไม่ทราบชื่อผู้จ่าย') : '—') }),
        p.payer_account ? h('span', { class: 'sub mono', text: p.payer_account }) : null) : null,
      h('td', { class: 'c-trx', 'data-label': head.trx },
        p.trx_id
          ? h('div', { class: 'line' },
            can('transactions.view') ? h('a', { class: 'mono', href: trxHref(ctx, p.trx_id, p.money_at ?? p.paid_at), text: p.trx_id })
              : h('span', { class: 'mono', text: p.trx_id }),
            copyBtn(p.trx_id, `Trx ${p.trx_id}`))
          : h('span', { class: 'muted', text: '—' }),
        p.matched_by ? h('span', { class: 'sub', text: labelOf(MATCHED_BY, p.matched_by) }) : null),
      h('td', { class: 'c-acct', 'data-label': head.acct },
        h('div', { title: p.account_label ?? null, text: p.account_label ?? '—' }),
        hook && hook[1] !== 'err' ? h('span', { class: `sub hook-${hook[1]}`, text: hook[0] }) : null),
      h('td', { class: 'c-amt', 'data-label': head.amt },
        cellPair('amt-line', t('ขอ'), h('b', {
          title: Number(p.amount) !== Number(p.pay_amount) ? t('ราคา {money}', { money: money(p.amount, p.currency) }) : null, text: money(p.pay_amount, p.currency),
        })),
        seePayments ? cellPair('amt-line', t('โอน'), h('b', {
          class: requestAmountDiffers(p) ? 'amt-diff' : null, title: requestAmountDiffers(p) ? t('ยอดที่โอนไม่ตรงกับยอดใน QR') : null,
          text: p.paid_amount != null ? money(p.paid_amount, p.paid_currency ?? p.currency) : '—',
        })) : null),
      h('td', { class: 'c-time', 'data-label': head.time },
        cellPair('time-line', t('สร้าง'), h('span', { text: stamp(p.created_at) })),
        paid ? cellPair('time-line', t('จ่าย'), h('span', { text: stamp(moneyAt) })) : cellPair('time-line', t('หมดอายุ@@at'), h('span', { text: stamp(p.expires_at) }))));
  };
  return h('div', { class: 'table-wrap tx-wrap' }, h('table', { class: 'table txt' },
    h('thead', null, h('tr', null, h('th', { class: 'c-view' }, h('span', { class: 'sr', text: t('ดูรายละเอียด') })),
      ['order', 'status', seePayments ? 'payer' : null, 'trx', 'acct', 'amt', 'time'].filter(Boolean)
        .map((k) => h('th', { class: `c-${k}${k === 'amt' ? ' r' : ''}`, text: head[k] })))),
    h('tbody', null, rows.map(row))));
}

/** Every field of one payment request, its QR while it can be paid, and the actions the user may take. */
function requestDetails(ctx, p) {
  const manage = can('payments.manage');
  const seePayments = can('transactions.view');
  // the list may have been drawn before the QR ran out: judge "payable" now, not by the list's status
  const live = p.status === 'pending' && Date.parse(p.expires_at) > Date.now();
  const status = p.status === 'pending' && !live ? 'expired' : p.status;
  const paid = status === 'paid';
  const hook = hookText(p);
  let m = null;
  const then = (fn) => closing(() => m, fn);
  // pay-page actions: dropped as well if the QR turns out not to work any more
  const payOnly = { 'data-pay': '' };
  const actions = [
    live ? h('a', { class: 'btn', href: safeHref(p.pay_url), target: '_blank', rel: 'noopener', ...payOnly }, t('เปิดหน้าจ่ายเงิน')) : null,
    live ? h('button', { class: 'btn', type: 'button', ...payOnly, on: { click: () => copy(p.pay_url) } }, t('คัดลอกลิงก์จ่ายเงิน')) : null,
    paid && p.trx_id && seePayments
      ? h('a', { class: 'btn', href: trxHref(ctx, p.trx_id, p.money_at ?? p.paid_at), on: { click: () => m.close() } }, t('ดูเงินเข้า')) : null,
    manage && !paid ? h('button', { class: 'btn', type: 'button', on: { click: then(() => manualLinkDialog(ctx.mid, { orderRef: p.order_ref })) } }, t('ผูกกับเงินเข้า')) : null,
    manage && live ? h('button', { class: 'btn danger', type: 'button', ...payOnly, on: { click: then(() => cancelPayment(ctx.mid, p)) } }, t('ยกเลิกคำขอ')) : null,
  ].filter(Boolean);
  // the QR through the console's own signed-in route (the public one would be logged as a customer's visit)
  const qr = live ? h('img', {
    class: 'qr-dialog', src: `/admin/api${ctx.base}/payments/${encodeURIComponent(p.id)}/qr.png`, alt: t('QR สำหรับจ่ายเงิน'), width: 200, height: 200,
    on: {
      error: (e) => {
        const dlg = e.currentTarget.closest('dialog');
        e.currentTarget.replaceWith(h('p', { class: 'callout', text: t('QR นี้ใช้ไม่ได้แล้ว (คำขออาจหมดอายุหรือถูกชำระแล้ว)') }));
        for (const el of dlg?.querySelectorAll('[data-pay]') ?? []) el.remove();
      },
    },
  }) : null;
  m = modal({
    title: t('คำขอ {money}', { money: money(p.pay_amount, p.currency) }),
    content: h('div', { class: 'stack' },
      qr,
      kvList([
        [t('สถานะ'), badge(labelPair(PAYMENT_STATUS, status))],
        [t('เลข order'), copyValue(p.order_ref, `order ${p.order_ref}`)],
        [t('รหัสคำขอ'), copyValue(p.id, `${t('รหัสคำขอ')} ${p.id}`)],
        p.customer_ref ? [t('ลูกค้า'), p.customer_ref] : null,
        [t('ราคา'), money(p.amount, p.currency)],
        [t('ยอด QR'), money(p.pay_amount, p.currency)],
        [t('เข้าบัญชี'), p.account_label ?? '—'],
        [t('สร้างเมื่อ'), stamp(p.created_at)],
        paid ? null : [t('หมดอายุเมื่อ'), stamp(p.expires_at)],
        p.trx_id ? ['Trx ID', copyValue(p.trx_id, `Trx ${p.trx_id}`)] : null,
        paid && seePayments ? [t('ผู้จ่าย'), p.payer_name || t('ไม่ทราบชื่อผู้จ่าย')] : null,
        p.payer_account ? [t('บัญชีผู้จ่าย'), h('span', { class: 'mono', text: p.payer_account })] : null,
        p.paid_amount != null ? [t('ยอดที่โอน'), h('b', { class: requestAmountDiffers(p) ? 'amt-diff' : null, text: money(p.paid_amount, p.paid_currency ?? p.currency) })] : null,
        p.money_at ? [t('เงินเข้าเมื่อ'), stamp(p.money_at)] : null,
        p.matched_by ? [t('จับคู่'), labelOf(MATCHED_BY, p.matched_by)] : null,
        p.matched_by === 'manual' && p.paid_at ? [t('ผูกเมื่อ'), stamp(p.paid_at)] : null,
        paid && p.money_at ? [t('ใช้เวลาจ่าย'), duration(p.created_at, p.money_at) ?? '—'] : null,
        hook ? [t('แจ้งเว็บไซต์'), hook[0]] : null,
      ])),
    actions,
  });
}

async function accountOptions(ctx) {
  if (!can('accounts.view')) return [];
  return (await api(`${ctx.base}/accounts`)).data;
}

const TX_FILTERS = [['all', tk('ทั้งหมด')], ['linked', tk('ผูก order แล้ว')], ['unlinked', tk('ยังไม่ผูก order')], ['flagged', tk('ต้องตรวจ')], ['reviewed', tk('ตรวจแล้ว@@status')]];
const REQUEST_FILTERS = [['', tk('ทั้งหมด')], ['pending', tk('รอจ่าย')], ['paid', tk('ชำระแล้ว')], ['expired', tk('หมดอายุ')], ['cancelled', tk('ยกเลิก@@status')]];

/** The account filter (only when the shop has more than one account). */
function accountSelect(accounts, value, onPick) {
  if (accounts.length < 2) return null;
  return h('select', { class: 'inp', 'aria-label': t('บัญชี'), on: { change: (e) => onPick(e.target.value) } },
    h('option', { value: '', text: t('ทุกบัญชี') }), accounts.map((a) => h('option', { value: a.id, text: `${a.label} · ${bankLabel(a.bank)}`, selected: String(a.id) === value })));
}

async function transactionsPage(ctx) {
  const slot = h('div');
  // a link from a payment request brings the day of its money (the list filters by date)
  const given = rangeFromAddress(ctx);
  if (given) S.range = { preset: 'custom', ...given };
  const query = listQuery(ctx, { status: 'all', account: '' }, { status: TX_FILTERS.map(([k]) => k) });
  const { state } = query;
  const params = () => {
    const r = currentRange();
    const q = new URLSearchParams({ status: state.status, from: r.from, to: r.to });
    if (/^\d+$/.test(state.account)) q.set('account_id', state.account);
    return q;
  };
  const list = serverList(ctx, {
    slot, url: `${ctx.base}/transactions`, query, params, sizeInPager: false,
    renderRows: (rows) => txTable(ctx, rows),
    emptyView: () => empty(t('ไม่มีรายการในช่วงนี้'), t('ลองเปลี่ยนช่วงวันที่หรือตัวกรอง')),
  });
  // the export takes what the screen finds: range, filters and search, every page
  const csv = can('transactions.export') ? h('a', { class: 'btn', href: '#', download: '' }, t('ส่งออก CSV')) : null;
  const syncCsv = () => {
    if (!csv) return;
    const q = params();
    if (state.q) q.set('q', state.q);
    csv.href = `/admin/api${ctx.base}/transactions.csv?${q}`;
  };
  const reload = () => {
    syncCsv();
    list.reload();
  };
  const accounts = await accountOptions(ctx).catch(() => []);
  if (!ctx.alive()) return;
  renderShell(ctx, pageFrame({ title: t('เงินเข้า'), en: 'Transactions', crumb: crumbFor(ctx), actions: csv },
    rangePicker(reload),
    h('div', { class: 'toolbar' },
      searchBox({ value: state.q, placeholder: t('ค้นหา Trx ID, ชื่อผู้จ่าย, order หรือยอดเงิน'), onSearch: (q) => { list.search(q); syncCsv(); } }),
      filterChips(TX_FILTERS.map(([k, label]) => [k, t(label)]), state.status, (k) => { state.status = k; reload(); }),
      h('span', { class: 'spacer' }),
      accountSelect(accounts, state.account, (v) => { state.account = v; reload(); }),
      pageSizeSelect((n) => list.setSize(n))),
    section({ flush: true }, slot)));
  syncCsv();
  list.load();
}

async function paymentsPage(ctx) {
  const slot = h('div');
  const query = listQuery(ctx, { status: '', account: '' }, { status: REQUEST_FILTERS.map(([k]) => k) });
  const { state } = query;
  const list = serverList(ctx, {
    slot, url: `${ctx.base}/payments`, query,
    params: () => {
      const q = new URLSearchParams();
      if (state.status) q.set('status', state.status);
      if (/^\d+$/.test(state.account)) q.set('account_id', state.account);
      return q;
    },
    sizeInPager: false,
    renderRows: (rows) => requestTable(ctx, rows),
    emptyView: () => (state.status || state.account ? empty(t('ไม่มีคำขอในสถานะนี้'), t('ลองเปลี่ยนตัวกรอง'))
      : empty(t('ยังไม่มีคำขอชำระเงิน'), t('คำขอถูกสร้างจากเว็บไซต์ของร้านผ่าน API เท่านั้น ดูวิธีเชื่อมต่อในหน้า "เชื่อมต่อเว็บไซต์"'))),
  });
  const accounts = await accountOptions(ctx).catch(() => []);
  if (!ctx.alive()) return;
  renderShell(ctx, pageFrame({ title: t('คำขอชำระเงิน'), en: 'Payment requests', crumb: crumbFor(ctx) },
    h('p', { class: 'note', text: t('แต่ละคำขอมียอดที่ไม่ซ้ำกับคำขออื่นที่รอจ่ายในบัญชีเดียวกัน (ปรับไม่กี่เซ็นต์) ระบบจึงรู้ว่าเงินที่เข้ามาเป็นของ order ไหนโดยไม่ต้องใช้สลิป') }),
    h('div', { class: 'toolbar' },
      searchBox({ value: state.q, placeholder: t('ค้นหาเลข order, รหัสคำขอ, รหัสลูกค้า หรือยอดเงิน'), onSearch: (q) => list.search(q) }),
      filterChips(REQUEST_FILTERS.map(([k, label]) => [k, t(label)]), state.status, (k) => { state.status = k; list.reload(); }),
      h('span', { class: 'spacer' }),
      accountSelect(accounts, state.account, (v) => { state.account = v; list.reload(); }),
      pageSizeSelect((n) => list.setSize(n))),
    section({ flush: true }, slot)));
  list.load();
}


// ----- accounts + Telegram -----

function accountsPage(ctx) {
  const slot = h('div');
  const pairing = new Map(); // account id -> { code, expires }
  const manage = can('accounts.manage');
  const addBtn = manage ? h('button', { class: 'btn primary', type: 'button', on: { click: () => addAccountDialog(ctx, reload) } }, t('เพิ่มบัญชีธนาคาร')) : null;
  renderShell(ctx, pageFrame({ title: t('บัญชีธนาคารและ Telegram'), en: 'Accounts', crumb: crumbFor(ctx), actions: addBtn },
    h('p', { class: 'note', text: t('แต่ละบัญชีต้องมีกลุ่ม Telegram ของตัวเองที่บอทของธนาคาร (ABA หรือ Woori) ส่งแจ้งเตือนเงินเข้า ระบบอ่านแจ้งเตือนจากกลุ่มนั้นแล้วจับคู่กับคำขอชำระเงินของบัญชีนั้นเท่านั้น') }),
    section({ flush: true }, slot)));
  let accounts = [];
  const reload = async (quiet = false) => {
    if (!quiet) slot.replaceChildren(skeleton(2));
    try {
      accounts = (await api(`${ctx.base}/accounts`)).data;
      if (!ctx.alive()) return;
      for (const a of accounts) if (a.telegram.linked) pairing.delete(a.id);
      slot.replaceChildren(accounts.length
        ? h('div', null, accounts.map((a) => accountBlock(ctx, a, { manage, pairing, reload })))
        : empty(t('ยังไม่มีบัญชีธนาคาร'), manage ? t('กด "เพิ่มบัญชีธนาคาร" แล้วอัปโหลดรูป QR รับเงินจากแอป ABA หรือ Woori') : t('ให้เจ้าของร้านเพิ่มบัญชี')));
    } catch (err) {
      if (!err.handled) slot.replaceChildren(errorBox(err, () => reload()));
    }
  };
  reload();
  // while something is being set up, follow it live (pairing happens in Telegram, not here)
  ctx.every(4000, () => {
    if (accounts.some((a) => a.status === 'setup' || a.status === 'waiting_aba') && !document.querySelector('dialog[open]')) reload(true);
  });
}

function accountBlock(ctx, a, { manage, pairing, reload }) {
  const bot = S.features.bot_username;
  const bank = bankLabel(a.bank); // the bank whose bot posts this account's alerts
  const linked = a.telegram.linked;
  const connected = Boolean(a.aba_connected_at);
  const action = async (fn, okText) => {
    try {
      await fn();
      if (okText) toast(okText);
      await reload(true);
    } catch (err) {
      fail(err);
    }
  };

  // step 1: Telegram group
  let step1Body = null;
  if (!linked) {
    const p = pairing.get(a.id);
    if (p) {
      const cmd = bot ? `/pair@${bot} ${p.code}` : `/pair ${p.code}`; // @bot: delivered even with privacy mode on
      step1Body = h('div', { class: 'pair' },
        h('ol', { class: 'steps' },
          h('li', null, h('div', null, h('span', { class: 'step-title' }, tn('เพิ่มบอท {bot} เข้ากลุ่มที่ได้รับแจ้งเตือน {bank}', { bot: bot ? h('a', { href: safeHref(`https://t.me/${bot}`), target: '_blank', rel: 'noopener', text: `@${bot}` }) : t('ของระบบ'), bank })),
            h('span', { class: 'step-body', text: t('แล้วตั้งบอทเป็นผู้ดูแลกลุ่ม (Admin) เพื่อให้อ่านข้อความของบอท {bank} ได้', { bank }) }))),
          h('li', null, h('div', null, h('span', { class: 'step-title', text: t('ส่งข้อความนี้ในกลุ่ม') }),
            h('div', { class: 'cmd' }, h('code', { text: cmd }), h('button', { class: 'btn sm', type: 'button', on: { click: () => copy(cmd) } }, t('คัดลอก'))),
            h('span', { class: 'step-body', text: t('รหัสใช้ได้ {minutes} นาที และใช้ได้ครั้งเดียว', { minutes: p.minutes }) }))),
          h('li', null, h('div', null, h('span', { class: 'step-title', text: t('รอสักครู่') }), h('span', { class: 'step-body', text: t('บอทจะตอบในกลุ่ม และหน้านี้จะอัปเดตเองเมื่อผูกสำเร็จ') })))),
        bot ? null : h('p', { class: 'callout warn', text: t('บอทของระบบยังไม่เชื่อมต่อ แจ้งผู้ดูแลระบบ') }));
    } else if (manage) {
      const autoBtn = S.features.auto_groups ? h('button', {
        class: 'btn primary sm', type: 'button',
        on: {
          click: async (e) => {
            busy(e.currentTarget, true);
            await action(() => api(`${ctx.base}/accounts/${a.id}/auto-group`, { method: 'POST' }), t('สร้างกลุ่มแล้ว'));
          },
        },
      }, t('สร้างกลุ่มให้อัตโนมัติ')) : null;
      const pairBtn = h('button', {
        class: `btn sm${autoBtn ? '' : ' primary'}`, type: 'button',
        on: {
          click: async (e) => {
            busy(e.currentTarget, true);
            try {
              const r = await api(`${ctx.base}/accounts/${a.id}/pairing-code`, { method: 'POST' });
              if (r.bot_username) S.features.bot_username = r.bot_username;
              pairing.set(a.id, { code: r.code, minutes: r.expires_in_min });
              await reload(true);
            } catch (err) {
              fail(err);
              busy(e.currentTarget, false);
            }
          },
        },
      }, t('ใช้กลุ่มที่มีอยู่ (รหัสจับคู่)'));
      step1Body = h('div', { class: 'actions' }, autoBtn, pairBtn);
    } else {
      step1Body = h('span', { class: 'step-body', text: t('ให้ผู้ที่มีสิทธิ์จัดการบัญชีผูกกลุ่ม') });
    }
  } else {
    step1Body = h('span', { class: 'step-body' }, t('กลุ่ม "{v}"', { v: a.telegram.title ?? a.telegram.chat_id }),
      a.telegram.invite_link ? [' · ', h('a', { href: safeHref(a.telegram.invite_link), target: '_blank', rel: 'noopener' }, t('ลิงก์เข้ากลุ่ม'))] : null);
  }

  // step 2: the bank's notifications into that group (ABA: from the ABA app; Woori: its bot + Woori WON Alert)
  const appSteps = a.bank === 'WOORI'
    ? [
      h('span', { class: 'step-body', text: t('เพิ่ม @Woori_WON_Alert_bot เข้ากลุ่ม "{v}" แล้วพิมพ์ /start บอทจะตอบ Group ID', { v: a.telegram.title ?? '' }) }),
      h('span', { class: 'step-body', text: t('ในแอป Woori: My Account → ⋮ ที่บัญชี KHR และที่บัญชี USD → Woori WON Alert → วาง Group ID → เลือกเฉพาะรายการเงินเข้า → Submit → ใส่ PIN') }),
    ]
    : [h('span', { class: 'step-body', text: t('ในแอป ABA เปิดการแจ้งเตือนรายการเข้าทาง Telegram ของบัญชี {khqr_name} แล้วเลือกส่งเข้ากลุ่ม "{v}"', { khqr_name: a.khqr_name, v: a.telegram.title ?? '' }) })];
  const step2Body = linked && !connected
    ? h('div', { class: 'stack' },
      a.telegram.invite_link ? h('span', { class: 'step-body' }, tn('เข้ากลุ่มด้วย {link} ก่อน (บัญชี Telegram ที่ใช้กับแอป {bank})', { link: h('a', { href: safeHref(a.telegram.invite_link), target: '_blank', rel: 'noopener' }, t('ลิงก์นี้')), bank })) : null,
      appSteps,
      h('span', { class: 'step-body', text: t('เมื่อบอท {bank} เข้ากลุ่มหรือมีเงินเข้ารายการแรก บัญชีจะเปลี่ยนเป็น "พร้อมรับเงิน" เอง ลองโอนยอดเล็กๆ เพื่อตรวจ', { bank }) }))
    : connected ? h('span', { class: 'step-body', text: t('เชื่อมแล้ว {whenFull}', { whenFull: whenFull(a.aba_connected_at) }) }) : null;

  const steps = h('ol', { class: 'steps' },
    h('li', { class: linked ? 'done' : 'now' }, h('div', null, h('span', { class: 'step-title', text: t('ผูกกลุ่ม Telegram') }), step1Body)),
    h('li', { class: connected ? 'done' : linked ? 'now' : '' }, h('div', null, h('span', { class: 'step-title', text: t('ส่งแจ้งเตือน {bank} เข้ากลุ่ม', { bank }) }), step2Body)),
    h('li', { class: a.status === 'active' ? 'done' : '' }, h('div', null, h('span', { class: 'step-title', text: t('พร้อมรับเงินผ่านเว็บไซต์') }),
      a.status === 'active' ? h('span', { class: 'step-body' }, tn('สร้างคำขอผ่าน API ด้วย {code}', { code: h('code', { class: 'mono', text: `account_id: ${a.id}` }) })) : null)));

  const controls = manage ? h('div', { class: 'actions' },
    h('label', { class: 'check' },
      h('input', { type: 'checkbox', checked: a.telegram.alerts, on: { change: (e) => action(() => api(`${ctx.base}/accounts/${a.id}`, { method: 'PATCH', body: { tg_alerts: e.target.checked } }), t('บันทึกแล้ว')) } }),
      h('span', { text: t('แจ้งในกลุ่ม: order ที่ชำระแล้ว และเงินเข้าที่ต้องตรวจ') })),
    h('span', { class: 'spacer' }),
    h('button', { class: 'btn sm', type: 'button', on: { click: () => renameAccount(ctx, a, reload) } }, t('เปลี่ยนชื่อ')),
    h('button', { class: 'btn sm', type: 'button', on: { click: () => replaceQrDialog(ctx, a, reload) } }, t('เปลี่ยน QR')),
    linked ? h('button', {
      class: 'btn sm', type: 'button',
      on: {
        click: async () => {
          if (await confirmDialog(t('ยกเลิกการผูกกลุ่ม "{v}" กับบัญชี {label}? บัญชีจะรับเงินผ่านเว็บไซต์ไม่ได้จนกว่าจะผูกกลุ่มใหม่', { v: a.telegram.title ?? '', label: a.label }), { title: t('ยกเลิกการผูกกลุ่ม'), confirm: t('ยกเลิกการผูก'), danger: true })) {
            action(() => api(`${ctx.base}/accounts/${a.id}/unlink`, { method: 'POST' }), t('ยกเลิกการผูกแล้ว'));
          }
        },
      },
    }, t('ยกเลิกการผูกกลุ่ม')) : null,
    // the superadmin: an account added to the wrong shop (and never used there) goes to the right one
    isSuper() ? h('button', { class: 'btn sm', type: 'button', on: { click: () => moveAccountDialog(ctx, a, reload).catch(fail) } }, t('ย้ายไปร้านอื่น')) : null,
    h('button', {
      class: `btn sm${a.status === 'disabled' ? '' : ' danger'}`, type: 'button',
      on: {
        click: async () => {
          const disable = a.status !== 'disabled';
          if (disable && !(await confirmDialog(t('ปิดใช้งานบัญชี {label}? เว็บไซต์จะสร้างคำขอชำระเงินกับบัญชีนี้ไม่ได้ (เงินที่เข้ามายังถูกบันทึก)', { label: a.label }), { title: t('ปิดใช้งานบัญชี'), confirm: t('ปิดใช้งาน'), danger: true }))) return;
          action(() => api(`${ctx.base}/accounts/${a.id}`, { method: 'PATCH', body: { status: disable ? 'disabled' : 'active' } }), disable ? t('ปิดใช้งานแล้ว') : t('เปิดใช้งานแล้ว'));
        },
      },
    }, a.status === 'disabled' ? t('เปิดใช้งาน') : t('ปิดใช้งาน'))) : null;

  return h('article', { class: 'acct', 'aria-label': a.label },
    h('div', { class: 'acct-top' },
      h('div', { class: 'acct-name' }, h('h3', { text: a.label }),
        h('span', { class: 'muted small' }, bankMark(a.bank), ' · ', a.khqr_name, ' · ', h('span', { class: 'mono', text: a.khqr_identity }))),
      badge(a.status === 'waiting_aba' ? [t('รอเชื่อมแจ้งเตือน {bank}', { bank }), 'b-wait'] : labelPair(ACCOUNT_STATUS, a.status))),
    a.status === 'disabled' ? null : steps,
    h('dl', { class: 'kv' },
      h('dt', { text: 'account_id' }), h('dd', { class: 'mono', text: String(a.id) }),
      linked ? [h('dt', { text: t('กลุ่ม Telegram') }), h('dd', null, a.telegram.title ?? '—', ' ', h('span', { class: 'mono muted', text: a.telegram.chat_id }))] : null,
      h('dt', { text: t('แจ้งเตือนล่าสุด') }), h('dd', { text: whenFull(a.last_notification_at) })),
    controls);
}

/** The superadmin moves an unused account (its payments and messages along, the same Telegram group) to another shop. */
async function moveAccountDialog(ctx, a, reload) {
  const shops = (await loadMerchants()).filter((m) => m.id !== ctx.merchant.id);
  const sel = h('select', { class: 'inp', name: 'merchant_id', required: true }, h('option', { value: '', text: t('เลือกร้านปลายทาง') }),
    shops.map((m) => h('option', { value: String(m.id), text: `${m.name} (${m.code})` })));
  const preview = h('div', { class: 'callout', text: t('เลือกร้านปลายทางเพื่อดูว่าจะย้ายอะไรบ้าง') });
  const submit = h('button', { class: 'btn primary', type: 'submit', disabled: true }, t('ย้ายบัญชี'));
  const show = async () => {
    submit.disabled = true;
    if (!sel.value) return;
    const { data } = await api(`/accounts/${a.id}/move-preview?merchant_id=${sel.value}`);
    if (data.why === 'has_requests') {
      preview.className = 'callout err';
      preview.textContent = t('บัญชีนี้มีคำขอชำระเงินของร้านเดิมแล้ว ย้ายไม่ได้');
      return;
    }
    const sums = data.payments.money.map((x) => money(x.total, x.currency)).join(' · ');
    preview.className = 'callout';
    preview.textContent = t('จะย้ายไปด้วย: เงินเข้า {int} รายการ{v} และข้อความที่อ่านไม่ออก {int2} รายการ กลุ่ม Telegram, QR และชื่อบัญชีเดิมยังใช้ต่อ ค่าธรรมเนียมของเงินที่ย้ายคิดตามอัตราของร้านใหม่',
      { int: int(data.payments.count), v: sums ? ` (${sums})` : '', int2: int(data.unparsed) });
    submit.disabled = !data.can_move;
  };
  sel.addEventListener('change', () => show().catch(fail));
  const form = h('form', { class: 'form', novalidate: true },
    h('p', { class: 'note', text: t('ใช้เมื่อเพิ่มบัญชีผิดร้าน: ย้ายได้เฉพาะบัญชีที่ร้านนี้ยังไม่เคยสร้างคำขอชำระเงิน') }),
    field(t('ย้ายไปร้าน'), sel), preview,
    field(t('เหตุผล'), h('textarea', { class: 'inp', name: 'reason', rows: 2, maxlength: 500, required: true })),
    formMsg(),
    h('div', { class: 'modal-foot' }, submit));
  const m = modal({ title: t('ย้ายบัญชี {label} ไปร้านอื่น', { label: a.label }), content: form });
  onSubmit(form, async (fd) => {
    const reason = String(fd.get('reason') ?? '').trim();
    if (reason.length < 3) throw new Error(t('ใส่เหตุผลอย่างน้อย 3 ตัวอักษร'));
    await api(`/accounts/${a.id}/move`, { method: 'POST', body: { merchant_id: Number(fd.get('merchant_id')), reason } });
    m.close();
    toast(t('ย้ายบัญชีไป {name} แล้ว', { name: shops.find((x) => String(x.id) === fd.get('merchant_id'))?.name ?? '' }));
    reload();
  });
}

function renameAccount(ctx, a, reload) {
  const form = h('form', { class: 'form', novalidate: true },
    field(t('ชื่อบัญชี'), input({ name: 'label', value: a.label, required: true, maxlength: 100 })), formMsg(),
    h('div', { class: 'modal-foot' }, h('button', { class: 'btn primary', type: 'submit' }, t('บันทึก'))));
  const m = modal({ title: t('เปลี่ยนชื่อบัญชี'), content: form });
  onSubmit(form, async (fd) => {
    await api(`${ctx.base}/accounts/${a.id}`, { method: 'PATCH', body: { label: fd.get('label') } });
    m.close();
    reload(true);
  });
}

/** QR image upload (or pasted KHQR text) for a bank account (ABA or Woori). body() returns what the API expects. */
function qrInput() {
  let imageData = null;
  const preview = h('img', { class: 'qr-preview', alt: t('ตัวอย่าง QR'), hidden: true });
  const fileInput = h('input', { type: 'file', accept: 'image/png,image/jpeg', class: 'sr', id: 'qr-file' });
  const fileLabel = h('label', { class: 'btn sm', for: 'qr-file' }, t('เลือกรูป QR'));
  const fileName = h('span', { class: 'muted small', text: t('PNG หรือ JPG ไม่เกิน 5 MB') });
  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    imageData = null;
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
      fileName.textContent = t('ไฟล์ใหญ่เกิน 5 MB');
      return;
    }
    fileName.textContent = file.name;
    preview.src = URL.createObjectURL(file);
    preview.hidden = false;
    const reader = new FileReader();
    reader.onload = () => {
      imageData = String(reader.result);
    };
    reader.readAsDataURL(file);
  });
  const khqr = h('textarea', { class: 'inp', name: 'khqr', rows: 3, placeholder: '000201010211...', spellcheck: 'false' });
  return {
    el: [
      h('div', { class: 'field' }, h('span', { text: t('QR รับเงินจากแอปธนาคาร (ABA หรือ Woori)') }),
        h('div', { class: 'drop' }, h('div', { class: 'actions' }, fileLabel, fileName), fileInput, preview),
        h('span', { class: 'hint', text: t('ใช้ QR รับเงินของร้าน (แบบไม่ใส่ยอด) ระบบจะสร้าง QR ที่ล็อกยอดให้แต่ละ order เอง') })),
      h('details', null, h('summary', { class: 'small', text: t('หรือวางข้อความใน QR แทน') }), field(t('ข้อความ KHQR'), khqr)),
    ],
    body() {
      if (khqr.value.trim()) return { khqr: khqr.value.trim() };
      if (imageData) return { qr_image: imageData };
      throw new Error(t('เลือกรูป QR ของร้าน หรือวางข้อความ KHQR'));
    },
  };
}

function addAccountDialog(ctx, reload) {
  const qr = qrInput();
  const form = h('form', { class: 'form', novalidate: true },
    field(t('ชื่อบัญชี'), input({ name: 'label', required: true, maxlength: 100, placeholder: t('เช่น สาขาหลัก') }), t('ชื่อที่พนักงานเห็น ไม่แสดงให้ลูกค้า')),
    qr.el,
    formMsg(),
    h('div', { class: 'modal-foot' }, h('button', { class: 'btn primary', type: 'submit' }, t('เพิ่มบัญชี'))));
  const m = modal({ title: t('เพิ่มบัญชีธนาคาร'), content: form });
  onSubmit(form, async (fd) => {
    const body = { label: String(fd.get('label')).trim(), ...qr.body() };
    const r = await api(`${ctx.base}/accounts`, { method: 'POST', body });
    m.close();
    toast(t('เพิ่มบัญชี {label} ({khqr_name} · {bank}) แล้ว ขั้นต่อไป: ผูกกลุ่ม Telegram', { label: r.data.label, khqr_name: r.data.khqr_name, bank: bankLabel(r.data.bank) }));
    reload();
  });
}

/** Same account, new QR (e.g. the shop name changed at the bank). Another account = add a new account. */
function replaceQrDialog(ctx, a, reload) {
  const qr = qrInput();
  const form = h('form', { class: 'form', novalidate: true },
    h('p', { class: 'note', text: t('ใช้ได้กับบัญชีเดิมเท่านั้น (ตอนนี้: {khqr_name}) ถ้าเป็นบัญชีอื่น ให้เพิ่มเป็นบัญชีใหม่แล้วปิดบัญชีนี้ ประวัติรายการจะได้ไม่ปนกัน ระหว่างที่มีคำขอชำระเงินที่ยังจ่ายได้ จะเปลี่ยนไม่ได้', { khqr_name: a.khqr_name }) }),
    qr.el,
    formMsg(),
    h('div', { class: 'modal-foot' }, h('button', { class: 'btn primary', type: 'submit' }, t('เปลี่ยน QR'))));
  const m = modal({ title: t('เปลี่ยน QR ของ {label}', { label: a.label }), content: form });
  onSubmit(form, async () => {
    const r = await api(`${ctx.base}/accounts/${a.id}`, { method: 'PATCH', body: qr.body() });
    m.close();
    toast(t('เปลี่ยน QR แล้ว ({khqr_name})', { khqr_name: r.data.khqr_name }));
    reload(true);
  });
}

function editKeyDialog(ctx, k, onDone) {
  const form = h('form', { class: 'form', novalidate: true },
    field(t('ชื่อ key'), input({ name: 'name', value: k.name, required: true, maxlength: 100 })),
    field(t('IP ที่อนุญาต'), h('textarea', { class: 'inp mono', name: 'ip_allowlist', rows: 3, text: k.ip_allowlist.join('\n') }),
      t('หนึ่งบรรทัดต่อหนึ่ง IP หรือช่วง (เช่น 203.0.113.0/24) เว้นว่าง = ทุก IP')),
    formMsg(),
    h('div', { class: 'modal-foot' }, h('button', { class: 'btn primary', type: 'submit' }, t('บันทึก'))));
  const m = modal({ title: t('แก้ไข {key_id}', { key_id: k.key_id }), content: form });
  onSubmit(form, async (fd) => {
    const ips = String(fd.get('ip_allowlist') ?? '').split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
    await api(`${ctx.base}/api-keys/${k.id}`, { method: 'PATCH', body: { name: String(fd.get('name')).trim(), ip_allowlist: ips } });
    m.close();
    toast(t('บันทึกแล้ว'));
    onDone();
  });
}

// ----- developers (API keys, webhook, integration guide) -----

/** Code block with a copy button. */
function codeBlock(text) {
  return h('div', { class: 'codebox' },
    h('button', { class: 'btn sm codebox-copy', type: 'button', on: { click: () => copy(text) } }, t('คัดลอก')),
    h('pre', { class: 'code', text }));
}

/** Tabs over code samples: [{ label, code }]. */
function codeTabs(items) {
  const tabs = h('div', { class: 'tabs', role: 'tablist' });
  const panel = h('div');
  const show = (i) => {
    [...tabs.children].forEach((b, j) => b.setAttribute('aria-selected', String(i === j)));
    panel.replaceChildren(codeBlock(items[i].code));
  };
  items.forEach((it, i) => tabs.append(h('button', { class: 'tab', type: 'button', role: 'tab', 'aria-selected': String(i === 0), on: { click: () => show(i) } }, it.label)));
  show(0);
  return h('div', { class: 'stack' }, tabs, panel);
}

const json = (value) => JSON.stringify(value, null, 2);

/** Examples that match what the API really returns (see merchant-api.js / intents.js). */
function apiExamples(base) {
  const id = 'pQ7wq3Jf0V2l9xYkCm4Tbg';
  const payment = (extra = {}) => ({
    id, account_id: 1, bank: 'ABA', order_ref: 'ORDER-1001', status: 'pending', currency: 'USD', amount: '12.50', pay_amount: '12.49', adjustment: '-0.01',
    created_at: '2026-12-02T10:15:00.000+07:00', expires_at: '2026-12-02T10:30:00.000+07:00', paid_at: null, trx_id: null,
    pay_url: `${base}/pay/${id}`, qr_image_url: `${base}/pay/${id}/qr.png`, qr_string: '00020101021230510016abaakhppxxx@abaa01151251011...6304A1B2',
    customer_ref: 'customer-42', metadata: { cart_id: 'A12' }, ...extra,
  });
  const paid = payment({ status: 'paid', paid_at: '2026-12-02T10:16:12.000+07:00', trx_id: '100034567890', qr_string: null });
  const transaction = {
    trx_id: '100034567890', bank: 'ABA', apv: '123456', amount: '12.49', currency: 'USD', payer_name: 'SOK DARA', payer_account: '*123', method: 'ABA PAY',
    merchant: 'YOUR SHOP', paid_at: '2026-12-02T10:16:00.000+07:00', received_at: '2026-12-02T10:16:05.000+07:00', source: 'telegram_bot',
  };
  const headers = 'X-Api-Key: mk_...\nX-Timestamp: 1796000000\nX-Nonce: b7f3c1d2e4a59687\nX-Signature: v1=...';
  return {
    endpoints: [
      {
        method: 'POST', path: '/v1/payments', title: t('สร้างคำขอชำระเงิน'), status: 201,
        note: t('ต้องมี header Idempotency-Key (ส่งซ้ำด้วยค่าเดิมได้อย่างปลอดภัยเมื่อเน็ตหลุด) ส่งได้แค่ amount ก็พอ ถ้าไม่ส่ง order_ref ระบบออกเลข UUID ให้ ไม่ส่ง account_id = ใช้บัญชีที่เก่าที่สุดของร้านที่พร้อมรับเงิน ส่ง account_id เพื่อให้ลูกค้าเลือกธนาคารเอง (ดู bank จาก GET /v1/accounts) ลูกค้าต้องโอนยอด pay_amount'),
        request: `POST ${base}/v1/payments\n${headers}\nIdempotency-Key: order-1001-try-1\nContent-Type: application/json\n\n${json({ amount: '12.50', currency: 'USD', order_ref: 'ORDER-1001', customer_ref: 'customer-42', return_url: 'https://shop.example.com/orders/1001', metadata: { cart_id: 'A12' } })}`,
        response: json({ ok: true, created: true, data: payment() }),
      },
      {
        method: 'GET', path: '/v1/payments/{id}?wait=25', title: t('ดูสถานะคำขอ (รอผลได้)'),
        note: t('wait = จำนวนวินาทีที่ยอมรอ (สูงสุด 60) ระบบตอบทันทีเมื่อชำระแล้ว ถ้าครบเวลาแล้วยังไม่จ่ายจะได้ status เดิม status มี pending, paid, expired, cancelled'),
        request: `GET ${base}/v1/payments/${id}?wait=25\n${headers}`,
        response: json({ ok: true, data: paid }),
      },
      {
        method: 'GET', path: '/v1/payments?order_ref=ORDER-1001', title: t('ค้นหาด้วยเลข order'),
        request: `GET ${base}/v1/payments?order_ref=ORDER-1001\n${headers}`,
        response: json({ ok: true, data: paid }),
      },
      {
        method: 'POST', path: '/v1/payments/{id}/cancel', title: t('ยกเลิกคำขอที่ยังไม่จ่าย'),
        note: t('QR ที่ลูกค้าเปิดอยู่ยังจ่ายได้จนหมดอายุ ถ้ามีเงินเข้ามาหลังยกเลิก ระบบจะไม่ผูกให้อัตโนมัติ'),
        request: `POST ${base}/v1/payments/${id}/cancel\n${headers}`,
        response: json({ ok: true, data: payment({ status: 'cancelled', qr_string: null }) }),
      },
      {
        method: 'GET', path: '/v1/accounts', title: t('บัญชีรับเงินของร้าน'),
        note: t('ให้ลูกค้าเลือกธนาคารบนเว็บของร้าน: แสดงปุ่มเฉพาะบัญชีที่ ready = true แล้วส่ง id ของบัญชีที่เลือกเป็น account_id ตอนสร้างคำขอ bank = ABA หรือ WOORI'),
        request: `GET ${base}/v1/accounts\n${headers}`,
        response: json({ ok: true, data: [{ id: 1, label: t('สาขาหลัก'), name: 'YOUR SHOP', bank: 'ABA', ready: true }, { id: 2, label: 'Woori', name: 'YOUR SHOP', bank: 'WOORI', ready: true }] }),
      },
      {
        method: 'GET', path: '/v1/ping', title: t('ทดสอบ key และนาฬิกาเครื่อง'),
        request: `GET ${base}/v1/ping\n${headers}`,
        response: json({ ok: true, merchant: { code: 'M7K2Q9XD', name: 'Your shop' }, key: 'mk_...', server_time: 1796000000 }),
      },
    ],
    webhookPaid: `POST https://shop.example.com/aba/webhook\nContent-Type: application/json\nX-Webhook-Id: evt_118_paid_1\nX-Webhook-Timestamp: 1796000172\nX-Webhook-Signature: sha256=...\n\n${json({ id: 'evt_118_paid_1', type: 'payment.paid', created_at: '2026-12-02T03:16:12.000Z', data: { ...paid, transaction } })}`,
    webhookUnlinked: json({ id: 'evt_118_unlinked_2', type: 'payment.unlinked', created_at: '2026-12-02T03:40:00.000Z', data: payment({ status: 'cancelled', qr_string: null }) }),
    node: [
      t('// Node.js 18+ ไม่ต้องติดตั้งอะไรเพิ่ม: ดาวน์โหลด node-client.mjs จากปุ่มด้านบน'),
      "import express from 'express';",
      "import { AbaPayClient } from './node-client.mjs';",
      '',
      'const aba = new AbaPayClient({',
      `  baseUrl: '${base}',`,
      "  keyId: process.env.ABA_PAY_KEY_ID,    // mk_...",
      `  secret: process.env.ABA_PAY_SECRET,   // ${t('sk_... เก็บใน server เท่านั้น')}`,
      '});',
      '',
      t('// 1) ลูกค้ากดชำระเงิน: สร้างคำขอ แล้วพาไปหน้าจ่าย'),
      "const { data: payment } = await aba.createPayment({ amount: '12.50', currency: 'USD', orderRef: 'ORDER-1001' });",
      t('// บันทึก payment.id คู่กับ order แล้ว redirect ไปที่ payment.pay_url'),
      '',
      t('// 2) ถามผล: ตอบทันทีที่จ่าย หรือหลัง 25 วินาที'),
      'const { data: latest } = await aba.getPayment(payment.id, { wait: 25 });',
      `if (latest.status === 'paid') { /* ${t('ยืนยัน order')} */ }`,
      '',
      t('// 3) รับ webhook: ต้องใช้ body ดิบเพื่อตรวจลายเซ็น'),
      'const app = express();',
      "app.post('/aba/webhook', express.raw({ type: 'application/json' }), (req, res) => {",
      '  const event = AbaPayClient.verifyWebhook({',
      '    secret: process.env.ABA_PAY_WEBHOOK_SECRET,',
      '    rawBody: req.body,',
      "    timestamp: req.get('x-webhook-timestamp'),",
      "    signature: req.get('x-webhook-signature'),",
      '  });',
      `  if (event.type === 'payment.paid') { /* ${t('ยืนยัน order event.data.order_ref (ทำครั้งเดียวต่อ event.id)')} */ }`,
      `  if (event.type === 'payment.unlinked') { /* ${t('order กลับเป็นยังไม่จ่าย')} */ }`,
      '  res.sendStatus(200);',
      '});',
    ].join('\n'),
    php: [
      '<?php',
      t('// PHP 7.4+ (ext-curl): ดาวน์โหลด php-client.php จากปุ่มด้านบน'),
      "require __DIR__ . '/php-client.php';",
      '',
      `$aba = new AbaPayClient('${base}', getenv('ABA_PAY_KEY_ID'), getenv('ABA_PAY_SECRET'));`,
      '',
      t('// 1) ลูกค้ากดชำระเงิน: สร้างคำขอ แล้วพาไปหน้าจ่าย'),
      "$r = $aba->createPayment('12.50', 'USD', 'ORDER-1001');",
      t('// บันทึก $r[\'data\'][\'id\'] คู่กับ order แล้ว'),
      "header('Location: ' . $r['data']['pay_url']);",
      '',
      t('// 2) ถามผล: รอได้ถึง 25 วินาที'),
      "$p = $aba->getPayment($r['data']['id'], 25);",
      `if ($p['data']['status'] === 'paid') { /* ${t('ยืนยัน order')} */ }`,
      '',
      t('// 3) รับ webhook (ไฟล์ webhook.php)'),
      "$event = AbaPayClient::verifyWebhook(getenv('ABA_PAY_WEBHOOK_SECRET'), file_get_contents('php://input'),",
      "    $_SERVER['HTTP_X_WEBHOOK_TIMESTAMP'] ?? '', $_SERVER['HTTP_X_WEBHOOK_SIGNATURE'] ?? '');",
      `if ($event['type'] === 'payment.paid') { /* ${t("ยืนยัน order (ครั้งเดียวต่อ $event['id'])")} */ }`,
      `if ($event['type'] === 'payment.unlinked') { /* ${t('order กลับเป็นยังไม่จ่าย')} */ }`,
      'http_response_code(200);',
    ].join('\n'),
    signing: [
      "import crypto from 'node:crypto';",
      '',
      "const secret = process.env.ABA_PAY_SECRET;                 // sk_...",
      `const timestamp = Math.floor(Date.now() / 1000);            // ${t('วินาที')}`,
      `const nonce = crypto.randomBytes(16).toString('hex');      // ${t('ใหม่ทุกคำขอ')}`,
      "const body = JSON.stringify({ amount: '12.50', currency: 'USD' }); // GET = ''",
      "const bodyHash = crypto.createHash('sha256').update(body).digest('hex');",
      'const toSign = `v1:${timestamp}:${nonce}:POST:/v1/payments:${bodyHash}`;',
      "const signature = 'v1=' + crypto.createHmac('sha256', secret).update(toSign).digest('hex');",
      t('// ส่ง header: X-Api-Key, X-Timestamp, X-Nonce, X-Signature (+ Idempotency-Key และ Content-Type: application/json เมื่อสร้างคำขอ)'),
    ].join('\n'),
    worked: [
      'secret      = sk_test_example',
      'timestamp   = 1796000000',
      'nonce       = b7f3c1d2e4a59687',
      'body        = {"amount":"12.50","currency":"USD","order_ref":"ORDER-1001"}',
      'sha256(body)= b5689da420268c0f0d89edee3dc86d52a65a0015dc1b82c2ba0fc93f0b572488',
      'toSign      = v1:1796000000:b7f3c1d2e4a59687:POST:/v1/payments:b5689da420268c0f0d89edee3dc86d52a65a0015dc1b82c2ba0fc93f0b572488',
      'X-Signature = v1=c213999b7b3f7854380acb01b7565aad5e317cfc46ec9bd24486522990110d4a',
    ].join('\n'),
  };
}

const API_ERRORS = [
  ['401', 'missing_signature', tk('ขาด header X-Api-Key, X-Timestamp, X-Nonce หรือ X-Signature')],
  ['401', 'bad_signature', tk('ลายเซ็นไม่ตรง: ตรวจ secret, path ที่รวม query และ body ที่ใช้เซ็นต้องตรงกับที่ส่งจริงทุกตัวอักษร')],
  ['401', 'stale_timestamp', tk('เวลาเครื่องห่างจาก server เกิน 5 นาที: ตั้งเวลาเครื่อง (NTP) ให้ตรง')],
  ['401', 'replayed', tk('X-Nonce นี้ถูกใช้แล้ว: สุ่ม nonce ใหม่ทุกคำขอ')],
  ['401', 'invalid_key', tk('Key ID ไม่ถูกต้องหรือถูกยกเลิกแล้ว')],
  ['403', 'ip_not_allowed', tk('IP ของ server ไม่อยู่ในรายการที่อนุญาตของ key: แจ้งผู้ดูแลแพลตฟอร์ม')],
  ['403', 'merchant_suspended', tk('ร้านถูกระงับการใช้งาน')],
  ['429', 'rate_limited', tk('เกิน 300 คำขอต่อนาทีต่อ key: ใช้ wait แทนการถามถี่ๆ')],
  ['400', 'idempotency_key_required', tk('POST /v1/payments ต้องมี header Idempotency-Key')],
  ['422', 'idempotency_key_reused', tk('ใช้ Idempotency-Key เดิมกับข้อมูลที่ต่างกัน')],
  ['400', 'invalid_request', tk('ข้อมูลไม่ถูกต้อง ดูรายละเอียดใน message')],
  ['409', 'order_ref_in_use', tk('order นี้มีคำขอที่ยังจ่ายได้แต่ยอดต่างกัน: ใช้ order_ref ใหม่ หรือไม่ส่ง order_ref')],
  ['409', 'no_active_account', tk('ยังไม่มีบัญชีที่พร้อมรับเงิน')],
  ['409', 'account_not_ready', tk('บัญชีนี้ยังไม่พร้อม (ยังไม่ผูกกลุ่ม Telegram หรือยังไม่เชื่อมแจ้งเตือนธนาคาร)')],
  ['429', 'too_many_pending', tk('ลูกค้าคนนี้มีคำขอที่ยังไม่จ่ายมากเกินไป')],
  ['404', 'not_found', tk('ไม่พบคำขอชำระเงิน')],
];

/** Shop staff see the webhook settings; only the superadmin changes the URL or the secret. */
function webhookView(ctx, data) {
  const result = h('span', { class: 'small' });
  const test = h('button', { class: 'btn sm', type: 'button' }, t('ส่ง event ทดสอบ'));
  test.addEventListener('click', async () => {
    busy(test, true);
    try {
      const { data: r } = await api(`${ctx.base}/webhook/test`, { method: 'POST' });
      result.replaceChildren(r.ok ? badge([t('เว็บไซต์ตอบ HTTP {status}', { status: r.status }), 'b-ok']) : badge([r.error ?? t('ส่งไม่สำเร็จ'), 'b-err']));
    } catch (err) {
      fail(err);
    } finally {
      busy(test, false);
    }
  });
  return h('div', { class: 'stack' },
    h('dl', { class: 'kv' },
      h('dt', { text: t('URL ที่รับแจ้ง') }), h('dd', { class: 'mono', text: data.url ?? t('ยังไม่ได้ตั้ง') }),
      h('dt', { text: 'Secret' }), h('dd', null, badge(data.secret_set ? [t('ตั้งแล้ว (ได้รับจากผู้ดูแลแพลตฟอร์ม)'), 'b-ok'] : [t('ยังไม่ได้ตั้ง'), 'b-wait']))),
    data.url && data.secret_set ? h('div', { class: 'actions' }, test, result) : null,
    h('p', { class: 'note', text: t('ต้องการตั้งหรือเปลี่ยน URL และ secret ของ webhook ติดต่อผู้ดูแลแพลตฟอร์ม') }));
}

function developersPage(ctx) {
  const keysSlot = h('div');
  const hookSlot = h('div');
  const base = location.origin;
  const issuer = isSuper(); // API keys, webhook URL and secrets are issued by the superadmin only
  const ex = apiExamples(base);
  const keyBtn = issuer ? h('button', { class: 'btn primary', type: 'button', on: { click: () => createKeyDialog(ctx, loadKeys) } }, t('สร้าง API key')) : null;
  const revoke = async (k) => {
    if (!(await confirmDialog(t('ยกเลิก key "{name}" ({key_id})? เว็บไซต์ที่ใช้ key นี้จะเรียก API ไม่ได้ทันที ยกเลิกแล้วเปิดกลับไม่ได้', { name: k.name, key_id: k.key_id }), { title: t('ยกเลิก API key'), confirm: t('ยกเลิก key'), danger: true }))) return;
    try {
      await api(`${ctx.base}/api-keys/${k.id}/revoke`, { method: 'POST' });
      toast(t('ยกเลิก key แล้ว'));
      loadKeys();
    } catch (err) {
      fail(err);
    }
  };
  const loadKeys = () => fill(keysSlot, () => api(`${ctx.base}/api-keys`), ({ data }) => {
    if (!data.length) {
      return empty(t('ยังไม่มี API key'), issuer ? t('สร้าง key แล้วส่ง Key ID และ secret ให้ร้านทางช่องทางที่ปลอดภัย') : t('ติดต่อผู้ดูแลแพลตฟอร์มเพื่อขอ Key ID และ secret'));
    }
    return h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
      h('thead', null, h('tr', null, [t('ชื่อ'), 'Key ID', t('IP ที่อนุญาต'), t('ใช้ล่าสุด'), t('สถานะ'), ''].map((label) => h('th', { text: label })))),
      h('tbody', null, data.map((k) => h('tr', null,
        h('td', { text: k.name }),
        h('td', null, h('span', { class: 'mono', text: k.key_id }), ' ', h('button', { class: 'btn sm quiet', type: 'button', on: { click: () => copy(k.key_id) } }, t('คัดลอก'))),
        h('td', { class: 'mono small', text: k.ip_allowlist.length ? k.ip_allowlist.join(', ') : t('ทุก IP') }),
        h('td', null, h('div', { class: 'nowrap', text: whenFull(k.last_used_at) }), k.last_used_ip ? h('div', { class: 'mono muted small', text: k.last_used_ip }) : null),
        h('td', null, badge(k.status === 'active' ? [t('ใช้งาน'), 'b-ok'] : [t('ยกเลิกแล้ว'), ''])),
        h('td', null, k.status === 'active' ? h('div', { class: 'actions' },
          issuer ? h('button', { class: 'btn sm', type: 'button', on: { click: () => editKeyDialog(ctx, k, loadKeys) } }, t('แก้ไข')) : null,
          h('button', { class: 'btn sm danger', type: 'button', on: { click: () => revoke(k) } }, t('ยกเลิก@@revoke'))) : null))))));
  });
  const loadHook = () => fill(hookSlot, () => api(`${ctx.base}/webhook`), ({ data }) => (issuer ? webhookForm(ctx, data, loadHook) : webhookView(ctx, data)));

  const steps = h('ol', { class: 'steps-list' },
    h('li', null, h('strong', { text: t('รับ Key ID และ secret จากผู้ดูแลแพลตฟอร์ม') }),
      h('span', { text: t('Key ID ขึ้นต้นด้วย mk_ และ secret ขึ้นต้นด้วย sk_ เก็บ secret ไว้ฝั่ง server เท่านั้น ห้ามใส่ในหน้าเว็บหรือแอปมือถือ') })),
    h('li', null, h('strong', { text: t('ลูกค้ากดชำระเงิน: เรียก POST /v1/payments') }),
      h('span', { text: t('แล้วพาลูกค้าไปที่ pay_url หรือแสดงรูป qr_image_url ในหน้าของคุณ') })),
    h('li', null, h('strong', { text: t('รู้ผลทันที') }),
      h('span', { text: t('จาก webhook payment.paid หรือถามสถานะด้วย GET /v1/payments/{id}?wait=25') })),
    h('li', null, h('strong', { text: t('ยืนยัน order เมื่อ status เป็น paid เท่านั้น') }),
      h('span', { text: t('ลูกค้าต้องโอนยอด pay_amount ซึ่งระบบปรับไม่กี่เซ็นต์ให้ไม่ซ้ำกับ order อื่น เพื่อจับคู่เงินเข้ากับ order ได้อัตโนมัติ') })));
  const facts = h('dl', { class: 'kv' },
    h('dt', { text: 'Base URL' }), h('dd', null, h('span', { class: 'mono', text: base }), ' ', h('button', { class: 'btn sm quiet', type: 'button', on: { click: () => copy(base) } }, t('คัดลอก'))),
    h('dt', { text: t('ทุกคำขอต้องมี') }), h('dd', { class: 'mono small', text: t('X-Api-Key, X-Timestamp, X-Nonce, X-Signature (วิธีเซ็นอยู่ด้านล่าง)') }),
    h('dt', { text: t('รูปแบบข้อมูล') }), h('dd', { text: t('JSON ทั้งขาเข้าและขาออก ยอดเงินเป็นข้อความ เช่น "12.50" สกุลเงิน USD หรือ KHR') }));
  const downloads = h('div', { class: 'actions' },
    h('a', { class: 'btn sm', href: '/admin/examples/node-client.mjs', download: 'node-client.mjs' }, t('ดาวน์โหลด Node.js')),
    h('a', { class: 'btn sm', href: '/admin/examples/php-client.php', download: 'php-client.php' }, t('ดาวน์โหลด PHP')));
  const endpoint = (e) => h('details', { class: 'endpoint' },
    h('summary', null, h('span', { class: `verb ${e.method.toLowerCase()}`, text: e.method }), h('code', { class: 'mono', text: e.path }), h('span', { class: 'ep-title', text: e.title })),
    h('div', { class: 'stack ep-body' },
      e.note ? h('p', { class: 'note', text: e.note }) : null,
      h('div', { class: 'ep-label', text: t('ตัวอย่างคำขอ') }), codeBlock(e.request),
      h('div', { class: 'ep-label', text: t('ตัวอย่างผลตอบกลับ (HTTP {v})', { v: e.status ?? 200 }) }), codeBlock(e.response)));

  renderShell(ctx, pageFrame({ title: t('เชื่อมต่อเว็บไซต์'), en: 'API & webhook', crumb: crumbFor(ctx) },
    section({ title: t('เริ่มต้นใน 4 ขั้น'), en: 'How it works' }, h('div', { class: 'split' }, steps, facts)),
    can('api_keys.manage') ? section({ title: 'API keys', flush: true, aside: keyBtn }, keysSlot) : null,
    can('webhooks.manage') ? section({ title: 'Webhook', sub: t('แจ้งเว็บไซต์เมื่อชำระแล้ว') }, hookSlot) : null,
    section({ title: t('ตัวอย่างโค้ด'), en: 'Code', aside: downloads },
      codeTabs([{ label: 'Node.js', code: ex.node }, { label: 'PHP', code: ex.php }])),
    section({ title: t('API ทีละคำสั่ง'), en: 'Reference' },
      h('p', { class: 'note', text: t('กดที่แต่ละคำสั่งเพื่อดูตัวอย่างคำขอและผลตอบกลับ ผลตอบกลับมี ok: true เสมอเมื่อสำเร็จ') }),
      h('div', { class: 'endpoints' }, ex.endpoints.map(endpoint))),
    section({ title: t('Webhook ที่ระบบส่งไปที่เว็บไซต์'), en: 'Events' },
      h('div', { class: 'stack' },
        h('p', { class: 'note', text: t('ระบบส่ง POST เมื่อ order ถูกชำระ (payment.paid) และเมื่อพนักงานร้านยกเลิกการผูกที่ผิด (payment.unlinked) เว็บไซต์ต้องตอบ HTTP 2xx ภายใน 10 วินาที ถ้าไม่ตอบระบบส่งซ้ำ (5 วินาที ไปจนถึง 8 ชั่วโมง) ใช้ X-Webhook-Id กันทำงานซ้ำ') }),
        h('p', { class: 'note', text: t('ตรวจทุกครั้ง: X-Webhook-Signature ต้องเท่ากับ "sha256=" + HMAC_SHA256(webhook secret, X-Webhook-Timestamp + "." + body ดิบ) ไลบรารีตัวอย่างมี verifyWebhook ให้แล้ว') }),
        h('div', { class: 'ep-label', text: 'payment.paid' }), codeBlock(ex.webhookPaid),
        h('div', { class: 'ep-label', text: t('payment.unlinked (order กลับเป็นยังไม่จ่าย สร้างคำขอใหม่ด้วย order_ref เดิมได้)') }), codeBlock(ex.webhookUnlinked))),
    section({ title: t('การเซ็นคำขอ'), sub: t('ถ้าไม่ใช้ไลบรารีตัวอย่าง') },
      h('div', { class: 'stack' },
        h('p', { class: 'note', text: t('X-Signature = "v1=" + hex(HMAC_SHA256(secret, "v1:" + timestamp + ":" + nonce + ":" + METHOD + ":" + path พร้อม query + ":" + sha256_hex(body))) โดย body ของ GET คือข้อความว่าง ใช้ nonce ใหม่ทุกคำขอ และเวลาต้องห่างจาก server ไม่เกิน 5 นาที') }),
        codeBlock(ex.signing),
        h('div', { class: 'ep-label', text: t('ตัวอย่างค่าจริง (ใช้ตรวจว่าโค้ดของคุณเซ็นถูก)') }), codeBlock(ex.worked))),
    section({ title: t('รหัสข้อผิดพลาด'), en: 'Errors', flush: true },
      h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
        h('thead', null, h('tr', null, ['HTTP', 'error', t('ความหมายและวิธีแก้')].map((label) => h('th', { text: label })))),
        h('tbody', null, API_ERRORS.map(([code, err, desc]) => h('tr', null, h('td', { class: 'mono', text: code }), h('td', { class: 'mono', text: err }), h('td', { text: t(desc) })))))),
      h('div', { class: 'ep-pad' }, h('div', { class: 'ep-label', text: t('รูปแบบเมื่อผิดพลาด') }), codeBlock(json({ ok: false, error: 'bad_signature', message: 'signature does not match' }))))));
  if (can('api_keys.manage')) loadKeys();
  if (can('webhooks.manage')) loadHook();
}

function createKeyDialog(ctx, onDone) {
  const form = h('form', { class: 'form', novalidate: true },
    field(t('ชื่อ key'), input({ name: 'name', required: true, maxlength: 100, placeholder: t('เช่น เว็บไซต์หลัก') })),
    field(t('IP ของ server เว็บไซต์ (แนะนำ)'), h('textarea', { class: 'inp', name: 'ip', rows: 2, placeholder: '203.0.113.10, 203.0.113.0/24' }),
      t('เว้นว่าง = ใช้ได้จากทุก IP ถ้าใส่ ระบบจะปฏิเสธคำขอจาก IP อื่นแม้ key จะรั่ว')),
    formMsg(),
    h('div', { class: 'modal-foot' }, h('button', { class: 'btn primary', type: 'submit' }, t('สร้าง key'))));
  const m = modal({ title: t('สร้าง API key'), content: form });
  onSubmit(form, async (fd) => {
    const ips = String(fd.get('ip') ?? '').split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
    const r = await api(`${ctx.base}/api-keys`, { method: 'POST', body: { name: fd.get('name'), ip_allowlist: ips } });
    m.close();
    onDone();
    revealDialog({
      title: t('สร้าง API key แล้ว'),
      intro: t('ใส่ทั้งสามค่าในการตั้งค่าของเว็บไซต์ (ฝั่ง server) secret แสดงครั้งเดียว ถ้าทำหายให้สร้าง key ใหม่แล้วยกเลิก key เดิม'),
      items: [{ label: 'API URL (baseUrl)', value: location.origin }, { label: 'Key ID (X-Api-Key)', value: r.data.key_id }, { label: 'Secret', value: r.secret }],
    });
  });
}

function webhookForm(ctx, data, reload) {
  const url = input({ name: 'url', type: 'url', value: data.url ?? '', placeholder: 'https://shop.example.com/aba/webhook', maxlength: 500 });
  const result = h('div');
  const form = h('form', { class: 'form', novalidate: true },
    field(t('URL ที่รับแจ้ง'), url, t('ระบบส่ง POST เมื่อ order ถูกชำระ (payment.paid) และเมื่อพนักงานยกเลิกการผูกที่ผิด (payment.unlinked) ส่งซ้ำอัตโนมัติถ้าเว็บไซต์ไม่ตอบ 2xx')),
    formMsg(),
    h('div', { class: 'actions' }, h('button', { class: 'btn primary', type: 'submit' }, t('บันทึก URL'))));
  onSubmit(form, async (fd) => {
    await api(`${ctx.base}/webhook`, { method: 'PUT', body: { url: String(fd.get('url')).trim() || null } });
    toast(t('บันทึกแล้ว'));
    reload();
  });
  const rotate = h('button', {
    class: 'btn', type: 'button',
    on: {
      click: async (e) => {
        if (data.secret_set && !(await confirmDialog(t('สร้าง secret ใหม่? secret เดิมจะใช้ตรวจ webhook ไม่ได้ทันที ต้องอัปเดตในเว็บไซต์ด้วย'), { title: t('สร้าง webhook secret ใหม่'), confirm: t('สร้างใหม่'), danger: true }))) return;
        busy(e.currentTarget, true);
        try {
          const r = await api(`${ctx.base}/webhook/rotate`, { method: 'POST' });
          revealDialog({ title: 'Webhook secret', intro: t('ใช้ตรวจ header X-Webhook-Signature ในเว็บไซต์'), items: [{ label: 'Secret', value: r.secret }] });
          reload();
        } catch (err) {
          fail(err);
        } finally {
          busy(e.currentTarget, false);
        }
      },
    },
  }, data.secret_set ? t('สร้าง secret ใหม่') : t('สร้าง secret'));
  const test = h('button', {
    class: 'btn', type: 'button', disabled: !(data.url && data.secret_set),
    on: {
      click: async (e) => {
        busy(e.currentTarget, true);
        try {
          const r = await api(`${ctx.base}/webhook/test`, { method: 'POST' });
          result.replaceChildren(h('p', { class: `callout ${r.data.ok ? 'ok' : 'err'}`, text: r.data.ok ? t('ส่งสำเร็จ (HTTP {status})', { status: r.data.status }) : t('ส่งไม่สำเร็จ: {error}', { error: r.data.error }) }));
        } catch (err) {
          fail(err);
        } finally {
          busy(e.currentTarget, false);
        }
      },
    },
  }, t('ส่งทดสอบ'));
  return h('div', { class: 'stack' }, form,
    h('dl', { class: 'kv' }, h('dt', { text: 'Secret' }), h('dd', null, badge(data.secret_set ? [t('ตั้งแล้ว'), 'b-ok'] : [t('ยังไม่ตั้ง'), 'b-wait']))),
    h('div', { class: 'actions' }, rotate, test), result,
    h('p', { class: 'note small', text: t('ตรวจทุกครั้ง: HMAC_SHA256(secret, X-Webhook-Timestamp + "." + raw body) ต้องตรงกับ X-Webhook-Signature (sha256=…) และใช้ X-Webhook-Id กันประมวลผลซ้ำ') }));
}

// ----- team -----

function permissionPicker(selected = [], { disabledAll = false } = {}) {
  const mine = new Set(S.me.user.permissions);
  return h('div', { class: 'checks' }, Object.entries(S.meta.permissions).map(([key, label]) => h('label', { class: 'check' },
    h('input', { type: 'checkbox', name: 'perm', value: key, checked: selected.includes(key), disabled: disabledAll || (!isSuper() && !mine.has(key)) }),
    h('span', { text: t(label) }))));
}

/** Roles the editor may hand out (owners: owner-like only; others: within the editor's rights). */
function roleSelect(value) {
  const mine = new Set(S.me.user.permissions);
  const all = Object.entries(S.meta.roles);
  const allowed = all.filter(([key, r]) => {
    if (isSuper()) return true;
    if (key === 'owner') return ownerLike();
    return key === 'custom' || r.permissions.every((p) => mine.has(p));
  });
  const limited = allowed.length < all.length;
  // the user's current role stays shown (and unchanged, so it is not sent) even if the editor could not give it
  if (value && S.meta.roles[value] && !allowed.some(([key]) => key === value)) allowed.unshift([value, S.meta.roles[value]]);
  const sel = h('select', { class: 'inp', name: 'role', required: true }, allowed.map(([key, r]) => h('option', { value: key, text: t(r.label), selected: key === value })));
  return { sel, limited };
}

function roleFields(initialRole, initialPerms) {
  const { sel, limited } = roleSelect(initialRole);
  const note = limited ? h('p', { class: 'small muted', text: t('ให้ได้เฉพาะบทบาทที่อยู่ในสิทธิ์ของคุณ บทบาทที่ต้องใช้สิทธิ์ที่คุณไม่มีจึงไม่อยู่ในรายการ') }) : null;
  const hint = h('div', { class: 'small muted' });
  const picker = h('div');
  const sync = () => {
    const role = sel.value;
    if (role === 'custom') {
      hint.textContent = t('เลือกสิทธิ์ที่ต้องการ (ให้ได้เฉพาะสิทธิ์ที่คุณมี)');
      picker.replaceChildren(permissionPicker(initialPerms));
    } else {
      hint.textContent = '';
      picker.replaceChildren(permissionPicker(S.meta.roles[role]?.permissions ?? [], { disabledAll: true }));
    }
  };
  sel.addEventListener('change', sync);
  sync();
  return { el: h('div', { class: 'stack' }, field(t('บทบาท'), sel), note, hint, picker), sel };
}

function teamPage(ctx) {
  const slot = h('div');
  const manage = can('users.manage');
  const addBtn = manage ? h('button', { class: 'btn primary', type: 'button', on: { click: () => userDialog(ctx, null, load) } }, t('เพิ่มพนักงาน')) : null;
  const load = () => fill(slot, () => api(`${ctx.base}/users`), ({ data }) => {
    if (!data.length) return empty(t('ยังไม่มีผู้ใช้'));
    return h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
      h('thead', null, h('tr', null, [t('ชื่อ'), t('บทบาท'), '2FA', t('สถานะ'), t('เข้าระบบล่าสุด'), ''].map((label) => h('th', { text: label })))),
      h('tbody', null, data.map((u) => h('tr', null,
        h('td', null, h('div', { text: u.name }), h('div', { class: 'muted small', text: u.email })),
        h('td', { text: roleLabel(u.role) }),
        h('td', null, badge(u.totp_enabled ? [t('เปิด'), 'b-ok'] : [t('ปิด'), ''])),
        h('td', null, badge(u.status === 'active' ? (u.must_change_password ? [t('รอเปลี่ยนรหัสผ่าน'), 'b-wait'] : [t('ใช้งาน'), 'b-ok']) : [t('ปิดใช้งาน@@status'), 'b-err'])),
        h('td', { class: 'nowrap', text: whenFull(u.last_login_at) }),
        h('td', null, manage && u.id !== S.me.user.id && mayManage(u) ? h('div', { class: 'actions' },
          h('button', { class: 'btn sm', type: 'button', on: { click: () => userDialog(ctx, u, load) } }, t('แก้ไข')),
          h('button', { class: 'btn sm', type: 'button', on: { click: () => resetPassword(ctx, u) } }, t('รีเซ็ตรหัสผ่าน')),
          u.totp_enabled ? h('button', { class: 'btn sm', type: 'button', on: { click: () => resetTwoFactor(ctx, u, load) } }, t('รีเซ็ต 2FA')) : null)
          : u.id === S.me.user.id ? h('span', { class: 'muted small', text: t('คุณ') }) : null))))));
  });
  // the superadmin: the platform's people who see this shop, and why
  const access = isSuper() ? h('div') : null;
  renderShell(ctx, pageFrame({ title: t('พนักงานและสิทธิ์'), en: 'Team', crumb: crumbFor(ctx), actions: addBtn },
    h('p', { class: 'note', text: t('ทุกคนใช้บัญชีของตัวเอง ระบบบันทึกว่าใครทำอะไรในหน้า "บันทึก (log)" ปิดบัญชีเมื่อพนักงานลาออกเพื่อออกจากระบบทุกเครื่องทันที') }),
    section({ flush: true }, slot),
    access ? section({ title: t('ทีมงานแพลตฟอร์มที่เห็นร้านนี้'), en: 'Platform access', flush: true }, access) : null));
  load();
  if (access) fill(access, async () => [(await api(`${ctx.base}/access`)).data, await loadGroups().catch(() => [])], ([rows, groups]) => accessTable(rows, groups));
}

/** Who on the platform sees a shop (superadmin): why, and what they can do there. */
function accessTable(rows, groups) {
  const groupName = new Map(groups.map((g) => [g.id, g.name]));
  const why = (r) => (r.via === 'shop' ? t('เลือกร้านนี้') : r.via === 'group' ? t('กลุ่ม {v}', { v: groupName.get(r.group_id) ?? `#${r.group_id}` }) : t('ทุกร้าน'));
  const does = (r) => [r.opens_shop ? (r.edits_shop ? t('เปิดและแก้ไขในร้าน') : t('เปิดดูในร้าน')) : null,
    r.reports ? t('ยอดในหน้ารวม') : null, r.logs ? 'log' : null].filter(Boolean).join(' · ') || '—';
  return h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
    h('thead', null, h('tr', null, [t('ชื่อ'), t('บทบาท'), t('เห็นเพราะ'), t('ทำได้'), t('สถานะ')].map((label) => h('th', { text: label })))),
    h('tbody', null, rows.map((r) => h('tr', null,
      h('td', null, h('div', { text: r.name }), h('div', { class: 'muted small', text: r.email })),
      h('td', { text: r.superadmin ? 'Superadmin' : staffRoleText({ role: r.role, custom_permissions: null }) }),
      h('td', { text: why(r) }),
      h('td', { text: does(r) }),
      h('td', null, badge(r.status === 'active' ? [t('ใช้งาน'), 'b-ok'] : [t('ปิดใช้งาน@@status'), 'b-err'])))))));
}

function userDialog(ctx, user, onDone, { role: presetRole = 'viewer' } = {}) {
  const editing = Boolean(user);
  const role = roleFields(user?.role ?? presetRole, user?.custom_permissions ?? []);
  const form = h('form', { class: 'form', novalidate: true },
    field(t('อีเมล'), input({ name: 'email', type: 'email', required: true, value: user?.email ?? '' }),
      editing ? t('เปลี่ยนอีเมลแล้วผู้ใช้จะออกจากระบบทุกเครื่อง และต้องใช้อีเมลใหม่เข้าระบบ') : null),
    field(t('ชื่อ'), input({ name: 'name', value: user?.name ?? '', required: true, maxlength: 150 })),
    role.el,
    editing ? field(t('สถานะ'), h('select', { class: 'inp', name: 'status' },
      h('option', { value: 'active', text: t('ใช้งาน'), selected: user.status === 'active' }),
      h('option', { value: 'disabled', text: t('ปิดใช้งาน (ออกจากระบบทุกเครื่องทันที)'), selected: user.status !== 'active' }))) : null,
    formMsg(),
    h('div', { class: 'modal-foot' }, h('button', { class: 'btn primary', type: 'submit' }, editing ? t('บันทึก') : t('เพิ่มพนักงาน'))));
  const m = modal({ title: editing ? t('แก้ไข {name}', { name: user.name }) : presetRole === 'owner' ? t('เพิ่มเจ้าของร้าน') : t('เพิ่มพนักงาน'), content: form });
  onSubmit(form, async (fd) => {
    const body = { name: fd.get('name'), role: fd.get('role') };
    if (body.role === 'custom') body.permissions = fd.getAll('perm');
    if (editing) {
      // only send what changed: a role change signs the user out everywhere
      const samePerms = JSON.stringify([...(body.permissions ?? [])].sort()) === JSON.stringify([...(user.custom_permissions ?? [])].sort());
      if (body.role === user.role && (body.role !== 'custom' || samePerms)) {
        delete body.role;
        delete body.permissions;
      }
      if (fd.get('status') !== user.status) body.status = fd.get('status');
      const email = String(fd.get('email') ?? '').trim().toLowerCase();
      if (email && email !== user.email) body.email = email;
      await api(`${ctx.base}/users/${user.id}`, { method: 'PATCH', body });
      m.close();
      toast(t('บันทึกแล้ว'));
      onDone();
      return;
    }
    body.email = fd.get('email');
    const r = await api(`${ctx.base}/users`, { method: 'POST', body });
    m.close();
    onDone();
    revealDialog({
      title: t('เพิ่ม {name} แล้ว', { name: r.data.name }),
      intro: t('ส่งข้อมูลนี้ให้พนักงานโดยตรง รหัสผ่านใช้ได้ครั้งเดียวและต้องเปลี่ยนตอนเข้าครั้งแรก'),
      items: [{ label: t('หน้าเข้าสู่ระบบ'), value: `${location.origin}/admin` }, { label: t('อีเมล'), value: r.data.email }, { label: t('รหัสผ่านชั่วคราว'), value: r.temporary_password }],
    });
  });
}

async function resetPassword(ctx, u) {
  if (!(await confirmDialog(t('รีเซ็ตรหัสผ่านของ {name}? ระบบจะออกจากระบบทุกเครื่องของผู้ใช้นี้ และสร้างรหัสผ่านชั่วคราวใหม่', { name: u.name }), { title: t('รีเซ็ตรหัสผ่าน'), confirm: t('รีเซ็ต') }))) return;
  try {
    const r = await api(`${ctx.base}/users/${u.id}/reset-password`, { method: 'POST' });
    revealDialog({ title: t('รหัสผ่านชั่วคราว'), intro: t('ส่งให้ {name} โดยตรง ใช้ได้ครั้งเดียว', { name: u.name }), items: signInItems(u.email, r.temporary_password) });
  } catch (err) {
    fail(err);
  }
}

async function resetTwoFactor(ctx, u, onDone) {
  const why = await reasonDialog({
    title: t('รีเซ็ต 2FA ของ {name}', { name: u.name }),
    intro: t('ใช้เมื่อผู้ใช้ทำมือถือหายหรือเปลี่ยนเครื่อง ผู้ใช้จะออกจากระบบทุกเครื่อง เข้าระบบได้ด้วยรหัสผ่าน แล้วควรตั้ง 2FA ใหม่ทันที'),
    confirm: t('รีเซ็ต 2FA'), danger: true, optional: true,
  });
  if (why == null) return;
  try {
    await api(`${ctx.base}/users/${u.id}/reset-2fa`, { method: 'POST', body: why ? { reason: why } : {} });
    toast(t('รีเซ็ต 2FA ของ {name} แล้ว', { name: u.name }));
    onDone?.();
  } catch (err) {
    fail(err);
  }
}

// ---------- boot ----------

async function boot() {
  try {
    const me = await api('/me', { quiet: true });
    S.me = me;
    S.csrf = me.csrf;
    S.features = me.features ?? {};
    if (me.user.must_change_password) return renderForcePassword();
    if ((me.user.is_superadmin || me.user.kind === 'platform') && !me.user.totp_enabled) return renderForceMfa();
    S.meta = await api('/meta');
    if (isPlatformSide()) {
      await Promise.all([
        loadMerchants().catch(() => {}),
        can('platform.overview.view') ? api('/global/summary').then((r) => { S.platform = r.data; }).catch(() => {}) : null,
      ]);
    }
    S.authScreen = null;
    return route();
  } catch (err) {
    if (err.code === 'mfa_required') return renderTotp();
    if (err.code === 'unauthorized') return renderLogin();
    if (takeOverForAuth(err)) return undefined;
    $root.replaceChildren(h('main', { class: 'auth' }, h('div', { class: 'auth-card' }, h('h1', t('เปิดระบบไม่สำเร็จ')), h('p', { class: 'note', text: err.message }),
      h('button', { class: 'btn primary', type: 'button', on: { click: boot } }, t('ลองใหม่')))));
  }
  return undefined;
}

startLanguage().then(boot);
