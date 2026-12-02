// Payments console (single page, no dependencies). Every piece of data is inserted with textContent;
// the server enforces every permission again, the UI only hides what a user cannot do.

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
const safeHref = (url) => (/^(https?:\/\/|\/|#)/i.test(String(url ?? '')) ? String(url) : '#');

// ---------- formatting ----------

const dtf = (opts) => new Intl.DateTimeFormat('th-TH-u-ca-gregory', { timeZone: TZ, ...opts });
const F = {
  time: dtf({ hour: '2-digit', minute: '2-digit' }),
  dayMonth: dtf({ day: 'numeric', month: 'short' }),
  full: dtf({ day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }),
  dayKey: new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }),
  dayUtc: new Intl.DateTimeFormat('th-TH-u-ca-gregory', { timeZone: 'UTC', day: 'numeric', month: 'short' }),
  dayLong: new Intl.DateTimeFormat('th-TH-u-ca-gregory', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }),
  month: new Intl.DateTimeFormat('th-TH-u-ca-gregory', { timeZone: 'UTC', month: 'short', year: 'numeric' }),
};
const todayKey = () => F.dayKey.format(new Date());
const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const dayLabel = (day) => F.dayUtc.format(new Date(`${day}T12:00:00Z`));
function when(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  return F.dayKey.format(d) === todayKey() ? F.time.format(d) : `${F.dayMonth.format(d)} ${F.time.format(d)}`;
}
const whenFull = (iso) => (iso ? F.full.format(new Date(iso)) : '-');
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

const S = {
  me: null, csrf: null, meta: null, features: {}, merchants: null, merchantCache: new Map(), platform: null,
  range: { preset: '30d', from: null, to: null },
  sound: localStorage.getItem('console.sound') !== 'off',
};
const isSuper = () => Boolean(S.me?.user?.is_superadmin);
/** The superadmin or a platform staff member (their menus follow their platform rights). */
const isPlatformSide = () => Boolean(S.me?.user?.is_superadmin || S.me?.user?.kind === 'platform');
const can = (perm) => Boolean(S.me?.user?.permissions?.includes(perm));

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
    throw new ApiError(0, 'network', 'เชื่อมต่อเซิร์ฟเวอร์ไม่ได้ ตรวจอินเทอร์เน็ตแล้วลองใหม่');
  }
  const data = await res.json().catch(() => ({}));
  if (res.ok) return data;
  const err = new ApiError(res.status, data.error ?? 'error', data.message ?? `เกิดข้อผิดพลาด (HTTP ${res.status})`, data.data);
  if (!quiet && takeOverForAuth(err)) err.handled = true;
  throw err;
}

/** Session problems anywhere in the app go straight to the matching sign-in step. */
function takeOverForAuth(err) {
  switch (err.code) {
    case 'unauthorized':
      S.me = null;
      renderLogin('หมดเวลาการใช้งาน กรุณาเข้าสู่ระบบอีกครั้ง');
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
  if (!err?.handled) toast(err?.message ?? 'เกิดข้อผิดพลาด', { error: true });
};
function busy(btn, on) {
  if (!btn) return;
  btn.disabled = on;
  btn.setAttribute('aria-busy', on ? 'true' : 'false');
}
async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('คัดลอกแล้ว');
  } catch {
    toast('คัดลอกไม่ได้ ให้เลือกข้อความแล้วคัดลอกเอง', { error: true });
  }
}

let audioCtx = null;
function chime() {
  if (!S.sound) return;
  try {
    audioCtx ??= new AudioContext();
    const t = audioCtx.currentTime;
    for (const [i, f] of [880, 1318.5].entries()) {
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      o.type = 'sine';
      o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t + i * 0.12);
      g.gain.exponentialRampToValueAtTime(0.12, t + i * 0.12 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + i * 0.12 + 0.5);
      o.connect(g).connect(audioCtx.destination);
      o.start(t + i * 0.12);
      o.stop(t + i * 0.12 + 0.55);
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
      dismissable ? h('button', { class: 'btn quiet icon', type: 'button', 'aria-label': 'ปิด', on: { click: close } }, '✕') : null),
    content,
    actions.length ? h('div', { class: 'modal-foot' }, actions) : null));
  document.body.append(dlg);
  dlg.showModal();
  return { dlg, close };
}

function confirmDialog(message, { title = 'ยืนยัน', confirm = 'ยืนยัน', danger = false } = {}) {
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
        h('button', { class: 'btn', type: 'button', on: { click: () => done(false) } }, 'ยกเลิก'),
        h('button', { class: `btn ${danger ? 'danger' : 'primary'}`, type: 'button', on: { click: () => done(true) } }, confirm),
      ],
    });
    m.dlg.addEventListener('close', () => {
      if (!answered) resolve(false);
    });
  });
}

/** Asks why (kept in the log with the person's name). Resolves the trimmed text, or null when cancelled. */
function reasonDialog({ title, intro = null, confirm = 'ยืนยัน', danger = false, optional = false }) {
  return new Promise((resolve) => {
    let answered = false;
    const area = h('textarea', {
      class: 'inp', name: 'reason', rows: 3, maxlength: 500,
      placeholder: optional ? 'ไม่บังคับ' : 'เช่น ลูกค้าส่งหลักฐานการโอนมาแล้ว',
    });
    const msg = formMsg();
    const form = h('form', { class: 'form', novalidate: true },
      intro ? h('p', { class: 'note', text: intro }) : null,
      field(optional ? 'เหตุผล (ไม่บังคับ)' : 'เหตุผล', area, 'บันทึกไว้ใน log พร้อมชื่อคุณ แก้ไขภายหลังไม่ได้'),
      msg,
      h('div', { class: 'modal-foot' },
        h('button', { class: 'btn', type: 'button', on: { click: () => m.close() } }, 'ยกเลิก'),
        h('button', { class: `btn ${danger ? 'danger' : 'primary'}`, type: 'submit' }, confirm)));
    const m = modal({ title, content: form });
    m.dlg.addEventListener('close', () => {
      if (!answered) resolve(null);
    });
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const why = area.value.trim();
      if (!optional && why.length < 3) {
        msg.textContent = 'ใส่เหตุผลอย่างน้อย 3 ตัวอักษร';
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
      h('button', { class: 'btn sm', type: 'button', on: { click: () => copy(value) } }, 'คัดลอก')));
}

/** One-time secrets: shown once, never stored in the browser. */
function revealDialog({ title, intro, items, note }) {
  const m = modal({
    title,
    dismissable: false,
    content: h('div', { class: 'stack' },
      intro ? h('p', { class: 'note', text: intro }) : null,
      items.map((it) => secretBox(it.label, it.value)),
      h('div', { class: 'callout warn', text: note ?? 'ข้อมูลนี้แสดงครั้งเดียว คัดลอกเก็บไว้ในที่ปลอดภัยก่อนปิดหน้าต่าง' })),
    actions: [h('button', { class: 'btn primary', type: 'button', on: { click: () => m.close() } }, 'เก็บไว้แล้ว ปิดหน้าต่าง')],
  });
  return m;
}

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

// ---------- auth screens ----------

function authCard(...content) {
  $root.replaceChildren(h('main', { class: 'auth' }, h('div', { class: 'auth-card' },
    h('div', { class: 'brand' }, h('span', { class: 'mark', 'aria-hidden': 'true' }),
      h('span', { class: 'brand-text' }, h('span', { class: 'brand-name', text: 'Payments Console' }), h('span', { class: 'brand-sub', text: 'ABA KHQR' }))),
    content)));
}

function renderLogin(message = '') {
  const form = h('form', { class: 'form', novalidate: true },
    field('อีเมล', input({ name: 'email', type: 'email', autocomplete: 'username', required: true, autofocus: true })),
    field('รหัสผ่าน', input({ name: 'password', type: 'password', autocomplete: 'current-password', required: true })),
    h('p', { class: 'form-msg', role: 'alert', text: message }),
    h('button', { class: 'btn primary block', type: 'submit' }, 'เข้าสู่ระบบ'));
  onSubmit(form, async (fd) => {
    const r = await api('/login', { method: 'POST', body: { email: fd.get('email'), password: fd.get('password') }, quiet: true });
    if (r.mfa_required) renderTotp();
    else boot();
  });
  authCard(h('h1', 'เข้าสู่ระบบ ', h('span', { class: 'en', text: 'Sign in' })), form);
  form.querySelector('input').focus();
}

async function logout() {
  await api('/logout', { method: 'POST', quiet: true }).catch(() => {});
  S.me = null;
  S.merchants = null;
  S.merchantCache.clear();
  location.hash = '#/';
  renderLogin();
}

function renderTotp() {
  const code = input({ name: 'code', class: 'inp code', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 6, required: true, 'aria-label': 'รหัส 6 หลัก' });
  const form = h('form', { class: 'form', novalidate: true }, code, formMsg(), h('button', { class: 'btn primary block', type: 'submit' }, 'ยืนยัน'));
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
    h('h1', 'ยืนยันตัวตน 2 ขั้นตอน'),
    h('p', { class: 'note', text: 'ใส่รหัส 6 หลักจากแอป Authenticator ในมือถือของคุณ' }),
    form,
    h('button', { class: 'linkbtn', type: 'button', on: { click: logout } }, 'ใช้บัญชีอื่น'));
  code.focus();
}

function passwordForm({ onDone, submitLabel = 'บันทึกรหัสผ่านใหม่' }) {
  const form = h('form', { class: 'form', novalidate: true },
    field('รหัสผ่านปัจจุบัน', input({ name: 'current', type: 'password', autocomplete: 'current-password', required: true })),
    field('รหัสผ่านใหม่', input({ name: 'next', type: 'password', autocomplete: 'new-password', required: true, minlength: 10 }),
      'อย่างน้อย 10 ตัว มีทั้งตัวอักษรและตัวเลข'),
    field('ยืนยันรหัสผ่านใหม่', input({ name: 'again', type: 'password', autocomplete: 'new-password', required: true })),
    formMsg(),
    h('button', { class: 'btn primary', type: 'submit' }, submitLabel));
  onSubmit(form, async (fd) => {
    if (fd.get('next') !== fd.get('again')) throw new Error('รหัสผ่านใหม่ทั้งสองช่องไม่ตรงกัน');
    await api('/me/password', { method: 'POST', body: { current: fd.get('current'), next: fd.get('next') } });
    form.reset();
    onDone();
  });
  return form;
}

function renderForcePassword() {
  authCard(
    h('h1', 'ตั้งรหัสผ่านใหม่'),
    h('p', { class: 'note', text: 'รหัสผ่านที่ได้รับใช้ได้ครั้งเดียว ตั้งรหัสผ่านของคุณเองก่อนเริ่มใช้งาน' }),
    passwordForm({ onDone: () => boot() }),
    h('button', { class: 'linkbtn', type: 'button', on: { click: logout } }, 'ออกจากระบบ'));
}

/** QR + secret + code: used for the forced superadmin setup and from "My account". */
function totpSetup(onDone) {
  const wrap = h('div', { class: 'stack' }, h('p', { class: 'muted', text: 'กำลังสร้างรหัส…' }));
  api('/me/totp/setup', { method: 'POST' }).then(({ secret }) => {
    const code = input({ name: 'code', class: 'inp code', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 6, required: true, 'aria-label': 'รหัส 6 หลัก' });
    const form = h('form', { class: 'form', novalidate: true }, field('รหัส 6 หลักที่แอปแสดง', code), formMsg(),
      h('button', { class: 'btn primary', type: 'submit' }, 'เปิดใช้ 2FA'));
    code.addEventListener('input', () => {
      code.value = code.value.replace(/\D/g, '').slice(0, 6);
    });
    onSubmit(form, async (fd) => {
      await api('/me/totp/enable', { method: 'POST', body: { code: fd.get('code') } });
      toast('เปิดใช้ 2FA แล้ว');
      onDone();
    });
    wrap.replaceChildren(
      h('ol', { class: 'steps' },
        h('li', null, h('div', null, h('span', { class: 'step-title', text: 'ติดตั้งแอป Authenticator' }),
          h('span', { class: 'step-body', text: 'เช่น Google Authenticator, Microsoft Authenticator, 1Password หรือ Authy' }))),
        h('li', null, h('div', null, h('span', { class: 'step-title', text: 'สแกน QR นี้ในแอป' }),
          h('img', { class: 'totp-qr', src: `/admin/api/me/totp/qr.png?t=${Date.now()}`, alt: 'QR สำหรับตั้งค่า 2FA', width: 200, height: 200 }),
          h('span', { class: 'step-body', text: 'สแกนไม่ได้? ใส่รหัสนี้ในแอปแทน:' }),
          secretBox('รหัสตั้งค่า', secret, secret.replace(/(.{4})/g, '$1 ').trim()))),
        h('li', null, h('div', null, h('span', { class: 'step-title', text: 'ใส่รหัส 6 หลักเพื่อยืนยัน' }), form))));
    code.focus();
  }).catch((err) => {
    if (!err.handled) wrap.replaceChildren(h('p', { class: 'callout err', text: err.message }));
  });
  return wrap;
}

function renderForceMfa() {
  authCard(
    h('h1', 'เปิดการยืนยันตัวตน 2 ขั้นตอน'),
    h('p', { class: 'note', text: 'บัญชีผู้ดูแลแพลตฟอร์มต้องใช้รหัสจากแอปในมือถือทุกครั้งที่เข้าสู่ระบบ เพื่อป้องกันกรณีรหัสผ่านรั่ว' }),
    totpSetup(() => boot()),
    h('button', { class: 'linkbtn', type: 'button', on: { click: logout } }, 'ออกจากระบบ'));
}

// ---------- shell + navigation ----------

const MERCHANT_NAV = [
  ['', 'ภาพรวม', ['overview.view']],
  ['/transactions', 'เงินเข้า', ['transactions.view']],
  ['/payments', 'คำขอชำระเงิน', ['payments.view']],
  ['/reports', 'รายงาน', ['reports.view']],
  ['/accounts', 'บัญชี ABA และ Telegram', ['accounts.view']],
  ['/developers', 'เชื่อมต่อเว็บไซต์ (API)', ['api_keys.manage', 'webhooks.manage']],
  ['/team', 'พนักงานและสิทธิ์', ['users.view']],
  ['/logs', 'บันทึก (log)', ['audit.view', 'api_logs.view']],
];
const PLATFORM_NAV = [
  ['/', 'ภาพรวมทั้งระบบ', 'platform.overview.view'],
  ['/report', 'รายงานรวมทุกร้าน', 'platform.reports.view'],
  ['/merchants', 'ร้านค้า', 'platform.merchants.view'],
  ['/users', 'ผู้ใช้ทั้งหมด', 'platform.users.view'],
  ['/unrouted', 'เงินเข้าที่ยังไม่ระบุร้าน', 'platform.unrouted.view'],
  ['/logs', 'บันทึก (log)', 'platform.logs.view'],
  ['/system', 'สถานะระบบ', 'platform.system.view'],
];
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
  const first = PLATFORM_NAV.find(([, , perm]) => can(perm));
  return first ? first[0] : '/account';
}

function navLinks(ctx) {
  const link = (path, label, extra = null) => h('a', { href: `#${path}`, 'aria-current': ctx.path === path ? 'page' : null }, label, extra);
  const groups = [];
  if (isPlatformSide()) {
    const unrouted = S.platform?.unrouted_month ?? 0;
    groups.push(h('nav', { class: 'nav', 'aria-label': 'ทั้งระบบ' },
      h('div', { class: 'nav-title', text: 'ทั้งระบบ' }),
      PLATFORM_NAV.filter(([, , perm]) => can(perm))
        .map(([p, label]) => link(p, label, p === '/unrouted' && unrouted ? h('span', { class: 'count', text: int(unrouted) }) : null))));
    if (canOpenShops() && S.merchants?.length) {
      const sel = h('select', { class: 'inp', 'aria-label': 'เปิดร้านค้า', on: { change: (e) => e.target.value && go(`/m/${e.target.value}`) } },
        h('option', { value: '', text: 'เปิดร้านค้า…' }),
        S.merchants.map((m) => h('option', { value: m.id, text: m.name, selected: ctx.merchant?.id === m.id })));
      groups.push(h('div', { class: 'switcher' }, sel));
    }
  }
  const merchant = ctx.merchant ?? (isPlatformSide() ? null : S.me.merchant);
  if (merchant) {
    const base = `/m/${merchant.id}`;
    groups.push(h('nav', { class: 'nav', 'aria-label': merchant.name },
      isPlatformSide() ? h('div', { class: 'nav-title', text: merchant.name }) : null,
      MERCHANT_NAV.filter(([, , perms]) => perms.some(can)).map(([p, label]) => link(base + p, label))));
  }
  return groups;
}

function sideContent(ctx) {
  const u = S.me.user;
  const brandName = isPlatformSide() ? 'Payments Console' : (S.me.merchant?.name ?? 'ร้านค้า');
  return [
    h('div', { class: 'brand' }, h('span', { class: 'mark', 'aria-hidden': 'true' }),
      h('span', { class: 'brand-text' }, h('span', { class: 'brand-name', text: brandName }),
        h('span', { class: 'brand-sub', text: isSuper() ? 'Superadmin' : roleLabel(u.role) }))),
    navLinks(ctx),
    h('div', { class: 'side-foot' },
      h('div', { class: 'who' }, h('strong', { text: u.name }), h('span', { class: 'muted', text: u.email })),
      h('nav', { class: 'nav', 'aria-label': 'บัญชี' },
        h('a', { href: '#/account', 'aria-current': ctx.path === '/account' ? 'page' : null }, 'บัญชีของฉัน'),
        h('a', { href: '#/', on: { click: (e) => { e.preventDefault(); logout(); } } }, 'ออกจากระบบ'))),
  ];
}

function renderShell(ctx, pageEl) {
  const drawer = h('dialog', { class: 'drawer', 'aria-label': 'เมนู' });
  drawer.addEventListener('click', (e) => {
    if (e.target === drawer || e.target.closest('a')) drawer.close();
  });
  const top = h('header', { class: 'topbar' },
    h('button', { class: 'btn icon', type: 'button', 'aria-label': 'เปิดเมนู', on: { click: () => { drawer.replaceChildren(...sideContent(ctx).flat()); drawer.showModal(); } } }, '☰'),
    h('div', { class: 'brand' }, h('span', { class: 'mark', 'aria-hidden': 'true' }),
      h('span', { class: 'brand-name', text: ctx.merchant?.name ?? S.me.merchant?.name ?? 'Payments Console' })));
  $root.replaceChildren(h('div', { class: 'shell' },
    h('aside', { class: 'side' }, sideContent(ctx)),
    h('div', { class: 'main' }, top, h('main', { id: 'content' }, pageEl)),
    drawer));
  window.scrollTo(0, 0);
}

function pageFrame({ title, en, crumb, actions }, ...content) {
  return h('div', { class: 'page' },
    h('div', { class: 'page-head' },
      h('div', { class: 'titles' },
        crumb ? h('div', { class: 'crumb' }, crumb) : null,
        h('h1', title, en ? h('span', { class: 'en', text: ` ${en}` }) : null)),
      actions ? h('div', { class: 'actions' }, actions) : null),
    content);
}

function section({ title, en, aside, flush = false, id }, ...content) {
  return h('section', { class: `section${flush ? ' flush' : ''}`, id },
    title ? h('div', { class: 'section-head' }, h('h2', title, en ? h('span', { class: 'en', text: ` ${en}` }) : null),
      aside ? h('div', { class: 'aside' }, aside) : null) : null,
    content);
}

const skeleton = (n = 3) => h('div', null, Array.from({ length: n }, () => h('div', { class: 'skel' })));
const empty = (title, text) => h('div', { class: 'empty' }, h('strong', { text: title }), text ? h('span', { text }) : null);
function errorBox(err, retry) {
  return h('div', { class: 'empty' }, h('strong', { text: 'โหลดข้อมูลไม่สำเร็จ' }), h('span', { text: err.message }),
    retry ? h('button', { class: 'btn sm', type: 'button', on: { click: retry } }, 'ลองใหม่') : null);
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
  const raw = decodeURI(location.hash.replace(/^#/, '')) || '/';
  const [path, qs] = raw.split('?');
  return { path: path.replace(/\/+$/, '') || '/', query: new URLSearchParams(qs ?? '') };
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
  if (perms && !perms.some(can)) return go(merchantHome(mid));
  try {
    ctx.merchant = await merchantInfo(mid);
  } catch (err) {
    if (!err.handled) renderShell(ctx, pageFrame({ title: 'ไม่พบร้านค้า' }, errorBox(err)));
    return undefined;
  }
  ctx.mid = mid;
  ctx.base = `/m/${mid}`;
  return fn(ctx);
};

const ROUTES = [
  ['/', (ctx) => (can('platform.overview.view') ? platformOverview(ctx) : go(home()))],
  ['/report', platformPage('platform.reports.view', platformReport)],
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
  ['/m/:mid/reports', merchantPage(['reports.view'], merchantReports)],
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
      const t = setInterval(() => {
        if (document.visibilityState !== 'visible') return;
        backgroundCall = true;
        try {
          fn();
        } finally {
          backgroundCall = false;
        }
      }, ms);
      ac.signal.addEventListener('abort', () => clearInterval(t));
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
  if (!data) throw new Error('ไม่มีร้านค้านี้');
  S.merchantCache.set(mid, { at: Date.now(), data });
  return data;
}

async function loadMerchants(force = false) {
  if (!isPlatformSide()) return [];
  if (!S.merchants || force) S.merchants = (await api('/merchants')).data;
  return S.merchants;
}

// ---------- shared pieces ----------

const roleLabel = (role) => (role === 'superadmin' ? 'Superadmin' : S.meta?.roles?.[role]?.label ?? S.meta?.platform?.roles?.[role]?.label ?? role);
const ACCOUNT_STATUS = {
  setup: ['ยังไม่ผูกกลุ่ม Telegram', 'b-wait'],
  waiting_aba: ['รอเชื่อมแจ้งเตือน ABA', 'b-wait'],
  active: ['พร้อมรับเงิน', 'b-ok'],
  disabled: ['ปิดใช้งาน', ''],
};
const PAYMENT_STATUS = { pending: ['รอจ่าย', 'b-wait'], paid: ['ชำระแล้ว', 'b-ok'], expired: ['หมดอายุ', ''], cancelled: ['ยกเลิก', ''] };
const FLAGS = { merchant_mismatch: 'ชื่อร้านไม่ตรง' };
const badge = ([text, cls], title = null) => h('span', { class: `badge ${cls}`, text, title });
/** UUID order refs are long: 01a23051…6044 in badges (full value on hover and in the payments list). */
const shortRef = (ref) => (ref && ref.length > 18 ? `${ref.slice(0, 8)}…${ref.slice(-4)}` : ref);

function moneyLedger(summary) {
  if (!summary.money.length) return empty('ยังไม่มีเงินเข้าใน 30 วันที่ผ่านมา', 'เมื่อลูกค้าจ่ายผ่าน KHQR รายการจะขึ้นที่นี่ภายในไม่กี่วินาที');
  const cell = (p, cur) => h('td', null, h('span', { class: 'amt', text: money(p.total ?? 0, cur) }), h('span', { class: 'cnt', text: `${int(p.count)} รายการ` }));
  return h('table', { class: 'ledger' },
    h('thead', null, h('tr', null, h('th', { text: 'สกุลเงิน' }), h('th', { text: 'วันนี้' }), h('th', { text: '7 วัน' }), h('th', { text: '30 วัน' }))),
    h('tbody', null, summary.money.map((m) => h('tr', null, h('td', { text: m.currency }), cell(m.today, m.currency), cell(m.week, m.currency), cell(m.month, m.currency)))));
}

function attention(items) {
  const shown = items.filter((i) => i.n > 0);
  if (!shown.length) return h('p', { class: 'callout ok', text: 'ไม่มีรายการที่ต้องดูแล' });
  return h('ul', { class: 'attn' }, shown.map((i) => h('li', { class: i.tone ?? '' },
    h('span', { class: 'n', text: int(i.n) }),
    h('span', { class: 't' }, i.text, i.hint ? h('small', { text: i.hint }) : null),
    i.href ? h('a', { class: 'btn sm', href: `#${i.href}` }, 'ดู') : null)));
}

function txRow(tx, { mid = null, fresh = false } = {}) {
  const flagged = tx.review_flag && !tx.reviewed_at;
  const state = tx.intent_id ? badge([`order ${shortRef(tx.claimed_ref)}`, 'b-ok'], tx.claimed_ref)
    : flagged ? badge([`ต้องตรวจ: ${FLAGS[tx.review_flag] ?? tx.review_flag}`, 'b-err'])
      : tx.reviewed_at ? badge(['ตรวจแล้ว', ''], tx.review_note ?? '') : badge(['ยังไม่ผูก order', '']);
  const fix = mid && can('payments.manage');
  const linkBtn = !fix ? null
    : tx.intent_id ? h('button', { class: 'btn sm', type: 'button', on: { click: () => unlinkTx(mid, tx) } }, 'ยกเลิกการผูก')
      : [h('button', { class: 'btn sm', type: 'button', on: { click: () => manualLinkDialog(mid, { trxId: tx.trx_id }) } }, 'ผูกกับ order'),
        flagged ? h('button', { class: 'btn sm', type: 'button', on: { click: () => reviewTx(mid, tx) } }, 'ตรวจแล้ว') : null];
  return h('li', { class: `rowi${fresh ? ' is-new' : ''}` },
    h('div', { class: 'amt' }, money(tx.amount, tx.currency), h('small', { text: when(tx.received_at) })),
    h('div', { class: 'main-col' },
      h('div', { class: 'who', text: tx.payer_name || 'ไม่ทราบชื่อผู้จ่าย' }),
      h('div', { class: 'meta' },
        tx.payer_account ? h('span', { class: 'mono', text: tx.payer_account }) : null,
        tx.account_label ? h('span', { text: `เข้าบัญชี ${tx.account_label}` }) : null,
        h('span', null, 'Trx ', h('span', { class: 'mono', text: tx.trx_id })),
        tx.method ? h('span', { text: tx.method }) : null)),
    h('div', { class: 'state' }, state, linkBtn));
}

function paymentRow(p, mid) {
  const adjusted = p.adjustment && Number(p.adjustment) !== 0;
  const actions = [];
  if (p.status === 'pending') actions.push(h('a', { class: 'btn sm', href: safeHref(p.pay_url), target: '_blank', rel: 'noopener' }, 'หน้าจ่ายเงิน'));
  if (can('payments.manage') && p.status !== 'paid') {
    actions.push(h('button', { class: 'btn sm', type: 'button', on: { click: () => manualLinkDialog(mid, { orderRef: p.order_ref }) } }, 'ผูกรายการ'));
  }
  if (can('payments.manage') && p.status === 'pending') {
    actions.push(h('button', { class: 'btn sm danger', type: 'button', on: { click: () => cancelPayment(mid, p) } }, 'ยกเลิก'));
  }
  return h('li', { class: 'rowi' },
    h('div', { class: 'amt' }, money(p.pay_amount, p.currency),
      h('small', { text: adjusted ? `ราคา ${money(p.amount, p.currency)}` : p.currency })),
    h('div', { class: 'main-col' },
      h('div', { class: 'who' }, 'order ', h('span', { class: p.order_ref.length > 18 ? 'mono' : null, text: p.order_ref })),
      h('div', { class: 'meta' },
        h('span', { text: `สร้าง ${when(p.created_at)}` }),
        p.status === 'paid' ? h('span', { text: `จ่าย ${when(p.paid_at)}` }) : h('span', { text: `หมดอายุ ${when(p.expires_at)}` }),
        p.account_label ? h('span', { text: `บัญชี ${p.account_label}` }) : null,
        p.trx_id ? h('span', null, 'Trx ', h('span', { class: 'mono', text: p.trx_id })) : null,
        p.matched_by === 'manual' ? h('span', { text: 'ผูกด้วยมือ' }) : null)),
    h('div', { class: 'state' }, badge(PAYMENT_STATUS[p.status] ?? [p.status, '']), actions));
}

function manualLinkDialog(mid, { orderRef = '', trxId = '' }) {
  const form = h('form', { class: 'form', novalidate: true },
    h('p', { class: 'note', text: 'ใช้เมื่อระบบจับคู่อัตโนมัติไม่ได้ (เช่น ลูกค้าจ่ายไม่ตรงยอด หรือจ่ายหลัง QR หมดอายุ) รายการเงินเข้าต้องเข้าบัญชีเดียวกับ order' }),
    field('เลข order', input({ name: 'order_ref', value: orderRef, required: true, maxlength: 100 })),
    field('Trx ID ของรายการเงินเข้า', input({ name: 'trx_id', value: trxId, required: true, maxlength: 40, class: 'inp mono' })),
    h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'force' }), h('span', { text: 'ยอดไม่ตรง แต่ยืนยันว่าเป็นการจ่ายของ order นี้' })),
    field('เหตุผล', h('textarea', { class: 'inp', name: 'reason', rows: 2, maxlength: 500, required: true, placeholder: 'เช่น ลูกค้าส่งหลักฐานการโอนมาแล้ว' }),
      'บันทึกไว้ใน log พร้อมชื่อคุณ แก้ไขภายหลังไม่ได้'),
    formMsg(),
    h('div', { class: 'modal-foot' }, h('button', { class: 'btn primary', type: 'submit' }, 'ผูกรายการ')));
  const m = modal({ title: 'ผูกเงินเข้ากับ order', content: form });
  onSubmit(form, async (fd) => {
    const reason = String(fd.get('reason') ?? '').trim();
    if (reason.length < 3) throw new Error('ใส่เหตุผลอย่างน้อย 3 ตัวอักษร');
    const r = await api(`/m/${mid}/payments/match`, {
      method: 'POST',
      body: { order_ref: String(fd.get('order_ref')).trim(), trx_id: String(fd.get('trx_id')).trim(), force: fd.get('force') === 'on', reason },
    });
    m.close();
    toast(`ผูกแล้ว: order ${r.data.order_ref} ชำระแล้ว`);
    route();
  });
}

async function unlinkTx(mid, tx) {
  const why = await reasonDialog({
    title: 'ยกเลิกการผูกกับ order',
    intro: `เงิน ${money(tx.amount, tx.currency)} (Trx ${tx.trx_id}) จะกลับเป็น "ยังไม่ผูก" และ order ${tx.claimed_ref ?? ''} จะถูกยกเลิก เว็บไซต์ของร้านจะได้รับแจ้ง (payment.unlinked)`,
    confirm: 'ยกเลิกการผูก', danger: true,
  });
  if (why == null) return;
  try {
    await api(`/m/${mid}/transactions/${encodeURIComponent(tx.trx_id)}/unlink`, { method: 'POST', body: { reason: why } });
    toast('ยกเลิกการผูกแล้ว');
    route();
  } catch (err) {
    fail(err);
  }
}

async function reviewTx(mid, tx) {
  const why = await reasonDialog({
    title: 'บันทึกว่าตรวจแล้ว',
    intro: `รายการ ${money(tx.amount, tx.currency)} (Trx ${tx.trx_id}) จะออกจากรายการที่ต้องตรวจ เหตุที่ถูกทำเครื่องหมายเดิมยังเก็บไว้`,
    confirm: 'ตรวจแล้ว',
  });
  if (why == null) return;
  try {
    await api(`/m/${mid}/transactions/${encodeURIComponent(tx.trx_id)}/review`, { method: 'POST', body: { reason: why } });
    toast('บันทึกแล้ว');
    route();
  } catch (err) {
    fail(err);
  }
}

async function cancelPayment(mid, p) {
  const why = await reasonDialog({
    title: `ยกเลิกคำขอ order ${p.order_ref}`,
    intro: 'QR ที่ลูกค้าเปิดอยู่ยังจ่ายได้จนหมดอายุ ถ้ามีเงินเข้ามาหลังยกเลิก ระบบจะแจ้งให้ตรวจ ไม่ผูกให้อัตโนมัติ',
    confirm: 'ยกเลิกคำขอ', danger: true,
  });
  if (why == null) return;
  try {
    await api(`/m/${mid}/payments/${encodeURIComponent(p.id)}/cancel`, { method: 'POST', body: { reason: why } });
    toast('ยกเลิกคำขอแล้ว');
    route();
  } catch (err) {
    fail(err);
  }
}

async function moveTxDialog(tx) {
  const merchants = await loadMerchants();
  const accountSel = h('select', { class: 'inp', name: 'account_id', required: true }, h('option', { value: '', text: 'เลือกร้านก่อน' }));
  const merchantSel = h('select', { class: 'inp', name: 'merchant_id', required: true },
    h('option', { value: '', text: 'เลือกร้าน' }), merchants.map((m) => h('option', { value: m.id, text: `${m.name} (${m.code})` })));
  merchantSel.addEventListener('change', async () => {
    accountSel.replaceChildren(h('option', { value: '', text: 'กำลังโหลด…' }));
    if (!merchantSel.value) return;
    try {
      const { data } = await api(`/merchants/${merchantSel.value}/accounts`);
      accountSel.replaceChildren(h('option', { value: '', text: 'เลือกบัญชี' }), ...data.map((a) => h('option', { value: a.id, text: `${a.label} (${a.khqr_name})` })));
    } catch (err) {
      fail(err);
    }
  });
  const form = h('form', { class: 'form', novalidate: true },
    h('p', { class: 'note', text: `ย้ายเงิน ${money(tx.amount, tx.currency)} (Trx ${tx.trx_id}) ไปที่ร้านและบัญชีที่ถูกต้อง ยอดเงินและข้อมูลจาก ABA ไม่เปลี่ยน` }),
    field('ร้าน', merchantSel),
    field('บัญชี ABA', accountSel),
    field('เหตุผล', h('textarea', { class: 'inp', name: 'reason', rows: 2, maxlength: 500, required: true })),
    formMsg(),
    h('div', { class: 'modal-foot' }, h('button', { class: 'btn primary', type: 'submit' }, 'ย้ายรายการ')));
  const m = modal({ title: 'ย้ายรายการเงินไปร้าน', content: form });
  onSubmit(form, async (fd) => {
    const reason = String(fd.get('reason') ?? '').trim();
    if (!fd.get('merchant_id') || !fd.get('account_id')) throw new Error('เลือกร้านและบัญชี');
    if (reason.length < 3) throw new Error('ใส่เหตุผลอย่างน้อย 3 ตัวอักษร');
    await api(`/transactions/${encodeURIComponent(tx.trx_id)}/move`, {
      method: 'POST', body: { merchant_id: Number(fd.get('merchant_id')), account_id: Number(fd.get('account_id')), reason },
    });
    m.close();
    toast('ย้ายรายการแล้ว');
    route();
  });
}

// ---------- date range + chart ----------

function rangeOf(preset) {
  const t = todayKey();
  switch (preset) {
    case 'today': return { from: t, to: t };
    case '7d': return { from: addDays(t, -6), to: t };
    case 'month': return { from: `${t.slice(0, 8)}01`, to: t };
    default: return { from: addDays(t, -29), to: t };
  }
}
function currentRange() {
  const r = S.range;
  return r.preset === 'custom' && r.from && r.to ? { from: r.from, to: r.to } : rangeOf(r.preset);
}

function rangePicker(onChange) {
  const presets = [['today', 'วันนี้'], ['7d', '7 วัน'], ['30d', '30 วัน'], ['month', 'เดือนนี้'], ['custom', 'กำหนดเอง']];
  const r = currentRange();
  const from = input({ type: 'date', value: r.from, max: todayKey(), 'aria-label': 'ตั้งแต่วันที่' });
  const to = input({ type: 'date', value: r.to, max: todayKey(), 'aria-label': 'ถึงวันที่' });
  const dates = h('div', { class: 'dates', hidden: S.range.preset !== 'custom' }, from, h('span', { class: 'muted', text: 'ถึง' }), to);
  const chips = presets.map(([key, label]) => h('button', {
    class: 'chip', type: 'button', 'aria-pressed': String(S.range.preset === key),
    on: {
      click: () => {
        S.range.preset = key;
        for (const c of chips) c.setAttribute('aria-pressed', String(c === chipOf(key)));
        dates.hidden = key !== 'custom';
        if (key !== 'custom') onChange(currentRange());
      },
    },
  }, label));
  const chipOf = (key) => chips[presets.findIndex(([k]) => k === key)];
  const apply = () => {
    if (!from.value || !to.value || from.value > to.value) return;
    S.range = { preset: 'custom', from: from.value, to: to.value };
    onChange(currentRange());
  };
  from.addEventListener('change', apply);
  to.addEventListener('change', apply);
  return h('div', { class: 'toolbar', role: 'group', 'aria-label': 'ช่วงวันที่' }, h('div', { class: 'chips' }, chips), dates);
}

function niceScale(max) {
  if (!(max > 0)) return { top: 1, step: 0.25 };
  const raw = max / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * mag;
  return { step, top: step * Math.ceil(max / step - 1e-9) };
}

/** One currency, one series (no dual axis): money received per day (per month for long ranges). */
function dailyChart({ rows, from, to, currency }) {
  const byDay = new Map();
  for (const r of rows) {
    if (r.currency !== currency) continue;
    const d = byDay.get(r.day) ?? { total: 0, count: 0 };
    d.total += Number(r.total);
    d.count += Number(r.count);
    byDay.set(r.day, d);
  }
  const days = [];
  for (let d = from; d <= to && days.length < 400; d = addDays(d, 1)) days.push(d);
  let buckets;
  if (days.length > 92) {
    const months = new Map();
    for (const d of days) {
      const key = d.slice(0, 7);
      const b = months.get(key) ?? { key, label: F.month.format(new Date(`${key}-15T12:00:00Z`)), long: F.month.format(new Date(`${key}-15T12:00:00Z`)), total: 0, count: 0 };
      const v = byDay.get(d);
      if (v) {
        b.total += v.total;
        b.count += v.count;
      }
      months.set(key, b);
    }
    buckets = [...months.values()];
  } else {
    buckets = days.map((d) => ({ key: d, label: dayLabel(d), long: F.dayLong.format(new Date(`${d}T12:00:00Z`)), total: byDay.get(d)?.total ?? 0, count: byDay.get(d)?.count ?? 0 }));
  }
  const sum = buckets.reduce((a, b) => a + b.total, 0);
  const max = Math.max(0, ...buckets.map((b) => b.total));
  const peak = buckets.find((b) => b.total === max);

  const wrap = h('div', { class: 'chart' });
  const tip = h('div', { class: 'tip', hidden: true, role: 'presentation' });
  const plotBox = h('div');
  const tableBox = h('div', { class: 'chart-table', hidden: true });
  const toggle = h('button', { class: 'btn sm quiet', type: 'button', 'aria-pressed': 'false' }, 'ดูเป็นตาราง');
  toggle.addEventListener('click', () => {
    const showTable = tableBox.hidden;
    tableBox.hidden = !showTable;
    plotBox.hidden = showTable;
    toggle.setAttribute('aria-pressed', String(showTable));
    toggle.textContent = showTable ? 'ดูเป็นกราฟ' : 'ดูเป็นตาราง';
  });
  wrap.append(
    h('div', { class: 'chart-head' },
      h('h3', `เงินเข้า${days.length > 92 ? 'รายเดือน' : 'รายวัน'} · ${currency}`),
      h('span', { class: 'muted small', text: `รวม ${money(sum, currency)}` }), toggle),
    plotBox, tableBox, tip);
  tableBox.append(h('table', { class: 'table' },
    h('thead', null, h('tr', null, h('th', { text: days.length > 92 ? 'เดือน' : 'วันที่' }), h('th', { class: 'r', text: 'รายการ' }), h('th', { class: 'r', text: 'ยอดรวม' }))),
    h('tbody', null, [...buckets].reverse().map((b) => h('tr', null, h('td', { text: b.long }), h('td', { class: 'r num', text: int(b.count) }), h('td', { class: 'money', text: money(b.total, currency) }))))));

  const { top, step } = niceScale(max);
  const ticks = [];
  for (let v = 0; v <= top + step / 2; v += step) ticks.push(v);
  const fmtTick = (v) => (v >= 10_000 ? compact(v) : v.toLocaleString('en-US', { maximumFractionDigits: step < 1 ? 2 : 0 }));
  let focusIndex = -1;
  let geometry = null;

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
    geometry = { M, band, barW, y, width };
    const svg = s('svg', {
      viewBox: `0 0 ${width} ${H}`, width, height: H, tabindex: 0, role: 'img',
      'aria-label': `เงินเข้า ${currency} ${buckets.length} ช่วง รวม ${money(sum, currency)}${peak && max > 0 ? ` สูงสุด ${money(max, currency)} (${peak.long})` : ''} ใช้ปุ่มลูกศรเพื่ออ่านทีละวัน`,
    });
    for (const v of ticks) {
      const yy = Math.round(y(v)) + 0.5;
      svg.append(s('line', { class: v === 0 ? 'baseline' : 'gridline', x1: M.l, x2: width - M.r, y1: yy, y2: yy }),
        s('text', { class: 'tick', x: M.l - 8, y: yy + 4, 'text-anchor': 'end' }, fmtTick(v)));
    }
    buckets.forEach((b, i) => {
      const x = M.l + i * band + (band - barW) / 2;
      if (b.total > 0) {
        const yTop = y(b.total);
        const hgt = Math.max(1, M.t + plotH - yTop);
        const r = Math.min(4, barW / 2, hgt);
        const base = M.t + plotH;
        svg.append(s('path', {
          class: 'bar', 'data-i': i,
          d: `M${x},${base}V${base - hgt + r}Q${x},${base - hgt} ${x + r},${base - hgt}H${x + barW - r}Q${x + barW},${base - hgt} ${x + barW},${base - hgt + r}V${base}Z`,
        }));
      }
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
      tip.replaceChildren(h('b', { text: money(b.total, currency) }), h('span', { text: `${b.long} · ${int(b.count)} รายการ` }));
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

function charts(rows, range) {
  const currencies = [...new Set(rows.map((r) => r.currency))].sort().reverse(); // USD before KHR
  if (!currencies.length) return empty('ยังไม่มีเงินเข้าในช่วงนี้');
  return h('div', { class: 'stack' }, currencies.map((c) => dailyChart({ rows, from: range.from, to: range.to, currency: c })));
}

function totalsByCurrency(rows) {
  const t = new Map();
  for (const r of rows) {
    if (!r.currency) continue;
    const x = t.get(r.currency) ?? { count: 0, total: 0, linked_count: 0, linked_total: 0 };
    x.count += Number(r.count);
    x.total += Number(r.total);
    x.linked_count += Number(r.linked_count);
    x.linked_total += Number(r.linked_total);
    t.set(r.currency, x);
  }
  return [...t.entries()].sort((a, b) => (a[0] < b[0] ? 1 : -1));
}

// ---------- platform pages ----------

async function platformOverview(ctx) {
  const ledger = h('div');
  const attn = h('div');
  const shops = h('div');
  const chartSlot = h('div');
  const live = h('span', { class: 'live on' }, h('i'), h('span', { text: 'อัปเดตอัตโนมัติ' }));
  renderShell(ctx, pageFrame({ title: 'ภาพรวมทั้งระบบ', en: 'Platform', actions: live },
    h('div', { class: 'split' },
      section({ title: 'เงินเข้า', en: 'Received', aside: 'ทุกร้านค้า' }, ledger),
      section({ title: 'ต้องดูแล', en: 'Needs attention' }, attn)),
    can('platform.reports.view')
      ? section({ title: 'ร้านค้า 30 วันล่าสุด', en: 'Merchants', flush: true, aside: h('a', { href: '#/report' }, 'รายงานเต็ม') }, shops)
      : null,
    section({ title: 'แนวโน้ม 30 วัน', en: 'Trend' }, chartSlot)));
  loadMerchants().catch(() => {});
  const refresh = (again = false) => {
    fill(ledger, () => api('/global/summary'), ({ data }) => {
      S.platform = data;
      attn.replaceChildren(attention([
        { n: data.unrouted_month, tone: 'err', text: 'เงินเข้าในกลุ่มที่ยังไม่ผูกกับบัญชี', hint: '30 วันล่าสุด ต้องผูกกลุ่มให้ถูกร้าน', href: can('platform.unrouted.view') ? '/unrouted' : null },
        { n: data.flagged_today, tone: 'err', text: 'รายการที่ชื่อร้านไม่ตรงกับบัญชี (วันนี้)', hint: 'ไม่ถูกจับคู่อัตโนมัติ ตรวจในหน้าเงินเข้าของร้าน' },
        { n: data.requests.pending, tone: 'warn', text: 'คำขอชำระเงินที่รอจ่ายตอนนี้' },
        { n: data.unlinked_today, text: 'เงินเข้าวันนี้ที่ไม่ได้มาจากคำขอชำระเงิน', hint: 'เช่น ลูกค้าสแกน QR ร้านโดยตรง' },
      ]));
      return moneyLedger(data);
    }, { refresh: again });
  };
  refresh();
  if (can('platform.reports.view')) fill(shops, () => api('/global/report'), ({ rows }) => merchantTotalsTable(rows, { compactView: true }));
  const range = rangeOf('30d');
  fill(chartSlot, () => api(`/global/daily?from=${range.from}&to=${range.to}`), ({ rows }) => charts(rows, range));
  ctx.every(15_000, () => refresh(true));
}

function merchantTotalsTable(rows, { compactView = false } = {}) {
  const active = rows.filter((r) => r.currency);
  const idle = rows.filter((r) => !r.currency);
  if (!active.length && !idle.length) return empty('ยังไม่มีร้านค้า', 'เพิ่มร้านค้าแรกในหน้า "ร้านค้า"');
  const totals = totalsByCurrency(active);
  const body = active.map((r) => h('tr', null,
    h('td', null, canOpenShops() ? h('a', { href: `#/m/${r.merchant_id}`, text: r.name }) : r.name, r.status === 'suspended' ? h('span', { class: 'muted small', text: ' (ระงับ)' }) : null),
    h('td', { text: r.currency }),
    h('td', { class: 'r num', text: int(r.count) }),
    h('td', { class: 'money', text: money(r.total, r.currency) }),
    compactView ? null : h('td', { class: 'r num', text: int(r.linked_count) }),
    compactView ? null : h('td', { class: 'money', text: money(r.linked_total, r.currency) })));
  return h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
    h('thead', null, h('tr', null, h('th', { text: 'ร้านค้า' }), h('th', { text: 'สกุลเงิน' }), h('th', { class: 'r', text: 'รายการ' }), h('th', { class: 'r', text: 'ยอดรวม' }),
      compactView ? null : h('th', { class: 'r', text: 'ผูก order' }), compactView ? null : h('th', { class: 'r', text: 'ยอดที่ผูก order' }))),
    h('tbody', null, body.length ? body : h('tr', null, h('td', { colspan: compactView ? 4 : 6, class: 'muted', text: 'ยังไม่มีเงินเข้าในช่วงนี้' }))),
    totals.length ? h('tfoot', null, totals.map(([cur, t]) => h('tr', null,
      h('td', { text: 'รวมทุกร้าน' }), h('td', { text: cur }), h('td', { class: 'r num', text: int(t.count) }), h('td', { class: 'money', text: money(t.total, cur) }),
      compactView ? null : h('td', { class: 'r num', text: int(t.linked_count) }), compactView ? null : h('td', { class: 'money', text: money(t.linked_total, cur) })))) : null),
  idle.length && !compactView ? h('p', { class: 'note', text: `ไม่มีเงินเข้าในช่วงนี้: ${idle.map((r) => r.name).join(', ')}` }) : null);
}

function platformReport(ctx) {
  const table = h('div');
  const chartSlot = h('div');
  const csv = h('a', { class: 'btn', href: '#', download: '' }, 'ส่งออก CSV');
  const load = (range) => {
    csv.href = `/admin/api/global/report.csv?from=${range.from}&to=${range.to}`;
    fill(table, () => api(`/global/report?from=${range.from}&to=${range.to}`), ({ rows }) => merchantTotalsTable(rows), { refresh: true });
    fill(chartSlot, () => api(`/global/daily?from=${range.from}&to=${range.to}`), ({ rows }) => charts(rows, range), { refresh: true });
  };
  renderShell(ctx, pageFrame({ title: 'รายงานรวมทุกร้าน', en: 'All merchants', actions: csv },
    rangePicker(load),
    section({ title: 'ยอดตามร้านค้า', flush: true }, table),
    section({ title: 'แนวโน้ม' }, chartSlot)));
  load(currentRange());
}

function merchantsPage(ctx) {
  const list = h('div');
  const render = (rows) => {
    if (!rows.length) return empty('ยังไม่มีร้านค้า', 'กด "เพิ่มร้านค้า" เพื่อเริ่ม');
    return h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
      h('thead', null, h('tr', null, ['ร้านค้า', 'รหัส', 'สถานะ', 'บัญชี ABA', 'ผู้ใช้', 'สร้างเมื่อ', ''].map((t, i) => h('th', { class: i >= 3 && i <= 4 ? 'r' : null, text: t })))),
      h('tbody', null, rows.map((m) => h('tr', null,
        h('td', null, canOpenShops() ? h('a', { href: `#/m/${m.id}`, text: m.name }) : m.name),
        h('td', { class: 'mono nowrap', text: m.code }),
        h('td', null, badge(m.status === 'active' ? ['ใช้งาน', 'b-ok'] : ['ระงับ', 'b-err'])),
        h('td', { class: 'r num', text: int(m.accounts) }),
        h('td', { class: 'r num', text: int(m.users) }),
        h('td', { class: 'nowrap', text: whenFull(m.created_at) }),
        h('td', null, h('div', { class: 'actions' },
          m.users === 0 && can('platform.merchants.edit') ? h('button', {
            class: 'btn sm primary', type: 'button',
            on: { click: () => ownerDialog(m, reload) },
          }, 'เพิ่มเจ้าของร้าน') : null,
          canOpenShops() ? h('a', { class: 'btn sm', href: `#/m/${m.id}` }, 'เปิด') : null,
          can('platform.merchants.edit') ? h('button', {
            class: 'btn sm', type: 'button', on: { click: () => renameMerchant(m, { url: `/merchants/${m.id}`, onDone: reload }) },
          }, 'แก้ชื่อ') : null,
          can('platform.merchants.edit') ? h('button', {
            class: `btn sm ${m.status === 'active' ? 'danger' : ''}`, type: 'button',
            on: { click: () => toggleMerchant(m) },
          }, m.status === 'active' ? 'ระงับ' : 'เปิดใช้งาน') : null)))))));
  };
  const reload = () => fill(list, () => loadMerchants(true), render, { refresh: true });
  const toggleMerchant = async (m) => {
    const suspend = m.status === 'active';
    const ok = await confirmDialog(suspend
      ? `ระงับร้าน "${m.name}"? ผู้ใช้ของร้านจะเข้าระบบไม่ได้และ API key จะใช้ไม่ได้จนกว่าจะเปิดใช้งานอีกครั้ง เงินที่เข้ามายังถูกบันทึกตามปกติ`
      : `เปิดใช้งานร้าน "${m.name}" อีกครั้ง?`, { title: suspend ? 'ระงับร้านค้า' : 'เปิดใช้งานร้านค้า', confirm: suspend ? 'ระงับ' : 'เปิดใช้งาน', danger: suspend });
    if (!ok) return;
    try {
      await api(`/merchants/${m.id}`, { method: 'PATCH', body: { status: suspend ? 'suspended' : 'active' } });
      S.merchantCache.delete(m.id);
      toast(suspend ? 'ระงับร้านค้าแล้ว' : 'เปิดใช้งานร้านค้าแล้ว');
      reload();
    } catch (err) {
      fail(err);
    }
  };
  const addBtn = can('platform.merchants.edit') ? h('button', { class: 'btn primary', type: 'button', on: { click: () => createMerchantDialog(reload) } }, 'เพิ่มร้านค้า') : null;
  renderShell(ctx, pageFrame({ title: 'ร้านค้า', en: 'Merchants', actions: addBtn }, section({ flush: true }, list)));
  fill(list, () => loadMerchants(true), render);
}

/** An owner for a shop that has none (whoever may add shops may add their owners). */
function ownerDialog(merchant, onDone) {
  const email = input({ name: 'email', type: 'email', required: true });
  const form = h('form', { class: 'form', novalidate: true },
    field('อีเมลเจ้าของร้าน', email),
    field('ชื่อเจ้าของร้าน', input({ name: 'name', required: true, maxlength: 150 })),
    formMsg(),
    h('div', { class: 'modal-foot' }, h('button', { class: 'btn primary', type: 'submit' }, 'เพิ่มเจ้าของร้าน')));
  const m = modal({ title: `เพิ่มเจ้าของร้าน ${merchant.name}`, content: form });
  onSubmit(form, async (fd) => {
    const r = await api(`/merchants/${merchant.id}/owner`, { method: 'POST', body: Object.fromEntries(fd) });
    m.close();
    onDone?.();
    revealDialog({
      title: `เพิ่ม ${r.data.name} เป็นเจ้าของร้านแล้ว`,
      intro: 'ส่งข้อมูลเข้าสู่ระบบนี้ให้เจ้าของร้านผ่านช่องทางที่ปลอดภัย รหัสผ่านใช้ได้ครั้งเดียวและต้องเปลี่ยนตอนเข้าครั้งแรก',
      items: [
        { label: 'หน้าเข้าสู่ระบบ', value: `${location.origin}/admin` },
        { label: 'อีเมล', value: r.data.email },
        { label: 'รหัสผ่านชั่วคราว', value: r.temporary_password },
      ],
    });
  });
  email.focus();
}

function createMerchantDialog(onDone) {
  const name = input({ name: 'name', required: true, maxlength: 150 });
  const form = h('form', { class: 'form', novalidate: true },
    field('ชื่อร้าน', name, 'ระบบสร้างรหัสร้านให้เอง (เช่น M7K2Q9XD) ใช้ในรายงานและ CSV'),
    field('อีเมลเจ้าของร้าน', input({ name: 'owner_email', type: 'email', required: true })),
    field('ชื่อเจ้าของร้าน', input({ name: 'owner_name', required: true, maxlength: 150 })),
    formMsg(),
    h('div', { class: 'modal-foot' }, h('button', { class: 'btn primary', type: 'submit' }, 'สร้างร้านค้า')));
  const m = modal({ title: 'เพิ่มร้านค้า', content: form });
  onSubmit(form, async (fd) => {
    const r = await api('/merchants', { method: 'POST', body: Object.fromEntries(fd) });
    m.close();
    onDone?.();
    revealDialog({
      title: `สร้างร้าน ${r.data.name} (${r.data.code}) แล้ว`,
      intro: 'ส่งข้อมูลเข้าสู่ระบบนี้ให้เจ้าของร้านผ่านช่องทางที่ปลอดภัย รหัสผ่านใช้ได้ครั้งเดียวและต้องเปลี่ยนตอนเข้าครั้งแรก',
      items: [
        { label: 'หน้าเข้าสู่ระบบ', value: `${location.origin}/admin` },
        { label: 'อีเมล', value: r.owner.email },
        { label: 'รหัสผ่านชั่วคราว', value: r.temporary_password },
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
    .map((m) => (m.edit && have.has(m.edit) ? `${m.label} (แก้ไข)` : m.label));
  return menus.length ? `${roleLabel(u.role)}: ${menus.join(', ')}` : roleLabel(u.role);
}

async function usersPage(ctx) {
  const list = h('div');
  const reload = () => usersPage(ctx);
  const editShopUsers = can('platform.users.edit');
  const addBtn = editShopUsers || isSuper() ? h('button', { class: 'btn primary', type: 'button', on: { click: () => addUserDialog(reload).catch(fail) } }, 'เพิ่มผู้ใช้') : null;
  renderShell(ctx, pageFrame({ title: 'ผู้ใช้ทั้งหมด', en: 'Users', actions: addBtn },
    h('p', { class: 'note', text: 'ทีมงานแพลตฟอร์มเห็นเฉพาะเมนูที่ได้รับสิทธิ์และต้องใช้ 2FA ทุกการกระทำถูกบันทึกใน log' }),
    list));
  const confirmThen = async (message, opts, fn) => {
    if (!(await confirmDialog(message, opts))) return;
    try {
      await fn();
    } catch (err) {
      fail(err);
    }
  };
  const statusBadge = (u) => badge(u.status === 'active' ? (u.must_change_password ? ['รอเปลี่ยนรหัสผ่าน', 'b-wait'] : ['ใช้งาน', 'b-ok']) : ['ปิดใช้งาน', 'b-err']);
  const toggleBody = (u) => ({ status: u.status === 'active' ? 'disabled' : 'active' });
  const toggleText = (u) => (u.status === 'active' ? `ปิดบัญชีของ ${u.name}? ผู้ใช้จะออกจากระบบทุกเครื่องทันที` : `เปิดบัญชีของ ${u.name} อีกครั้ง?`);
  const toggleOpts = (u) => ({ title: u.status === 'active' ? 'ปิดบัญชี' : 'เปิดบัญชี', confirm: u.status === 'active' ? 'ปิดบัญชี' : 'เปิดบัญชี', danger: u.status === 'active' });

  const staffActions = (u) => {
    if (u.is_superadmin) return h('span', { class: 'muted small', text: u.id === S.me.user.id ? 'คุณ' : '' });
    if (!isSuper()) return null;
    return h('div', { class: 'actions' },
      h('button', { class: 'btn sm', type: 'button', on: { click: () => platformUserDialog(u, reload) } }, 'แก้ไข'),
      h('button', {
        class: 'btn sm', type: 'button',
        on: {
          click: () => confirmThen(`รีเซ็ตรหัสผ่านของ ${u.name}? ผู้ใช้จะออกจากระบบทุกเครื่อง`, { title: 'รีเซ็ตรหัสผ่าน', confirm: 'รีเซ็ต' }, async () => {
            const r = await api(`/platform-users/${u.id}/reset-password`, { method: 'POST' });
            revealDialog({ title: 'รหัสผ่านชั่วคราว', intro: `ส่งให้ ${u.name} โดยตรง ใช้ได้ครั้งเดียว`, items: [{ label: u.email, value: r.temporary_password }] });
          }),
        },
      }, 'รีเซ็ตรหัสผ่าน'),
      u.totp_enabled ? h('button', {
        class: 'btn sm', type: 'button',
        on: {
          click: async () => {
            const why = await reasonDialog({ title: `รีเซ็ต 2FA ของ ${u.name}`, intro: 'ผู้ใช้จะออกจากระบบทุกเครื่อง และต้องตั้ง 2FA ใหม่ตอนเข้าครั้งถัดไป', confirm: 'รีเซ็ต 2FA', danger: true, optional: true });
            if (why == null) return;
            try {
              await api(`/platform-users/${u.id}/reset-2fa`, { method: 'POST', body: why ? { reason: why } : {} });
              toast(`รีเซ็ต 2FA ของ ${u.name} แล้ว`);
              reload();
            } catch (err) {
              fail(err);
            }
          },
        },
      }, 'รีเซ็ต 2FA') : null,
      h('button', {
        class: `btn sm ${u.status === 'active' ? 'danger' : ''}`, type: 'button',
        on: { click: () => confirmThen(toggleText(u), toggleOpts(u), async () => { await api(`/platform-users/${u.id}`, { method: 'PATCH', body: toggleBody(u) }); reload(); }) },
      }, u.status === 'active' ? 'ปิดบัญชี' : 'เปิดบัญชี'));
  };
  const shopActions = (u) => {
    if (!editShopUsers || !mayManage(u)) return null;
    const uctx = { base: `/m/${u.merchant_id}` };
    return h('div', { class: 'actions' },
      h('button', { class: 'btn sm', type: 'button', on: { click: () => userDialog(uctx, u, reload) } }, 'แก้ไข'),
      h('button', { class: 'btn sm', type: 'button', on: { click: () => resetPassword(uctx, u) } }, 'รีเซ็ตรหัสผ่าน'),
      u.totp_enabled ? h('button', { class: 'btn sm', type: 'button', on: { click: () => resetTwoFactor(uctx, u, reload) } }, 'รีเซ็ต 2FA') : null,
      h('button', {
        class: `btn sm ${u.status === 'active' ? 'danger' : ''}`, type: 'button',
        on: { click: () => confirmThen(toggleText(u), toggleOpts(u), async () => { await api(`/m/${u.merchant_id}/users/${u.id}`, { method: 'PATCH', body: toggleBody(u) }); reload(); }) },
      }, u.status === 'active' ? 'ปิดบัญชี' : 'เปิดบัญชี'));
  };
  const table = (head, rows) => h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
    h('thead', null, h('tr', null, head.map((t) => h('th', { text: t })))), h('tbody', null, rows)));
  fill(list, async () => {
    const [users, merchants] = await Promise.all([api('/users'), loadMerchants()]);
    return { users: users.data, names: new Map(merchants.map((m) => [m.id, m.name])) };
  }, ({ users, names }) => {
    const staff = users.filter((u) => u.kind !== 'shop');
    const shop = users.filter((u) => u.kind === 'shop');
    return h('div', { class: 'stack' },
      section({ title: 'ทีมงานแพลตฟอร์ม', flush: true }, table(['ชื่อ', 'บทบาท', '2FA', 'สถานะ', 'เข้าระบบล่าสุด', ''], staff.map((u) => h('tr', null,
        h('td', null, h('div', { text: u.name }), h('div', { class: 'muted small', text: u.email })),
        h('td', { text: staffRoleText(u) }),
        h('td', null, badge(u.totp_enabled ? ['เปิด', 'b-ok'] : ['ยังไม่ตั้ง', 'b-wait'])),
        h('td', null, statusBadge(u)),
        h('td', { class: 'nowrap', text: whenFull(u.last_login_at) }),
        h('td', null, staffActions(u)))))),
      section({ title: 'พนักงานร้าน', flush: true }, shop.length ? table(['ชื่อ', 'ร้านค้า', 'บทบาท', '2FA', 'สถานะ', 'เข้าระบบล่าสุด', ''], shop.map((u) => h('tr', null,
        h('td', null, h('div', { text: u.name }), h('div', { class: 'muted small', text: u.email })),
        h('td', { text: names.get(u.merchant_id) ?? `#${u.merchant_id}` }),
        h('td', { text: roleLabel(u.role) }),
        h('td', null, badge(u.totp_enabled ? ['เปิด', 'b-ok'] : ['ปิด', ''])),
        h('td', null, statusBadge(u)),
        h('td', { class: 'nowrap', text: whenFull(u.last_login_at) }),
        h('td', null, shopActions(u))))) : empty('ยังไม่มีพนักงานร้าน')));
  });
}

/** Platform role preset + per-menu table (see / change). value() → { role, permissions? } for the API. */
function platformRoleFields(initialRole = 'platform_finance', initialPerms = []) {
  const meta = S.meta.platform;
  const select = h('select', { class: 'inp', name: 'prole' },
    Object.entries(meta.roles).map(([key, r]) => h('option', { value: key, text: r.label, selected: key === initialRole })));
  const boxes = new Map();
  const box = (key) => {
    const b = h('input', { type: 'checkbox', 'aria-label': meta.permissions[key] });
    boxes.set(key, b);
    return b;
  };
  const rows = meta.menus.map((mn) => h('tr', null,
    h('td', { text: mn.label }),
    h('td', { class: 'c' }, box(mn.view)),
    h('td', { class: 'c' }, mn.edit ? box(mn.edit) : h('span', { class: 'muted', text: '-' }))));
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
      field('บทบาท', select, 'เลือกบทบาทสำเร็จรูป หรือติ๊กเมนูเอง (บทบาทจะเป็น "กำหนดเอง")'),
      h('div', { class: 'table-wrap' }, h('table', { class: 'table perm-matrix' },
        h('thead', null, h('tr', null, h('th', { text: 'เมนู' }), h('th', { class: 'c', text: 'ดู' }), h('th', { class: 'c', text: 'แก้ไข' }))),
        h('tbody', null, rows))),
    ],
    value: () => (select.value === 'platform_custom' ? { role: 'platform_custom', permissions: checked() } : { role: select.value }),
  };
}

/** Superadmin and staff with "users: edit" add shop staff; only the superadmin adds platform staff. */
async function addUserDialog(onDone) {
  const merchants = await loadMerchants();
  const kind = isSuper() ? h('select', { class: 'inp', name: 'kind' },
    h('option', { value: 'shop', text: 'พนักงานร้าน' }), h('option', { value: 'platform', text: 'ทีมงานแพลตฟอร์ม' })) : null;
  const shopSel = h('select', { class: 'inp', name: 'merchant_id' }, h('option', { value: '', text: 'เลือกร้าน' }),
    merchants.map((m) => h('option', { value: m.id, text: `${m.name} (${m.code})` })));
  const shopRole = roleFields('viewer', []);
  const staffRole = isSuper() ? platformRoleFields('platform_finance', []) : null;
  const shopPart = h('div', { class: 'stack' }, field('ร้าน', shopSel), shopRole.el);
  const staffPart = staffRole ? h('div', { class: 'stack', hidden: true }, staffRole.el,
    h('p', { class: 'note', text: 'ทีมงานแพลตฟอร์มต้องตั้ง 2FA ตอนเข้าระบบครั้งแรก' })) : null;
  kind?.addEventListener('change', () => {
    shopPart.hidden = kind.value === 'platform';
    staffPart.hidden = kind.value !== 'platform';
  });
  const form = h('form', { class: 'form', novalidate: true },
    kind ? field('ประเภทผู้ใช้', kind) : null,
    field('อีเมล', input({ name: 'email', type: 'email', required: true })),
    field('ชื่อ', input({ name: 'name', required: true, maxlength: 150 })),
    shopPart, staffPart,
    formMsg(),
    h('div', { class: 'modal-foot' }, h('button', { class: 'btn primary', type: 'submit' }, 'เพิ่มผู้ใช้')));
  const m = modal({ title: 'เพิ่มผู้ใช้', content: form });
  onSubmit(form, async (fd) => {
    const who = { email: String(fd.get('email') ?? '').trim(), name: String(fd.get('name') ?? '').trim() };
    const platform = kind?.value === 'platform';
    let r;
    if (platform) {
      r = await api('/platform-users', { method: 'POST', body: { ...who, ...staffRole.value() } });
    } else {
      if (!fd.get('merchant_id')) throw new Error('เลือกร้านที่จะเพิ่มพนักงาน');
      const body = { ...who, role: fd.get('role') };
      if (body.role === 'custom') body.permissions = fd.getAll('perm');
      r = await api(`/m/${fd.get('merchant_id')}/users`, { method: 'POST', body });
    }
    m.close();
    onDone?.();
    revealDialog({
      title: `เพิ่ม ${r.data.name} แล้ว`,
      intro: `ส่งข้อมูลนี้ให้ผู้ใช้โดยตรง รหัสผ่านใช้ได้ครั้งเดียวและต้องเปลี่ยนตอนเข้าครั้งแรก${platform ? ' จากนั้นต้องตั้ง 2FA' : ''}`,
      items: [{ label: 'หน้าเข้าสู่ระบบ', value: `${location.origin}/admin` }, { label: 'อีเมล', value: r.data.email }, { label: 'รหัสผ่านชั่วคราว', value: r.temporary_password }],
    });
  });
}

function platformUserDialog(u, onDone) {
  const roleUi = platformRoleFields(u.role, u.custom_permissions ?? []);
  const form = h('form', { class: 'form', novalidate: true },
    field('อีเมล', input({ name: 'email', type: 'email', required: true, value: u.email }), 'เปลี่ยนอีเมล สิทธิ์ หรือสถานะแล้ว ผู้ใช้ต้องเข้าระบบใหม่'),
    field('ชื่อ', input({ name: 'name', required: true, maxlength: 150, value: u.name })),
    roleUi.el,
    field('สถานะ', h('select', { class: 'inp', name: 'status' },
      h('option', { value: 'active', text: 'ใช้งาน', selected: u.status === 'active' }),
      h('option', { value: 'disabled', text: 'ปิดใช้งาน (ออกจากระบบทุกเครื่องทันที)', selected: u.status !== 'active' }))),
    formMsg(),
    h('div', { class: 'modal-foot' }, h('button', { class: 'btn primary', type: 'submit' }, 'บันทึก')));
  const m = modal({ title: `แก้ไข ${u.name}`, content: form });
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
    if (fd.get('status') !== u.status) body.status = fd.get('status');
    if (Object.keys(body).length) await api(`/platform-users/${u.id}`, { method: 'PATCH', body });
    m.close();
    toast('บันทึกแล้ว');
    onDone();
  });
}

function unroutedPage(ctx) {
  const list = h('div');
  renderShell(ctx, pageFrame({ title: 'เงินเข้าที่ยังไม่ระบุร้าน', en: 'Unrouted' },
    h('div', { class: 'callout' },
      h('strong', { text: 'แจ้งเตือนจาก ABA ในกลุ่ม Telegram ที่ยังไม่ได้ผูกกับบัญชีใด' }),
      h('span', { text: 'ระบบเก็บไว้ครบแต่ยังไม่นับให้ร้านไหน เมื่อร้านผูกกลุ่มนั้นกับบัญชี ABA (ด้วยรหัสจับคู่) รายการทั้งหมดของกลุ่มจะย้ายไปที่บัญชีนั้นโดยอัตโนมัติ' })),
    section({ flush: true }, list)));
  fill(list, () => api('/unrouted'), ({ data }) => {
    if (!data.length) return empty('ไม่มีรายการค้าง', 'ทุกกลุ่มที่มีเงินเข้าถูกผูกกับบัญชีแล้ว');
    return h('ul', { class: 'rows' }, data.map((tx) => h('li', { class: 'rowi' },
      h('div', { class: 'amt' }, money(tx.amount, tx.currency), h('small', { text: when(tx.received_at) })),
      h('div', { class: 'main-col' },
        h('div', { class: 'who', text: tx.payer_name || 'ไม่ทราบชื่อผู้จ่าย' }),
        h('div', { class: 'meta' },
          h('span', { text: `ชื่อร้านในแจ้งเตือน: ${tx.notice_name ?? '-'}` }),
          h('span', null, 'กลุ่ม ', h('span', { class: 'mono', text: tx.tg_chat_id ?? '-' })),
          h('span', null, 'Trx ', h('span', { class: 'mono', text: tx.trx_id })))),
      h('div', { class: 'state' }, badge(['ยังไม่ระบุร้าน', 'b-err']),
        can('platform.unrouted.edit') ? h('button', { class: 'btn sm', type: 'button', on: { click: () => moveTxDialog(tx).catch(fail) } }, 'ย้ายไปร้าน') : null))));
  });
}

const ACTIONS = {
  login: 'เข้าสู่ระบบ', 'login.failed': 'ใส่รหัสผ่านผิด', 'login.locked': 'บัญชีถูกล็อก (รหัสผิดหลายครั้ง)', 'login.mfa_failed': 'รหัส 2FA ผิดหลายครั้ง',
  'superadmin.create': 'สร้าง superadmin', 'superadmin.reset_password': 'รีเซ็ตรหัสผ่าน superadmin (จาก server)',
  'superadmin.reset_password_2fa': 'รีเซ็ตรหัสผ่านและ 2FA superadmin (จาก server)',
  'user.create': 'เพิ่มผู้ใช้', 'user.update': 'แก้ไขผู้ใช้', 'user.reset_password': 'รีเซ็ตรหัสผ่านผู้ใช้', 'user.change_password': 'เปลี่ยนรหัสผ่าน',
  'user.2fa_enabled': 'เปิด 2FA', 'user.2fa_disabled': 'ปิด 2FA',
  'merchant.create': 'เพิ่มร้านค้า', 'merchant.update': 'แก้ไขร้านค้า',
  'account.create': 'เพิ่มบัญชี ABA', 'account.update': 'แก้ไขบัญชี ABA', 'account.pairing_code': 'สร้างรหัสจับคู่กลุ่ม',
  'account.auto_group': 'สร้างกลุ่ม Telegram อัตโนมัติ', 'account.telegram_linked': 'ผูกกลุ่ม Telegram', 'account.telegram_unlinked': 'ยกเลิกการผูกกลุ่ม Telegram',
  'api_key.create': 'สร้าง API key', 'api_key.revoke': 'ยกเลิก API key',
  'webhook.update': 'ตั้ง webhook URL', 'webhook.rotate_secret': 'สร้าง webhook secret ใหม่',
  'payment.cancel': 'ยกเลิกคำขอชำระเงิน', 'payment.manual_link': 'ผูกเงินเข้ากับ order ด้วยมือ',
  'report.export': 'ส่งออกรายงาน', 'report.export_global': 'ส่งออกรายงานรวม', 'transactions.export': 'ส่งออกรายการเงินเข้า',
  logout: 'ออกจากระบบ', 'user.profile_update': 'แก้ชื่อตัวเอง', 'user.email_change': 'เปลี่ยนอีเมลตัวเอง', 'user.reset_2fa': 'รีเซ็ต 2FA ผู้ใช้',
  'account.replace_qr': 'เปลี่ยน QR บัญชี ABA', 'api_key.update': 'แก้ไข API key',
  'payment.link': 'ผูกเงินเข้ากับ order', 'payment.unlink': 'ยกเลิกการผูกเงินกับ order',
  'transaction.reviewed': 'ตรวจรายการที่ต้องตรวจแล้ว', 'transaction.moved': 'ย้ายรายการเงินไปร้าน/บัญชีอื่น',
  'telegram.bot_added': 'บอทถูกเพิ่มเข้ากลุ่ม', 'telegram.bot_removed': 'บอทถูกนำออกจากกลุ่ม', 'telegram.pairing_failed': 'ผูกกลุ่มไม่สำเร็จ (รหัสผิด)',
  'system.start': 'ระบบเริ่มทำงาน', 'system.stop': 'ระบบหยุดทำงาน', 'audit.verified': 'ตรวจ log: ถูกต้อง', 'audit.broken': 'ตรวจ log: พบความผิดปกติ',
  'logs.export': 'ส่งออก log',
};
const ACTION_GROUPS = [
  ['', 'ทุกประเภท'], ['login.', 'การเข้าสู่ระบบ (รวมที่ไม่สำเร็จ)'], ['user.', 'ผู้ใช้'], ['merchant.', 'ร้านค้า'], ['account.', 'บัญชี ABA'],
  ['api_key.', 'API key'], ['webhook.', 'Webhook'], ['payment.', 'คำขอชำระเงิน'], ['transaction.', 'รายการเงินเข้า'],
  ['telegram.', 'Telegram'], ['report.', 'รายงาน'], ['audit.', 'การตรวจ log'], ['logs.', 'ส่งออก log'], ['system.', 'ระบบ'],
];
const KIND_LABELS = { console: 'Console', api: 'API', pay: 'หน้าจ่ายเงิน', public: 'อื่นๆ', webhook_out: 'Webhook ขาออก' };
const ACTOR_TYPES = { user: 'คน', api_key: 'API key', system: 'ระบบ' };
const FIELD_LABELS = {
  name: 'ชื่อ', email: 'อีเมล', role: 'บทบาท', permissions: 'สิทธิ์', status: 'สถานะ', webhook_url: 'Webhook URL', khqr_name: 'ชื่อใน QR',
  label: 'ชื่อบัญชี', tg_alerts: 'แจ้งเตือนในกลุ่ม', tg_chat_id: 'กลุ่ม Telegram', ip_allowlist: 'IP ที่อนุญาต', trx_id: 'Trx ID',
  matched_by: 'ผูกโดย', merchant_id: 'ร้าน', account_id: 'บัญชี', totp_enabled: '2FA',
};
const showValue = (v) => {
  if (v == null || v === '') return '-';
  if (typeof v === 'boolean') return v ? 'เปิด' : 'ปิด';
  if (Array.isArray(v)) return v.length ? v.join(', ') : '(ว่าง)';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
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
  const more = h('button', { class: 'btn sm', type: 'button' }, 'โหลดเพิ่ม');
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
  const csvLink = h('a', { class: 'btn sm', download: '' }, 'ส่งออก CSV');
  const syncCsv = () => csvLink.setAttribute('href', `/admin/api${base}/${tab}.csv?${params()}`);

  const merchantName = (id) => (id == null ? '-' : names.get(id) ?? `#${id}`);
  const statusBadge = (st) => badge(st == null ? ['ไม่มีคำตอบ', 'b-err'] : st >= 500 ? [String(st), 'b-err'] : st >= 400 ? [String(st), 'b-wait'] : [String(st), 'b-ok']);
  const detailBtn = (fn) => h('button', { class: 'btn sm quiet', type: 'button', on: { click: fn } }, 'รายละเอียด');

  const changeRow = (a) => h('tr', null,
    h('td', { class: 'nowrap', text: whenFull(a.at) }),
    h('td', null, h('div', { text: a.actor ?? ACTOR_TYPES[a.actor_type] ?? '-' }), a.actor ? h('div', { class: 'muted small', text: ACTOR_TYPES[a.actor_type] ?? a.actor_type }) : null),
    h('td', null, h('div', { text: ACTIONS[a.action] ?? a.action }), a.target ? h('div', { class: 'muted small mono', text: a.target }) : null),
    mid ? null : h('td', { text: merchantName(a.merchant_id) }),
    h('td', { class: 'mono small', text: a.ip ?? '' }),
    h('td', null, detailBtn(() => changeDetail(a))));
  const requestRow = (r) => h('tr', null,
    h('td', { class: 'nowrap', text: whenFull(r.at) }),
    h('td', null, h('div', { class: 'mono small' }, h('strong', { text: `${r.method} ` }), r.path), h('div', { class: 'muted small', text: [KIND_LABELS[r.kind] ?? r.kind, r.summary].filter(Boolean).join(' · ') })),
    h('td', null, statusBadge(r.status), r.error_code ? h('div', { class: 'muted small mono', text: r.error_code }) : null),
    h('td', null, h('div', { text: r.actor ?? ACTOR_TYPES[r.actor_type] ?? '-' }), r.actor ? h('div', { class: 'muted small', text: ACTOR_TYPES[r.actor_type] ?? '' }) : null),
    h('td', { class: 'r num nowrap', text: r.duration_ms == null ? '-' : `${int(r.duration_ms)} ms` }),
    mid ? null : h('td', { text: merchantName(r.merchant_id) }),
    h('td', null, detailBtn(() => requestDetail(r))));

  function changeDetail(a) {
    const diff = a.changes && typeof a.changes === 'object' ? Object.entries(a.changes) : [];
    modal({
      title: ACTIONS[a.action] ?? a.action,
      content: h('div', { class: 'stack' },
        h('dl', { class: 'kv' },
          h('dt', { text: 'เวลา' }), h('dd', { text: whenFull(a.at) }),
          h('dt', { text: 'ผู้ทำ' }), h('dd', { text: `${a.actor ?? 'ระบบ'} (${ACTOR_TYPES[a.actor_type] ?? a.actor_type})` }),
          a.target ? [h('dt', { text: 'เป้าหมาย' }), h('dd', { class: 'mono', text: a.target })] : null,
          mid ? null : [h('dt', { text: 'ร้าน' }), h('dd', { text: merchantName(a.merchant_id) })],
          a.reason ? [h('dt', { text: 'เหตุผล' }), h('dd', { text: a.reason })] : null,
          a.ip ? [h('dt', { text: 'IP' }), h('dd', { class: 'mono', text: a.ip })] : null,
          a.user_agent ? [h('dt', { text: 'อุปกรณ์' }), h('dd', { class: 'small', text: a.user_agent })] : null),
        diff.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'table diff' },
          h('thead', null, h('tr', null, ['ฟิลด์', 'ค่าเดิม', 'ค่าใหม่'].map((t) => h('th', { text: t })))),
          h('tbody', null, diff.map(([k, v]) => h('tr', null,
            h('td', { text: FIELD_LABELS[k] ?? k }),
            ...(Array.isArray(v)
              ? [h('td', { class: 'old', text: showValue(v[0]) }), h('td', { class: 'new', text: showValue(v[1]) })]
              : [h('td', { colspan: 2, class: 'muted', text: 'เปลี่ยนแล้ว (ไม่แสดงค่าที่เป็นความลับ)' })])))))) : null,
        a.details ? h('details', null, h('summary', { text: 'ข้อมูลเพิ่มเติม' }), h('pre', { class: 'code', text: JSON.stringify(a.details, null, 2) })) : null,
        a.request_id ? h('div', null, h('button', {
          class: 'btn sm', type: 'button',
          on: { click: () => { document.querySelector('dialog.modal[open]')?.close(); showTab('requests', a.request_id); } },
        }, 'ดูคำขอที่ทำรายการนี้')) : null),
    });
  }
  function requestDetail(r) {
    modal({
      title: `${r.method} ${r.path}`,
      content: h('dl', { class: 'kv' },
        h('dt', { text: 'เวลา' }), h('dd', { text: whenFull(r.at) }),
        h('dt', { text: 'ประเภท' }), h('dd', { text: KIND_LABELS[r.kind] ?? r.kind }),
        h('dt', { text: 'ผลลัพธ์' }), h('dd', null, statusBadge(r.status), r.error_code ? ` ${r.error_code}` : ''),
        h('dt', { text: 'ใช้เวลา' }), h('dd', { text: r.duration_ms == null ? '-' : `${int(r.duration_ms)} ms` }),
        h('dt', { text: 'ผู้ทำ' }), h('dd', { text: `${r.actor ?? '-'} ${r.actor_type ? `(${ACTOR_TYPES[r.actor_type] ?? r.actor_type})` : ''}` }),
        r.summary ? [h('dt', { text: 'สรุป' }), h('dd', { text: r.summary })] : null,
        r.ip ? [h('dt', { text: 'IP' }), h('dd', { class: 'mono', text: r.ip })] : null,
        r.user_agent ? [h('dt', { text: 'อุปกรณ์' }), h('dd', { class: 'small', text: r.user_agent })] : null,
        r.request_id ? [h('dt', { text: 'Request ID' }), h('dd', { class: 'mono', text: r.request_id })] : null,
        r.background ? [h('dt', { text: 'หมายเหตุ' }), h('dd', { text: 'การรีเฟรชอัตโนมัติของหน้าจอ' })] : null),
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
          ? ['เวลา', 'ผู้ทำ', 'การกระทำ', mid ? null : 'ร้าน', 'IP', '']
          : ['เวลา', 'คำขอ', 'ผล', 'ผู้ทำ', 'ใช้เวลา', mid ? null : 'ร้าน', ''];
        tbody.replaceChildren();
        box.replaceChildren(data.length
          ? h('div', { class: 'table-wrap' }, h('table', { class: 'table log-table' },
            h('thead', null, h('tr', null, head.filter((t) => t !== null).map((t) => h('th', { class: t === 'ใช้เวลา' ? 'r' : null, text: t })))), tbody))
          : empty('ไม่พบรายการ', 'ลองเปลี่ยนช่วงวันที่หรือตัวกรอง'));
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
  const typeSel = h('select', { class: 'inp', 'aria-label': 'ประเภท', on: { change: (e) => { f.type = e.target.value; reload(); } } });
  const resultSel = h('select', { class: 'inp', 'aria-label': 'ผลลัพธ์', on: { change: (e) => { f.result = e.target.value; reload(); } } },
    [['', 'ทุกผลลัพธ์'], ['ok', 'สำเร็จ'], ['rejected', 'ถูกปฏิเสธ (4xx)'], ['error', 'ผิดพลาด (5xx)']].map(([v, t]) => h('option', { value: v, text: t })));
  const bgBox = h('label', { class: 'check' },
    h('input', { type: 'checkbox', on: { change: (e) => { f.background = e.target.checked; reload(); } } }),
    h('span', { text: 'แสดงการรีเฟรชอัตโนมัติ' }));
  const search = h('input', {
    class: 'inp', type: 'search', placeholder: 'ค้นหา IP, order, Trx, request id', value: f.q, 'aria-label': 'ค้นหา',
    on: { change: (e) => { f.q = e.target.value; reload(); } },
  });
  const actorSel = h('select', { class: 'inp', 'aria-label': 'ผู้ทำ', on: { change: (e) => { f.actor = e.target.value; reload(); } } },
    [['', 'ผู้ทำทั้งหมด'], ['user', 'คน'], ['api_key', 'API key'], ['system', 'ระบบ']].map(([v, t]) => h('option', { value: v, text: t })));
  const merchantSel = mid ? null : h('select', { class: 'inp', 'aria-label': 'ร้าน', on: { change: (e) => { f.merchant = e.target.value; reload(); } } },
    h('option', { value: '', text: 'ทุกร้าน' }));
  if (merchantSel) loadMerchants().then((ms) => merchantSel.append(...ms.map((m) => h('option', { value: m.id, text: m.name })))).catch(() => {});
  const fillTypes = () => {
    const opts = tab === 'changes' ? ACTION_GROUPS : [['', 'ทุกประเภท'], ...Object.entries(KIND_LABELS).filter(([k]) => !mid || can('audit.view') || ['api', 'webhook_out'].includes(k))];
    typeSel.replaceChildren(...opts.map(([v, t]) => h('option', { value: v, text: t })));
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
  for (const [key, label] of [['changes', 'การเปลี่ยนแปลง'], ['requests', 'คำขอ']]) {
    if (key === 'changes' && !canChanges) continue;
    tabs.append(h('button', { class: 'tab', type: 'button', role: 'tab', 'data-tab': key, 'aria-selected': String(tab === key), on: { click: () => showTab(key) } }, label));
  }

  // integrity of the change log (superadmin)
  const chain = mid ? null : h('div', { class: 'chain' });
  if (chain) {
    const status = h('span', { class: 'muted', text: 'ตรวจว่ามีใครแก้หรือลบ log หรือไม่: ระบบตรวจเองทุกวัน หรือกดตรวจตอนนี้' });
    const btn = h('button', { class: 'btn sm', type: 'button' }, 'ตรวจตอนนี้');
    btn.addEventListener('click', async () => {
      busy(btn, true);
      try {
        const { data } = await api('/logs/verify', { method: 'POST' });
        status.replaceChildren(data.ok
          ? badge([`ถูกต้องทั้งหมด (ตรวจ ${int(data.checked)} แถว)`, 'b-ok'])
          : badge([`พบความผิดปกติ ${int(data.breakCount)} แถว (แถวแรก #${data.brokenAt} ${data.reason})`, 'b-err']));
        if (tab === 'changes') reload();
      } catch (err) {
        fail(err);
      } finally {
        busy(btn, false);
      }
    });
    chain.append(h('strong', { text: 'ความถูกต้องของ log' }), status, btn);
  }

  renderShell(ctx, pageFrame({ title: 'บันทึก (log)', en: 'Logs', crumb: mid ? crumbFor(ctx) : null, actions: csvLink },
    h('p', { class: 'note', text: mid
      ? 'ทุกการเปลี่ยนแปลงในร้านนี้ (ใคร ทำอะไร เมื่อไร ค่าเดิมและค่าใหม่) และทุกคำขอที่เข้ามา แก้ไขหรือลบไม่ได้'
      : 'ทุกการเปลี่ยนแปลงในระบบและทุกคำขอที่เข้ามา บันทึกการเปลี่ยนแปลงแก้ไขหรือลบไม่ได้ บันทึกคำขอเก็บตามจำนวนวันที่ตั้งไว้' }),
    chain,
    tabs,
    h('div', { class: 'filters' }, rangePicker(reload), merchantSel, actorSel, typeSel, resultSel, search, bgBox),
    section({ flush: true }, box, h('div', { class: 'more' }, more))));
  fillTypes();
  reload();
}

function systemPage(ctx) {
  const slot = h('div');
  renderShell(ctx, pageFrame({ title: 'สถานะระบบ', en: 'System' }, slot));
  const render = (d) => {
    const bot = d.telegram?.bot;
    const rowsKv = (pairs) => h('dl', { class: 'kv' }, pairs.filter(Boolean).flatMap(([k, v]) => [h('dt', { text: k }), h('dd', null, v)]));
    return h('div', { class: 'stack' },
      section({ title: 'บอท Telegram ของระบบ', en: 'Platform bot' },
        bot ? rowsKv([
          ['บอท', d.bot ? h('a', { href: safeHref(`https://t.me/${d.bot.username}`), target: '_blank', rel: 'noopener', text: `@${d.bot.username}` }) : 'กำลังเชื่อมต่อ'],
          ['สถานะ', badge(bot.polling ? ['กำลังรับข้อความ', 'b-ok'] : ['หยุด', 'b-err'])],
          ['ข้อความ ABA ที่รับ', int(bot.received)],
          ['ในกลุ่มที่ยังไม่ผูก', int(bot.unrouted)],
          ['ข้อความปลอมที่ถูกทิ้ง', int(bot.ignoredUntrusted)],
          ['อัปเดตล่าสุด', whenFull(bot.lastUpdateAt)],
          bot.lastError ? ['ข้อผิดพลาดล่าสุด', h('span', { class: 'mono', text: bot.lastError })] : null,
        ]) : h('p', { class: 'callout warn', text: 'ยังไม่ได้ตั้ง TG_BOT_TOKEN บน server ระบบจึงยังไม่อ่านแจ้งเตือน ABA' })),
      section({ title: 'สร้างกลุ่ม Telegram อัตโนมัติ', en: 'Auto groups' },
        d.auto_groups === 'ready'
          ? h('p', { class: 'callout ok', text: 'พร้อมใช้: ร้านค้ากดสร้างกลุ่มได้เองในหน้าบัญชี ABA' })
          : h('div', { class: 'callout' }, h('span', { text: 'ปิดอยู่ ร้านค้าใช้รหัสจับคู่ (/pair) กับกลุ่มที่สร้างเองแทน' }),
            h('span', { class: 'muted small', text: 'เปิดได้โดยตั้ง TG_API_ID / TG_API_HASH ของบัญชี Telegram สำหรับระบบ แล้วรัน npm run tg:login บน server หนึ่งครั้ง' }))),
      section({ title: 'Server' }, rowsKv([['ทำงานต่อเนื่อง', `${Math.floor(d.uptime_sec / 3600)} ชม. ${Math.floor((d.uptime_sec % 3600) / 60)} นาที`]])));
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
        mfaSlot.replaceChildren(h('p', { class: 'callout ok', text: 'เปิดอยู่ (superadmin และทีมงานแพลตฟอร์มต้องเปิดตลอดเวลา)' }));
        return;
      }
      const form = h('form', { class: 'form', novalidate: true },
        h('p', { class: 'callout ok', text: 'เปิดอยู่: ทุกครั้งที่เข้าสู่ระบบต้องใส่รหัสจากแอป' }),
        h('div', { class: 'row' },
          h('div', { class: 'grow' }, field('รหัสผ่าน', input({ name: 'password', type: 'password', autocomplete: 'current-password', required: true }))),
          h('div', { class: 'grow' }, field('รหัส 2FA', input({ name: 'code', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 6, required: true })))),
        formMsg(),
        h('div', null, h('button', { class: 'btn danger', type: 'submit' }, 'ปิด 2FA')));
      onSubmit(form, async (fd) => {
        await api('/me/totp/disable', { method: 'POST', body: { password: fd.get('password'), code: fd.get('code') } });
        await reloadMe();
        toast('ปิด 2FA แล้ว');
        renderMfa();
      });
      mfaSlot.replaceChildren(form);
    } else {
      mfaSlot.replaceChildren(
        h('p', { class: 'note', text: 'แนะนำให้เปิด: ถ้ารหัสผ่านรั่ว คนอื่นก็ยังเข้าบัญชีไม่ได้ถ้าไม่มีมือถือของคุณ' }),
        h('div', null, h('button', {
          class: 'btn primary', type: 'button',
          on: { click: () => mfaSlot.replaceChildren(totpSetup(async () => { await reloadMe(); renderMfa(); })) },
        }, 'เปิด 2FA')));
    }
  };
  const nameForm = h('form', { class: 'form', novalidate: true },
    field('ชื่อที่แสดง', input({ name: 'name', value: u.name, required: true, maxlength: 150 })),
    formMsg(),
    h('div', null, h('button', { class: 'btn', type: 'submit' }, 'บันทึกชื่อ')));
  onSubmit(nameForm, async (fd) => {
    await api('/me', { method: 'PATCH', body: { name: String(fd.get('name')).trim() } });
    await reloadMe();
    toast('บันทึกชื่อแล้ว');
    route();
  });
  const emailForm = h('form', { class: 'form', novalidate: true },
    field('อีเมลใหม่', input({ name: 'email', type: 'email', required: true, autocomplete: 'email' })),
    field('รหัสผ่านปัจจุบัน', input({ name: 'password', type: 'password', required: true, autocomplete: 'current-password' })),
    u.totp_enabled ? field('รหัส 2FA', input({ name: 'code', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 6, required: true })) : null,
    formMsg(),
    h('div', null, h('button', { class: 'btn', type: 'submit' }, 'เปลี่ยนอีเมล')));
  onSubmit(emailForm, async (fd) => {
    const body = { email: String(fd.get('email')).trim(), password: fd.get('password') };
    if (fd.get('code')) body.code = String(fd.get('code')).trim();
    await api('/me/email', { method: 'POST', body });
    await reloadMe();
    toast('เปลี่ยนอีเมลแล้ว ครั้งต่อไปให้เข้าระบบด้วยอีเมลใหม่ อุปกรณ์อื่นถูกออกจากระบบ');
    route();
  });
  renderShell(ctx, pageFrame({ title: 'บัญชีของฉัน', en: 'My account' },
    h('div', { class: 'split' },
      section({ title: 'ข้อมูล' }, h('div', { class: 'stack' }, h('dl', { class: 'kv' },
        h('dt', { text: 'อีเมล' }), h('dd', { text: u.email }),
        h('dt', { text: 'บทบาท' }), h('dd', { text: roleLabel(u.role) }),
        S.me.merchant ? [h('dt', { text: 'ร้านค้า' }), h('dd', null, S.me.merchant.name, ' ', h('span', { class: 'mono muted', text: S.me.merchant.code }))] : null),
      nameForm)),
      section({ title: 'เปลี่ยนอีเมลที่ใช้เข้าระบบ' }, emailForm)),
    h('div', { class: 'split' },
      section({ title: 'เปลี่ยนรหัสผ่าน' }, passwordForm({ onDone: () => toast('เปลี่ยนรหัสผ่านแล้ว อุปกรณ์อื่นถูกออกจากระบบ') })),
      section({ title: 'ยืนยันตัวตน 2 ขั้นตอน', en: '2FA' }, mfaSlot))));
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
    field('ชื่อร้าน', input({ name: 'name', value: merchant.name, required: true, maxlength: 150 }), `รหัสร้าน ${merchant.code} ไม่เปลี่ยน`),
    formMsg(),
    h('div', { class: 'modal-foot' }, h('button', { class: 'btn primary', type: 'submit' }, 'บันทึก')));
  const m = modal({ title: 'แก้ชื่อร้าน', content: form });
  onSubmit(form, async (fd) => {
    await api(url, { method: 'PATCH', body: { name: String(fd.get('name')).trim() } });
    S.merchantCache.delete(merchant.id);
    S.merchants = null;
    if (!isPlatformSide()) await reloadMe();
    m.close();
    toast('บันทึกชื่อร้านแล้ว');
    onDone();
  });
}

const crumbFor = (ctx) => (isPlatformSide()
  ? h('span', null, can('platform.merchants.view') ? h('a', { href: '#/merchants' }, 'ร้านค้า') : 'ร้านค้า', ' / ', ctx.merchant.name)
  : null);

function merchantOverview(ctx) {
  const ledger = h('div');
  const attn = h('div');
  const setup = h('div');
  const latest = h('div');
  const chartSlot = h('div');
  const soundBtn = h('button', { class: 'btn sm quiet', type: 'button', 'aria-pressed': String(S.sound) }, S.sound ? 'เสียงแจ้งเตือน: เปิด' : 'เสียงแจ้งเตือน: ปิด');
  soundBtn.addEventListener('click', () => {
    S.sound = !S.sound;
    localStorage.setItem('console.sound', S.sound ? 'on' : 'off');
    soundBtn.setAttribute('aria-pressed', String(S.sound));
    soundBtn.textContent = S.sound ? 'เสียงแจ้งเตือน: เปิด' : 'เสียงแจ้งเตือน: ปิด';
    if (S.sound) chime();
  });
  const live = h('span', { class: 'live on' }, h('i'), h('span', { text: 'อัปเดตอัตโนมัติ' }));
  const renameBtn = can('merchant.manage') ? h('button', { class: 'btn sm', type: 'button', on: { click: () => renameMerchant(ctx.merchant) } }, 'แก้ชื่อร้าน') : null;
  renderShell(ctx, pageFrame({ title: ctx.merchant.name, en: `ภาพรวม · ${ctx.merchant.code}`, crumb: crumbFor(ctx), actions: [live, can('transactions.view') ? soundBtn : null, renameBtn] },
    setup,
    h('div', { class: 'split' },
      section({ title: 'เงินเข้า', en: 'Received' }, ledger),
      section({ title: 'สถานะวันนี้', en: 'Today' }, attn)),
    can('transactions.view') ? section({ title: 'เงินเข้าล่าสุด', en: 'Latest', flush: true, aside: h('a', { href: `#${ctx.base}/transactions` }, 'ดูทั้งหมด') }, latest) : null,
    can('reports.view') ? section({ title: 'แนวโน้ม 30 วัน', en: 'Trend' }, chartSlot) : null));

  setupChecklist(ctx, setup);
  let lastTopId = null;
  const refresh = (again = false) => {
    fill(ledger, () => api(`${ctx.base}/summary`), ({ data }) => {
      attn.replaceChildren(attention([
        { n: data.requests.pending, tone: 'warn', text: 'คำขอชำระเงินที่รอลูกค้าจ่าย', href: can('payments.view') ? `${ctx.base}/payments` : null },
        { n: data.requests.paid_today, text: 'order ที่ชำระแล้ววันนี้' },
        { n: data.flagged_today, tone: 'err', text: 'รายการที่ต้องตรวจ (ชื่อร้านไม่ตรงกับบัญชี)', hint: 'ไม่ถูกจับคู่อัตโนมัติ ตรวจแล้วกด "ตรวจแล้ว" หรือ "ผูกกับ order" ในหน้าเงินเข้า' },
        { n: data.unlinked_today, text: 'เงินเข้าวันนี้ที่ไม่ได้มาจากคำขอชำระเงิน', hint: 'เช่น ลูกค้าสแกน QR ร้านโดยตรง' },
      ]));
      if (!data.requests.pending && !data.requests.paid_today && !data.flagged_today && !data.unlinked_today) {
        attn.replaceChildren(h('p', { class: 'callout', text: 'วันนี้ยังไม่มีความเคลื่อนไหว' }));
      }
      return moneyLedger(data);
    }, { refresh: again });
    if (can('transactions.view')) {
      fill(latest, () => api(`${ctx.base}/transactions?limit=10`), ({ data }) => {
        if (!data.length) return empty('ยังไม่มีเงินเข้า', 'เมื่อลูกค้าจ่ายผ่าน KHQR รายการจะขึ้นที่นี่ภายในไม่กี่วินาที');
        const fresh = lastTopId == null ? new Set() : new Set(data.filter((t) => t.id > lastTopId).map((t) => t.id));
        if (fresh.size) chime();
        lastTopId = Math.max(lastTopId ?? 0, ...data.map((t) => t.id));
        return h('ul', { class: 'rows' }, data.map((t) => txRow(t, { fresh: fresh.has(t.id) })));
      }, { refresh: again });
    }
  };
  refresh();
  if (can('reports.view')) {
    const range = rangeOf('30d');
    fill(chartSlot, () => api(`${ctx.base}/daily?from=${range.from}&to=${range.to}`), ({ rows }) => charts(rows, range));
  }
  ctx.every(10_000, () => refresh(true));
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
      { done: accounts.length > 0, title: 'เพิ่มบัญชี ABA', body: 'อัปโหลดรูป QR ร้าน (KHQR) จากแอป ABA', href: `${ctx.base}/accounts` },
      { done: accounts.some((a) => a.telegram.linked), title: 'ผูกกลุ่ม Telegram กับบัญชี', body: 'ให้ระบบสร้างกลุ่มให้ หรือใช้รหัสจับคู่กับกลุ่มที่มีอยู่', href: `${ctx.base}/accounts` },
      { done: accounts.some((a) => a.status === 'active'), title: 'ตั้งแอป ABA ให้ส่งแจ้งเตือนเข้ากลุ่ม', body: 'เมื่อบอท ABA อยู่ในกลุ่ม บัญชีจะพร้อมรับเงินทันที', href: `${ctx.base}/accounts` },
      keys ? { done: keys.some((k) => k.status === 'active'), title: 'สร้าง API key ให้เว็บไซต์', body: 'เว็บไซต์ใช้สร้าง QR ตามยอดของแต่ละ order และเช็กสถานะ', href: `${ctx.base}/developers` } : null,
      hook ? { done: Boolean(hook.url && hook.secret_set), title: 'ตั้ง webhook (แนะนำ)', body: 'ให้ระบบแจ้งเว็บไซต์ทันทีเมื่อ order ถูกชำระ', href: `${ctx.base}/developers` } : null,
    ].filter(Boolean);
    if (!ctx.alive() || steps.every((x) => x.done)) return;
    const firstOpen = steps.findIndex((x) => !x.done);
    slot.replaceChildren(section({ title: 'เริ่มรับเงิน', en: 'Setup', aside: `${steps.filter((x) => x.done).length}/${steps.length} ขั้นตอน` },
      h('ol', { class: 'steps' }, steps.map((x, i) => h('li', { class: x.done ? 'done' : i === firstOpen ? 'now' : '' },
        h('div', null, h('span', { class: 'step-title', text: x.title }), x.done ? null : h('span', { class: 'step-body', text: x.body }),
          !x.done && i === firstOpen ? h('div', null, h('a', { class: 'btn sm primary', href: `#${x.href}` }, 'ทำขั้นตอนนี้')) : null))))));
  } catch (err) {
    fail(err);
  }
}

function listPager({ slot, load, renderItem, emptyView, wrapClass = 'rows' }) {
  let before = null;
  const list = h('ul', { class: wrapClass });
  const more = h('button', { class: 'btn sm', type: 'button' }, 'โหลดเพิ่ม');
  const moreBox = h('div', { class: 'more', hidden: true }, more);
  const page = async (first) => {
    busy(more, true);
    try {
      const rows = await load(first ? null : before);
      if (first) {
        list.replaceChildren();
        slot.replaceChildren(rows.length ? h('div', null, list, moreBox) : emptyView());
      }
      for (const r of rows) list.append(renderItem(r));
      before = rows.length ? rows[rows.length - 1].row_id ?? rows[rows.length - 1].id : before;
      moreBox.hidden = rows.length < 50;
    } catch (err) {
      if (!err.handled) (first ? slot.replaceChildren(errorBox(err, () => page(true))) : fail(err));
    } finally {
      busy(more, false);
    }
  };
  more.addEventListener('click', () => page(false));
  return { reload: () => {
    slot.replaceChildren(skeleton());
    return page(true);
  } };
}

async function accountOptions(ctx) {
  if (!can('accounts.view')) return [];
  return (await api(`${ctx.base}/accounts`)).data;
}

async function transactionsPage(ctx) {
  const slot = h('div');
  const filters = { status: 'all', account: '' };
  const qs = () => {
    const r = currentRange();
    const q = new URLSearchParams({ status: filters.status, from: r.from, to: r.to });
    if (filters.account) q.set('account_id', filters.account);
    return q;
  };
  const pager = listPager({
    slot,
    load: async (before) => {
      const q = qs();
      if (before) q.set('before_id', before);
      return (await api(`${ctx.base}/transactions?${q}`)).data;
    },
    renderItem: (t) => txRow(t, { mid: ctx.mid }),
    emptyView: () => empty('ไม่มีรายการในช่วงนี้', 'ลองเปลี่ยนช่วงวันที่หรือตัวกรอง'),
  });
  const csv = can('transactions.export') ? h('a', { class: 'btn', href: '#', download: '' }, 'ส่งออก CSV') : null;
  const reload = () => {
    if (csv) csv.href = `/admin/api${ctx.base}/transactions.csv?${qs()}`;
    pager.reload();
  };
  const statusChips = [['all', 'ทั้งหมด'], ['linked', 'ผูก order แล้ว'], ['unlinked', 'ยังไม่ผูก order'], ['flagged', 'ต้องตรวจ'], ['reviewed', 'ตรวจแล้ว']].map(([key, label]) =>
    h('button', {
      class: 'chip', type: 'button', 'aria-pressed': String(filters.status === key), 'data-k': key,
      on: {
        click: (e) => {
          filters.status = key;
          for (const c of e.currentTarget.parentElement.children) c.setAttribute('aria-pressed', String(c.dataset.k === key));
          reload();
        },
      },
    }, label));
  const accounts = await accountOptions(ctx).catch(() => []);
  if (!ctx.alive()) return;
  const accountSel = accounts.length > 1 ? h('select', { class: 'inp', 'aria-label': 'บัญชี', on: { change: (e) => { filters.account = e.target.value; reload(); } } },
    h('option', { value: '', text: 'ทุกบัญชี' }), accounts.map((a) => h('option', { value: a.id, text: a.label }))) : null;
  renderShell(ctx, pageFrame({ title: 'เงินเข้า', en: 'Transactions', crumb: crumbFor(ctx), actions: csv },
    rangePicker(reload),
    h('div', { class: 'toolbar' }, h('div', { class: 'chips', role: 'group', 'aria-label': 'สถานะ' }, statusChips), h('span', { class: 'spacer' }), accountSel),
    section({ flush: true }, slot)));
  reload();
}

async function paymentsPage(ctx) {
  const slot = h('div');
  const filters = { status: '', account: '' };
  const pager = listPager({
    slot,
    load: async (before) => {
      const q = new URLSearchParams();
      if (filters.status) q.set('status', filters.status);
      if (filters.account) q.set('account_id', filters.account);
      if (before) q.set('before_id', before);
      return (await api(`${ctx.base}/payments?${q}`)).data;
    },
    renderItem: (p) => paymentRow(p, ctx.mid),
    emptyView: () => empty('ยังไม่มีคำขอชำระเงิน', 'คำขอถูกสร้างจากเว็บไซต์ของร้านผ่าน API เท่านั้น ดูวิธีเชื่อมต่อในหน้า "เชื่อมต่อเว็บไซต์"'),
  });
  const chips = [['', 'ทั้งหมด'], ['pending', 'รอจ่าย'], ['paid', 'ชำระแล้ว'], ['expired', 'หมดอายุ'], ['cancelled', 'ยกเลิก']].map(([key, label]) =>
    h('button', {
      class: 'chip', type: 'button', 'aria-pressed': String(filters.status === key), 'data-k': key,
      on: {
        click: (e) => {
          filters.status = key;
          for (const c of e.currentTarget.parentElement.children) c.setAttribute('aria-pressed', String(c.dataset.k === key));
          pager.reload();
        },
      },
    }, label));
  const accounts = await accountOptions(ctx).catch(() => []);
  if (!ctx.alive()) return;
  const accountSel = accounts.length > 1 ? h('select', { class: 'inp', 'aria-label': 'บัญชี', on: { change: (e) => { filters.account = e.target.value; pager.reload(); } } },
    h('option', { value: '', text: 'ทุกบัญชี' }), accounts.map((a) => h('option', { value: a.id, text: a.label }))) : null;
  renderShell(ctx, pageFrame({ title: 'คำขอชำระเงิน', en: 'Payment requests', crumb: crumbFor(ctx) },
    h('p', { class: 'note', text: 'แต่ละคำขอมียอดที่ไม่ซ้ำกับคำขออื่นที่รอจ่ายในบัญชีเดียวกัน (ปรับไม่กี่เซ็นต์) ระบบจึงรู้ว่าเงินที่เข้ามาเป็นของ order ไหนโดยไม่ต้องใช้สลิป' }),
    h('div', { class: 'toolbar' }, h('div', { class: 'chips', role: 'group', 'aria-label': 'สถานะ' }, chips), h('span', { class: 'spacer' }), accountSel),
    section({ flush: true }, slot)));
  pager.reload();
}

function merchantReports(ctx) {
  const chartSlot = h('div');
  const table = h('div');
  const csv = can('reports.export') ? h('a', { class: 'btn', href: '#', download: '' }, 'ส่งออก CSV') : null;
  const load = async (range) => {
    if (csv) csv.href = `/admin/api${ctx.base}/daily.csv?from=${range.from}&to=${range.to}`;
    for (const slot of [chartSlot, table]) {
      if (slot.firstChild) slot.classList.add('loading');
      else slot.replaceChildren(skeleton(2));
    }
    try {
      const { rows } = await api(`${ctx.base}/daily?from=${range.from}&to=${range.to}`);
      chartSlot.replaceChildren(charts(rows, range));
      table.replaceChildren(dailyTable(rows));
    } catch (err) {
      if (!err.handled) for (const slot of [chartSlot, table]) slot.replaceChildren(errorBox(err, () => load(range)));
    } finally {
      chartSlot.classList.remove('loading');
      table.classList.remove('loading');
    }
  };
  renderShell(ctx, pageFrame({ title: 'รายงาน', en: 'Reports', crumb: crumbFor(ctx), actions: csv },
    rangePicker(load),
    section({ title: 'แนวโน้ม' }, chartSlot),
    section({ title: 'รายวันตามบัญชี', flush: true }, table)));
  load(currentRange());
}

function dailyTable(rows) {
  if (!rows.length) return empty('ยังไม่มีเงินเข้าในช่วงนี้');
  const totals = totalsByCurrency(rows);
  return h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
    h('thead', null, h('tr', null, ['วันที่', 'บัญชี', 'สกุลเงิน', 'รายการ', 'ยอดรวม', 'ผูก order', 'ยอดที่ผูก order'].map((t, i) => h('th', { class: i >= 3 ? 'r' : null, text: t })))),
    h('tbody', null, rows.map((r) => h('tr', null,
      h('td', { class: 'nowrap', text: F.dayLong.format(new Date(`${r.day}T12:00:00Z`)) }),
      h('td', { text: r.account_label ?? '-' }),
      h('td', { text: r.currency }),
      h('td', { class: 'r num', text: int(r.count) }),
      h('td', { class: 'money', text: money(r.total, r.currency) }),
      h('td', { class: 'r num', text: int(r.linked_count) }),
      h('td', { class: 'money', text: money(r.linked_total, r.currency) })))),
    h('tfoot', null, totals.map(([cur, t]) => h('tr', null,
      h('td', { text: 'รวม' }), h('td'), h('td', { text: cur }), h('td', { class: 'r num', text: int(t.count) }), h('td', { class: 'money', text: money(t.total, cur) }),
      h('td', { class: 'r num', text: int(t.linked_count) }), h('td', { class: 'money', text: money(t.linked_total, cur) }))))));
}

// ----- accounts + Telegram -----

function accountsPage(ctx) {
  const slot = h('div');
  const pairing = new Map(); // account id -> { code, expires }
  const manage = can('accounts.manage');
  const addBtn = manage ? h('button', { class: 'btn primary', type: 'button', on: { click: () => addAccountDialog(ctx, reload) } }, 'เพิ่มบัญชี ABA') : null;
  renderShell(ctx, pageFrame({ title: 'บัญชี ABA และ Telegram', en: 'Accounts', crumb: crumbFor(ctx), actions: addBtn },
    h('p', { class: 'note', text: 'แต่ละบัญชี ABA ต้องมีกลุ่ม Telegram ของตัวเองที่บอท ABA ส่งแจ้งเตือนเงินเข้า ระบบอ่านแจ้งเตือนจากกลุ่มนั้นแล้วจับคู่กับคำขอชำระเงินของบัญชีนั้นเท่านั้น' }),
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
        : empty('ยังไม่มีบัญชี ABA', manage ? 'กด "เพิ่มบัญชี ABA" แล้วอัปโหลดรูป QR ร้านจากแอป ABA' : 'ให้เจ้าของร้านเพิ่มบัญชี'));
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
          h('li', null, h('div', null, h('span', { class: 'step-title' }, 'เพิ่มบอท ', bot ? h('a', { href: safeHref(`https://t.me/${bot}`), target: '_blank', rel: 'noopener', text: `@${bot}` }) : 'ของระบบ', ' เข้ากลุ่มที่ได้รับแจ้งเตือน ABA'),
            h('span', { class: 'step-body', text: 'แล้วตั้งบอทเป็นผู้ดูแลกลุ่ม (Admin) เพื่อให้อ่านข้อความของบอท ABA ได้' }))),
          h('li', null, h('div', null, h('span', { class: 'step-title', text: 'ส่งข้อความนี้ในกลุ่ม' }),
            h('div', { class: 'cmd' }, h('code', { text: cmd }), h('button', { class: 'btn sm', type: 'button', on: { click: () => copy(cmd) } }, 'คัดลอก')),
            h('span', { class: 'step-body', text: `รหัสใช้ได้ ${p.minutes} นาที และใช้ได้ครั้งเดียว` }))),
          h('li', null, h('div', null, h('span', { class: 'step-title', text: 'รอสักครู่' }), h('span', { class: 'step-body', text: 'บอทจะตอบในกลุ่ม และหน้านี้จะอัปเดตเองเมื่อผูกสำเร็จ' })))),
        bot ? null : h('p', { class: 'callout warn', text: 'บอทของระบบยังไม่เชื่อมต่อ แจ้งผู้ดูแลระบบ' }));
    } else if (manage) {
      const autoBtn = S.features.auto_groups ? h('button', {
        class: 'btn primary sm', type: 'button',
        on: {
          click: async (e) => {
            busy(e.currentTarget, true);
            await action(() => api(`${ctx.base}/accounts/${a.id}/auto-group`, { method: 'POST' }), 'สร้างกลุ่มแล้ว');
          },
        },
      }, 'สร้างกลุ่มให้อัตโนมัติ') : null;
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
      }, 'ใช้กลุ่มที่มีอยู่ (รหัสจับคู่)');
      step1Body = h('div', { class: 'actions' }, autoBtn, pairBtn);
    } else {
      step1Body = h('span', { class: 'step-body', text: 'ให้ผู้ที่มีสิทธิ์จัดการบัญชีผูกกลุ่ม' });
    }
  } else {
    step1Body = h('span', { class: 'step-body' }, `กลุ่ม "${a.telegram.title ?? a.telegram.chat_id}"`,
      a.telegram.invite_link ? [' · ', h('a', { href: safeHref(a.telegram.invite_link), target: '_blank', rel: 'noopener' }, 'ลิงก์เข้ากลุ่ม')] : null);
  }

  // step 2: ABA notifications into that group
  const step2Body = linked && !connected
    ? h('div', { class: 'stack' },
      a.telegram.invite_link ? h('span', { class: 'step-body' }, 'เข้ากลุ่มด้วย ', h('a', { href: safeHref(a.telegram.invite_link), target: '_blank', rel: 'noopener' }, 'ลิงก์นี้'), ' ก่อน (บัญชี Telegram ที่ใช้กับแอป ABA)') : null,
      h('span', { class: 'step-body', text: `ในแอป ABA เปิดการแจ้งเตือนรายการเข้าทาง Telegram ของบัญชี ${a.khqr_name} แล้วเลือกส่งเข้ากลุ่ม "${a.telegram.title ?? ''}"` }),
      h('span', { class: 'step-body', text: 'เมื่อบอท ABA เข้ากลุ่มหรือมีเงินเข้ารายการแรก บัญชีจะเปลี่ยนเป็น "พร้อมรับเงิน" เอง' }))
    : connected ? h('span', { class: 'step-body', text: `เชื่อมแล้ว ${whenFull(a.aba_connected_at)}` }) : null;

  const steps = h('ol', { class: 'steps' },
    h('li', { class: linked ? 'done' : 'now' }, h('div', null, h('span', { class: 'step-title', text: 'ผูกกลุ่ม Telegram' }), step1Body)),
    h('li', { class: connected ? 'done' : linked ? 'now' : '' }, h('div', null, h('span', { class: 'step-title', text: 'ส่งแจ้งเตือน ABA เข้ากลุ่ม' }), step2Body)),
    h('li', { class: a.status === 'active' ? 'done' : '' }, h('div', null, h('span', { class: 'step-title', text: 'พร้อมรับเงินผ่านเว็บไซต์' }),
      a.status === 'active' ? h('span', { class: 'step-body' }, 'สร้างคำขอผ่าน API ด้วย ', h('code', { class: 'mono', text: `account_id: ${a.id}` })) : null)));

  const controls = manage ? h('div', { class: 'actions' },
    h('label', { class: 'check' },
      h('input', { type: 'checkbox', checked: a.telegram.alerts, on: { change: (e) => action(() => api(`${ctx.base}/accounts/${a.id}`, { method: 'PATCH', body: { tg_alerts: e.target.checked } }), 'บันทึกแล้ว') } }),
      h('span', { text: 'แจ้งในกลุ่มเมื่อ order ชำระแล้ว' })),
    h('span', { class: 'spacer' }),
    h('button', { class: 'btn sm', type: 'button', on: { click: () => renameAccount(ctx, a, reload) } }, 'เปลี่ยนชื่อ'),
    h('button', { class: 'btn sm', type: 'button', on: { click: () => replaceQrDialog(ctx, a, reload) } }, 'เปลี่ยน QR'),
    linked ? h('button', {
      class: 'btn sm', type: 'button',
      on: {
        click: async () => {
          if (await confirmDialog(`ยกเลิกการผูกกลุ่ม "${a.telegram.title ?? ''}" กับบัญชี ${a.label}? บัญชีจะรับเงินผ่านเว็บไซต์ไม่ได้จนกว่าจะผูกกลุ่มใหม่`, { title: 'ยกเลิกการผูกกลุ่ม', confirm: 'ยกเลิกการผูก', danger: true })) {
            action(() => api(`${ctx.base}/accounts/${a.id}/unlink`, { method: 'POST' }), 'ยกเลิกการผูกแล้ว');
          }
        },
      },
    }, 'ยกเลิกการผูกกลุ่ม') : null,
    h('button', {
      class: `btn sm${a.status === 'disabled' ? '' : ' danger'}`, type: 'button',
      on: {
        click: async () => {
          const disable = a.status !== 'disabled';
          if (disable && !(await confirmDialog(`ปิดใช้งานบัญชี ${a.label}? เว็บไซต์จะสร้างคำขอชำระเงินกับบัญชีนี้ไม่ได้ (เงินที่เข้ามายังถูกบันทึก)`, { title: 'ปิดใช้งานบัญชี', confirm: 'ปิดใช้งาน', danger: true }))) return;
          action(() => api(`${ctx.base}/accounts/${a.id}`, { method: 'PATCH', body: { status: disable ? 'disabled' : 'active' } }), disable ? 'ปิดใช้งานแล้ว' : 'เปิดใช้งานแล้ว');
        },
      },
    }, a.status === 'disabled' ? 'เปิดใช้งาน' : 'ปิดใช้งาน')) : null;

  return h('article', { class: 'acct', 'aria-label': a.label },
    h('div', { class: 'acct-top' },
      h('div', { class: 'acct-name' }, h('h3', { text: a.label }), h('span', { class: 'muted small' }, a.khqr_name, ' · ', h('span', { class: 'mono', text: a.khqr_identity }))),
      badge(ACCOUNT_STATUS[a.status] ?? [a.status, ''])),
    a.status === 'disabled' ? null : steps,
    h('dl', { class: 'kv' },
      h('dt', { text: 'account_id' }), h('dd', { class: 'mono', text: String(a.id) }),
      linked ? [h('dt', { text: 'กลุ่ม Telegram' }), h('dd', null, a.telegram.title ?? '-', ' ', h('span', { class: 'mono muted', text: a.telegram.chat_id }))] : null,
      h('dt', { text: 'แจ้งเตือนล่าสุด' }), h('dd', { text: whenFull(a.last_notification_at) })),
    controls);
}

function renameAccount(ctx, a, reload) {
  const form = h('form', { class: 'form', novalidate: true },
    field('ชื่อบัญชี', input({ name: 'label', value: a.label, required: true, maxlength: 100 })), formMsg(),
    h('div', { class: 'modal-foot' }, h('button', { class: 'btn primary', type: 'submit' }, 'บันทึก')));
  const m = modal({ title: 'เปลี่ยนชื่อบัญชี', content: form });
  onSubmit(form, async (fd) => {
    await api(`${ctx.base}/accounts/${a.id}`, { method: 'PATCH', body: { label: fd.get('label') } });
    m.close();
    reload(true);
  });
}

/** QR image upload (or pasted KHQR text) for an ABA account. body() returns what the API expects. */
function qrInput() {
  let imageData = null;
  const preview = h('img', { class: 'qr-preview', alt: 'ตัวอย่าง QR', hidden: true });
  const fileInput = h('input', { type: 'file', accept: 'image/png,image/jpeg', class: 'sr', id: 'qr-file' });
  const fileLabel = h('label', { class: 'btn sm', for: 'qr-file' }, 'เลือกรูป QR');
  const fileName = h('span', { class: 'muted small', text: 'PNG หรือ JPG ไม่เกิน 5 MB' });
  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    imageData = null;
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
      fileName.textContent = 'ไฟล์ใหญ่เกิน 5 MB';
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
      h('div', { class: 'field' }, h('span', { text: 'QR ร้านจากแอป ABA (KHQR)' }),
        h('div', { class: 'drop' }, h('div', { class: 'actions' }, fileLabel, fileName), fileInput, preview),
        h('span', { class: 'hint', text: 'ใช้ QR รับเงินของร้าน (แบบไม่ใส่ยอด) ระบบจะสร้าง QR ที่ล็อกยอดให้แต่ละ order เอง' })),
      h('details', null, h('summary', { class: 'small', text: 'หรือวางข้อความใน QR แทน' }), field('ข้อความ KHQR', khqr)),
    ],
    body() {
      if (khqr.value.trim()) return { khqr: khqr.value.trim() };
      if (imageData) return { qr_image: imageData };
      throw new Error('เลือกรูป QR ของร้าน หรือวางข้อความ KHQR');
    },
  };
}

function addAccountDialog(ctx, reload) {
  const qr = qrInput();
  const form = h('form', { class: 'form', novalidate: true },
    field('ชื่อบัญชี', input({ name: 'label', required: true, maxlength: 100, placeholder: 'เช่น สาขาหลัก' }), 'ชื่อที่พนักงานเห็น ไม่แสดงให้ลูกค้า'),
    qr.el,
    formMsg(),
    h('div', { class: 'modal-foot' }, h('button', { class: 'btn primary', type: 'submit' }, 'เพิ่มบัญชี')));
  const m = modal({ title: 'เพิ่มบัญชี ABA', content: form });
  onSubmit(form, async (fd) => {
    const body = { label: String(fd.get('label')).trim(), ...qr.body() };
    const r = await api(`${ctx.base}/accounts`, { method: 'POST', body });
    m.close();
    toast(`เพิ่มบัญชี ${r.data.label} (${r.data.khqr_name}) แล้ว ขั้นต่อไป: ผูกกลุ่ม Telegram`);
    reload();
  });
}

/** Same ABA account, new QR (e.g. the shop name changed in ABA). Another ABA account = add a new account. */
function replaceQrDialog(ctx, a, reload) {
  const qr = qrInput();
  const form = h('form', { class: 'form', novalidate: true },
    h('p', { class: 'note', text: `ใช้ได้กับบัญชี ABA เดิมเท่านั้น (ตอนนี้: ${a.khqr_name}) ถ้าเป็นบัญชี ABA อื่น ให้เพิ่มเป็นบัญชีใหม่แล้วปิดบัญชีนี้ ประวัติรายการจะได้ไม่ปนกัน ระหว่างที่มีคำขอชำระเงินที่ยังจ่ายได้ จะเปลี่ยนไม่ได้` }),
    qr.el,
    formMsg(),
    h('div', { class: 'modal-foot' }, h('button', { class: 'btn primary', type: 'submit' }, 'เปลี่ยน QR')));
  const m = modal({ title: `เปลี่ยน QR ของ ${a.label}`, content: form });
  onSubmit(form, async () => {
    const r = await api(`${ctx.base}/accounts/${a.id}`, { method: 'PATCH', body: qr.body() });
    m.close();
    toast(`เปลี่ยน QR แล้ว (${r.data.khqr_name})`);
    reload(true);
  });
}

function editKeyDialog(ctx, k, onDone) {
  const form = h('form', { class: 'form', novalidate: true },
    field('ชื่อ key', input({ name: 'name', value: k.name, required: true, maxlength: 100 })),
    field('IP ที่อนุญาต', h('textarea', { class: 'inp mono', name: 'ip_allowlist', rows: 3, text: k.ip_allowlist.join('\n') }),
      'หนึ่งบรรทัดต่อหนึ่ง IP หรือช่วง (เช่น 203.0.113.0/24) เว้นว่าง = ทุก IP'),
    formMsg(),
    h('div', { class: 'modal-foot' }, h('button', { class: 'btn primary', type: 'submit' }, 'บันทึก')));
  const m = modal({ title: `แก้ไข ${k.key_id}`, content: form });
  onSubmit(form, async (fd) => {
    const ips = String(fd.get('ip_allowlist') ?? '').split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
    await api(`${ctx.base}/api-keys/${k.id}`, { method: 'PATCH', body: { name: String(fd.get('name')).trim(), ip_allowlist: ips } });
    m.close();
    toast('บันทึกแล้ว');
    onDone();
  });
}

// ----- developers (API keys, webhook, integration guide) -----

/** Code block with a copy button. */
function codeBlock(text) {
  return h('div', { class: 'codebox' },
    h('button', { class: 'btn sm codebox-copy', type: 'button', on: { click: () => copy(text) } }, 'คัดลอก'),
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
    id, account_id: 1, order_ref: 'ORDER-1001', status: 'pending', currency: 'USD', amount: '12.50', pay_amount: '12.49', adjustment: '-0.01',
    created_at: '2026-12-02T10:15:00.000+07:00', expires_at: '2026-12-02T10:30:00.000+07:00', paid_at: null, trx_id: null,
    pay_url: `${base}/pay/${id}`, qr_image_url: `${base}/pay/${id}/qr.png`, qr_string: '00020101021230510016abaakhppxxx@abaa01151251011...6304A1B2',
    customer_ref: 'customer-42', metadata: { cart_id: 'A12' }, ...extra,
  });
  const paid = payment({ status: 'paid', paid_at: '2026-12-02T10:16:12.000+07:00', trx_id: '100034567890', qr_string: null });
  const transaction = {
    trx_id: '100034567890', apv: '123456', amount: '12.49', currency: 'USD', payer_name: 'SOK DARA', payer_account: '*123', method: 'ABA PAY',
    merchant: 'YOUR SHOP', paid_at: '2026-12-02T10:16:00.000+07:00', received_at: '2026-12-02T10:16:05.000+07:00', source: 'telegram_bot',
  };
  const headers = 'X-Api-Key: mk_...\nX-Timestamp: 1796000000\nX-Nonce: b7f3c1d2e4a59687\nX-Signature: v1=...';
  return {
    endpoints: [
      {
        method: 'POST', path: '/v1/payments', title: 'สร้างคำขอชำระเงิน', status: 201,
        note: 'ต้องมี header Idempotency-Key (ส่งซ้ำด้วยค่าเดิมได้อย่างปลอดภัยเมื่อเน็ตหลุด) ส่งได้แค่ amount ก็พอ ถ้าไม่ส่ง order_ref ระบบออกเลข UUID ให้ ร้านที่มีหลายบัญชี ABA ต้องส่ง account_id ลูกค้าต้องโอนยอด pay_amount',
        request: `POST ${base}/v1/payments\n${headers}\nIdempotency-Key: order-1001-try-1\nContent-Type: application/json\n\n${json({ amount: '12.50', currency: 'USD', order_ref: 'ORDER-1001', customer_ref: 'customer-42', return_url: 'https://shop.example.com/orders/1001', metadata: { cart_id: 'A12' } })}`,
        response: json({ ok: true, created: true, data: payment() }),
      },
      {
        method: 'GET', path: '/v1/payments/{id}?wait=25', title: 'ดูสถานะคำขอ (รอผลได้)',
        note: 'wait = จำนวนวินาทีที่ยอมรอ (สูงสุด 60) ระบบตอบทันทีเมื่อชำระแล้ว ถ้าครบเวลาแล้วยังไม่จ่ายจะได้ status เดิม status มี pending, paid, expired, cancelled',
        request: `GET ${base}/v1/payments/${id}?wait=25\n${headers}`,
        response: json({ ok: true, data: paid }),
      },
      {
        method: 'GET', path: '/v1/payments?order_ref=ORDER-1001', title: 'ค้นหาด้วยเลข order',
        request: `GET ${base}/v1/payments?order_ref=ORDER-1001\n${headers}`,
        response: json({ ok: true, data: paid }),
      },
      {
        method: 'POST', path: '/v1/payments/{id}/cancel', title: 'ยกเลิกคำขอที่ยังไม่จ่าย',
        note: 'QR ที่ลูกค้าเปิดอยู่ยังจ่ายได้จนหมดอายุ ถ้ามีเงินเข้ามาหลังยกเลิก ระบบจะไม่ผูกให้อัตโนมัติ',
        request: `POST ${base}/v1/payments/${id}/cancel\n${headers}`,
        response: json({ ok: true, data: payment({ status: 'cancelled', qr_string: null }) }),
      },
      {
        method: 'GET', path: '/v1/accounts', title: 'บัญชี ABA ของร้าน',
        note: 'ใช้ id เป็น account_id ตอนสร้างคำขอ ถ้าร้านมีหลายบัญชี ready = พร้อมรับเงิน',
        request: `GET ${base}/v1/accounts\n${headers}`,
        response: json({ ok: true, data: [{ id: 1, label: 'สาขาหลัก', name: 'YOUR SHOP', ready: true }] }),
      },
      {
        method: 'GET', path: '/v1/ping', title: 'ทดสอบ key และนาฬิกาเครื่อง',
        request: `GET ${base}/v1/ping\n${headers}`,
        response: json({ ok: true, merchant: { code: 'M7K2Q9XD', name: 'Your shop' }, key: 'mk_...', server_time: 1796000000 }),
      },
    ],
    webhookPaid: `POST https://shop.example.com/aba/webhook\nContent-Type: application/json\nX-Webhook-Id: evt_118_paid_1\nX-Webhook-Timestamp: 1796000172\nX-Webhook-Signature: sha256=...\n\n${json({ id: 'evt_118_paid_1', type: 'payment.paid', created_at: '2026-12-02T03:16:12.000Z', data: { ...paid, transaction } })}`,
    webhookUnlinked: json({ id: 'evt_118_unlinked_2', type: 'payment.unlinked', created_at: '2026-12-02T03:40:00.000Z', data: payment({ status: 'cancelled', qr_string: null }) }),
    node: [
      "// Node.js 18+ ไม่ต้องติดตั้งอะไรเพิ่ม: ดาวน์โหลด node-client.mjs จากปุ่มด้านบน",
      "import express from 'express';",
      "import { AbaPayClient } from './node-client.mjs';",
      '',
      'const aba = new AbaPayClient({',
      `  baseUrl: '${base}',`,
      "  keyId: process.env.ABA_PAY_KEY_ID,    // mk_...",
      "  secret: process.env.ABA_PAY_SECRET,   // sk_... เก็บใน server เท่านั้น",
      '});',
      '',
      '// 1) ลูกค้ากดชำระเงิน: สร้างคำขอ แล้วพาไปหน้าจ่าย',
      "const { data: payment } = await aba.createPayment({ amount: '12.50', currency: 'USD', orderRef: 'ORDER-1001' });",
      '// บันทึก payment.id คู่กับ order แล้ว redirect ไปที่ payment.pay_url',
      '',
      '// 2) ถามผล: ตอบทันทีที่จ่าย หรือหลัง 25 วินาที',
      'const { data: latest } = await aba.getPayment(payment.id, { wait: 25 });',
      "if (latest.status === 'paid') { /* ยืนยัน order */ }",
      '',
      '// 3) รับ webhook: ต้องใช้ body ดิบเพื่อตรวจลายเซ็น',
      'const app = express();',
      "app.post('/aba/webhook', express.raw({ type: 'application/json' }), (req, res) => {",
      '  const event = AbaPayClient.verifyWebhook({',
      '    secret: process.env.ABA_PAY_WEBHOOK_SECRET,',
      '    rawBody: req.body,',
      "    timestamp: req.get('x-webhook-timestamp'),",
      "    signature: req.get('x-webhook-signature'),",
      '  });',
      "  if (event.type === 'payment.paid') { /* ยืนยัน order event.data.order_ref (ทำครั้งเดียวต่อ event.id) */ }",
      "  if (event.type === 'payment.unlinked') { /* order กลับเป็นยังไม่จ่าย */ }",
      '  res.sendStatus(200);',
      '});',
    ].join('\n'),
    php: [
      '<?php',
      '// PHP 7.4+ (ext-curl): ดาวน์โหลด php-client.php จากปุ่มด้านบน',
      "require __DIR__ . '/php-client.php';",
      '',
      `$aba = new AbaPayClient('${base}', getenv('ABA_PAY_KEY_ID'), getenv('ABA_PAY_SECRET'));`,
      '',
      '// 1) ลูกค้ากดชำระเงิน: สร้างคำขอ แล้วพาไปหน้าจ่าย',
      "$r = $aba->createPayment('12.50', 'USD', 'ORDER-1001');",
      "// บันทึก $r['data']['id'] คู่กับ order แล้ว",
      "header('Location: ' . $r['data']['pay_url']);",
      '',
      '// 2) ถามผล: รอได้ถึง 25 วินาที',
      "$p = $aba->getPayment($r['data']['id'], 25);",
      "if ($p['data']['status'] === 'paid') { /* ยืนยัน order */ }",
      '',
      '// 3) รับ webhook (ไฟล์ webhook.php)',
      "$event = AbaPayClient::verifyWebhook(getenv('ABA_PAY_WEBHOOK_SECRET'), file_get_contents('php://input'),",
      "    $_SERVER['HTTP_X_WEBHOOK_TIMESTAMP'] ?? '', $_SERVER['HTTP_X_WEBHOOK_SIGNATURE'] ?? '');",
      "if ($event['type'] === 'payment.paid') { /* ยืนยัน order (ครั้งเดียวต่อ $event['id']) */ }",
      "if ($event['type'] === 'payment.unlinked') { /* order กลับเป็นยังไม่จ่าย */ }",
      'http_response_code(200);',
    ].join('\n'),
    signing: [
      "import crypto from 'node:crypto';",
      '',
      "const secret = process.env.ABA_PAY_SECRET;                 // sk_...",
      'const timestamp = Math.floor(Date.now() / 1000);            // วินาที',
      "const nonce = crypto.randomBytes(16).toString('hex');      // ใหม่ทุกคำขอ",
      "const body = JSON.stringify({ amount: '12.50', currency: 'USD' }); // GET = ''",
      "const bodyHash = crypto.createHash('sha256').update(body).digest('hex');",
      'const toSign = `v1:${timestamp}:${nonce}:POST:/v1/payments:${bodyHash}`;',
      "const signature = 'v1=' + crypto.createHmac('sha256', secret).update(toSign).digest('hex');",
      '// ส่ง header: X-Api-Key, X-Timestamp, X-Nonce, X-Signature (+ Idempotency-Key และ Content-Type: application/json เมื่อสร้างคำขอ)',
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
  ['401', 'missing_signature', 'ขาด header X-Api-Key, X-Timestamp, X-Nonce หรือ X-Signature'],
  ['401', 'bad_signature', 'ลายเซ็นไม่ตรง: ตรวจ secret, path ที่รวม query และ body ที่ใช้เซ็นต้องตรงกับที่ส่งจริงทุกตัวอักษร'],
  ['401', 'stale_timestamp', 'เวลาเครื่องห่างจาก server เกิน 5 นาที: ตั้งเวลาเครื่อง (NTP) ให้ตรง'],
  ['401', 'replayed', 'X-Nonce นี้ถูกใช้แล้ว: สุ่ม nonce ใหม่ทุกคำขอ'],
  ['401', 'invalid_key', 'Key ID ไม่ถูกต้องหรือถูกยกเลิกแล้ว'],
  ['403', 'ip_not_allowed', 'IP ของ server ไม่อยู่ในรายการที่อนุญาตของ key: แจ้งผู้ดูแลแพลตฟอร์ม'],
  ['403', 'merchant_suspended', 'ร้านถูกระงับการใช้งาน'],
  ['429', 'rate_limited', 'เกิน 300 คำขอต่อนาทีต่อ key: ใช้ wait แทนการถามถี่ๆ'],
  ['400', 'idempotency_key_required', 'POST /v1/payments ต้องมี header Idempotency-Key'],
  ['422', 'idempotency_key_reused', 'ใช้ Idempotency-Key เดิมกับข้อมูลที่ต่างกัน'],
  ['400', 'invalid_request', 'ข้อมูลไม่ถูกต้อง ดูรายละเอียดใน message'],
  ['409', 'order_ref_in_use', 'order นี้มีคำขอที่ยังจ่ายได้แต่ยอดต่างกัน: ใช้ order_ref ใหม่ หรือไม่ส่ง order_ref'],
  ['400', 'account_required', 'ร้านมีหลายบัญชี ABA ต้องส่ง account_id (ดูจาก GET /v1/accounts)'],
  ['409', 'no_active_account', 'ยังไม่มีบัญชี ABA ที่พร้อมรับเงิน'],
  ['409', 'account_not_ready', 'บัญชีนี้ยังไม่พร้อม (ยังไม่ผูกกลุ่ม Telegram หรือยังไม่เชื่อมแจ้งเตือน ABA)'],
  ['429', 'too_many_pending', 'ลูกค้าคนนี้มีคำขอที่ยังไม่จ่ายมากเกินไป'],
  ['404', 'not_found', 'ไม่พบคำขอชำระเงิน'],
];

/** Shop staff see the webhook settings; only the superadmin changes the URL or the secret. */
function webhookView(ctx, data) {
  const result = h('span', { class: 'small' });
  const test = h('button', { class: 'btn sm', type: 'button' }, 'ส่ง event ทดสอบ');
  test.addEventListener('click', async () => {
    busy(test, true);
    try {
      const { data: r } = await api(`${ctx.base}/webhook/test`, { method: 'POST' });
      result.replaceChildren(r.ok ? badge([`เว็บไซต์ตอบ HTTP ${r.status}`, 'b-ok']) : badge([r.error ?? 'ส่งไม่สำเร็จ', 'b-err']));
    } catch (err) {
      fail(err);
    } finally {
      busy(test, false);
    }
  });
  return h('div', { class: 'stack' },
    h('dl', { class: 'kv' },
      h('dt', { text: 'URL ที่รับแจ้ง' }), h('dd', { class: 'mono', text: data.url ?? 'ยังไม่ได้ตั้ง' }),
      h('dt', { text: 'Secret' }), h('dd', null, badge(data.secret_set ? ['ตั้งแล้ว (ได้รับจากผู้ดูแลแพลตฟอร์ม)', 'b-ok'] : ['ยังไม่ได้ตั้ง', 'b-wait']))),
    data.url && data.secret_set ? h('div', { class: 'actions' }, test, result) : null,
    h('p', { class: 'note', text: 'ต้องการตั้งหรือเปลี่ยน URL และ secret ของ webhook ติดต่อผู้ดูแลแพลตฟอร์ม' }));
}

function developersPage(ctx) {
  const keysSlot = h('div');
  const hookSlot = h('div');
  const base = location.origin;
  const issuer = isSuper(); // API keys, webhook URL and secrets are issued by the superadmin only
  const ex = apiExamples(base);
  const keyBtn = issuer ? h('button', { class: 'btn primary', type: 'button', on: { click: () => createKeyDialog(ctx, loadKeys) } }, 'สร้าง API key') : null;
  const revoke = async (k) => {
    if (!(await confirmDialog(`ยกเลิก key "${k.name}" (${k.key_id})? เว็บไซต์ที่ใช้ key นี้จะเรียก API ไม่ได้ทันที ยกเลิกแล้วเปิดกลับไม่ได้`, { title: 'ยกเลิก API key', confirm: 'ยกเลิก key', danger: true }))) return;
    try {
      await api(`${ctx.base}/api-keys/${k.id}/revoke`, { method: 'POST' });
      toast('ยกเลิก key แล้ว');
      loadKeys();
    } catch (err) {
      fail(err);
    }
  };
  const loadKeys = () => fill(keysSlot, () => api(`${ctx.base}/api-keys`), ({ data }) => {
    if (!data.length) {
      return empty('ยังไม่มี API key', issuer ? 'สร้าง key แล้วส่ง Key ID และ secret ให้ร้านทางช่องทางที่ปลอดภัย' : 'ติดต่อผู้ดูแลแพลตฟอร์มเพื่อขอ Key ID และ secret');
    }
    return h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
      h('thead', null, h('tr', null, ['ชื่อ', 'Key ID', 'IP ที่อนุญาต', 'ใช้ล่าสุด', 'สถานะ', ''].map((t) => h('th', { text: t })))),
      h('tbody', null, data.map((k) => h('tr', null,
        h('td', { text: k.name }),
        h('td', null, h('span', { class: 'mono', text: k.key_id }), ' ', h('button', { class: 'btn sm quiet', type: 'button', on: { click: () => copy(k.key_id) } }, 'คัดลอก')),
        h('td', { class: 'mono small', text: k.ip_allowlist.length ? k.ip_allowlist.join(', ') : 'ทุก IP' }),
        h('td', null, h('div', { class: 'nowrap', text: whenFull(k.last_used_at) }), k.last_used_ip ? h('div', { class: 'mono muted small', text: k.last_used_ip }) : null),
        h('td', null, badge(k.status === 'active' ? ['ใช้งาน', 'b-ok'] : ['ยกเลิกแล้ว', ''])),
        h('td', null, k.status === 'active' ? h('div', { class: 'actions' },
          issuer ? h('button', { class: 'btn sm', type: 'button', on: { click: () => editKeyDialog(ctx, k, loadKeys) } }, 'แก้ไข') : null,
          h('button', { class: 'btn sm danger', type: 'button', on: { click: () => revoke(k) } }, 'ยกเลิก')) : null))))));
  });
  const loadHook = () => fill(hookSlot, () => api(`${ctx.base}/webhook`), ({ data }) => (issuer ? webhookForm(ctx, data, loadHook) : webhookView(ctx, data)));

  const steps = h('ol', { class: 'steps-list' },
    h('li', null, h('strong', { text: 'รับ Key ID และ secret จากผู้ดูแลแพลตฟอร์ม' }),
      h('span', { text: 'Key ID ขึ้นต้นด้วย mk_ และ secret ขึ้นต้นด้วย sk_ เก็บ secret ไว้ฝั่ง server เท่านั้น ห้ามใส่ในหน้าเว็บหรือแอปมือถือ' })),
    h('li', null, h('strong', { text: 'ลูกค้ากดชำระเงิน: เรียก POST /v1/payments' }),
      h('span', { text: 'แล้วพาลูกค้าไปที่ pay_url หรือแสดงรูป qr_image_url ในหน้าของคุณ' })),
    h('li', null, h('strong', { text: 'รู้ผลทันที' }),
      h('span', { text: 'จาก webhook payment.paid หรือถามสถานะด้วย GET /v1/payments/{id}?wait=25' })),
    h('li', null, h('strong', { text: 'ยืนยัน order เมื่อ status เป็น paid เท่านั้น' }),
      h('span', { text: 'ลูกค้าต้องโอนยอด pay_amount ซึ่งระบบปรับไม่กี่เซ็นต์ให้ไม่ซ้ำกับ order อื่น เพื่อจับคู่เงินเข้ากับ order ได้อัตโนมัติ' })));
  const facts = h('dl', { class: 'kv' },
    h('dt', { text: 'Base URL' }), h('dd', null, h('span', { class: 'mono', text: base }), ' ', h('button', { class: 'btn sm quiet', type: 'button', on: { click: () => copy(base) } }, 'คัดลอก')),
    h('dt', { text: 'ทุกคำขอต้องมี' }), h('dd', { class: 'mono small', text: 'X-Api-Key, X-Timestamp, X-Nonce, X-Signature (วิธีเซ็นอยู่ด้านล่าง)' }),
    h('dt', { text: 'รูปแบบข้อมูล' }), h('dd', { text: 'JSON ทั้งขาเข้าและขาออก ยอดเงินเป็นข้อความ เช่น "12.50" สกุลเงิน USD หรือ KHR' }));
  const downloads = h('div', { class: 'actions' },
    h('a', { class: 'btn sm', href: '/admin/examples/node-client.mjs', download: 'node-client.mjs' }, 'ดาวน์โหลด Node.js'),
    h('a', { class: 'btn sm', href: '/admin/examples/php-client.php', download: 'php-client.php' }, 'ดาวน์โหลด PHP'));
  const endpoint = (e) => h('details', { class: 'endpoint' },
    h('summary', null, h('span', { class: `verb ${e.method.toLowerCase()}`, text: e.method }), h('code', { class: 'mono', text: e.path }), h('span', { class: 'ep-title', text: e.title })),
    h('div', { class: 'stack ep-body' },
      e.note ? h('p', { class: 'note', text: e.note }) : null,
      h('div', { class: 'ep-label', text: 'ตัวอย่างคำขอ' }), codeBlock(e.request),
      h('div', { class: 'ep-label', text: `ตัวอย่างผลตอบกลับ (HTTP ${e.status ?? 200})` }), codeBlock(e.response)));

  renderShell(ctx, pageFrame({ title: 'เชื่อมต่อเว็บไซต์', en: 'API & webhook', crumb: crumbFor(ctx) },
    section({ title: 'เริ่มต้นใน 4 ขั้น', en: 'How it works' }, h('div', { class: 'split' }, steps, facts)),
    can('api_keys.manage') ? section({ title: 'API keys', flush: true, aside: keyBtn }, keysSlot) : null,
    can('webhooks.manage') ? section({ title: 'Webhook', en: 'แจ้งเว็บไซต์เมื่อชำระแล้ว' }, hookSlot) : null,
    section({ title: 'ตัวอย่างโค้ด', en: 'Code', aside: downloads },
      codeTabs([{ label: 'Node.js', code: ex.node }, { label: 'PHP', code: ex.php }])),
    section({ title: 'API ทีละคำสั่ง', en: 'Reference' },
      h('p', { class: 'note', text: 'กดที่แต่ละคำสั่งเพื่อดูตัวอย่างคำขอและผลตอบกลับ ผลตอบกลับมี ok: true เสมอเมื่อสำเร็จ' }),
      h('div', { class: 'endpoints' }, ex.endpoints.map(endpoint))),
    section({ title: 'Webhook ที่ระบบส่งไปที่เว็บไซต์', en: 'Events' },
      h('div', { class: 'stack' },
        h('p', { class: 'note', text: 'ระบบส่ง POST เมื่อ order ถูกชำระ (payment.paid) และเมื่อพนักงานร้านยกเลิกการผูกที่ผิด (payment.unlinked) เว็บไซต์ต้องตอบ HTTP 2xx ภายใน 10 วินาที ถ้าไม่ตอบระบบส่งซ้ำ (5 วินาที ไปจนถึง 8 ชั่วโมง) ใช้ X-Webhook-Id กันทำงานซ้ำ' }),
        h('p', { class: 'note', text: 'ตรวจทุกครั้ง: X-Webhook-Signature ต้องเท่ากับ "sha256=" + HMAC_SHA256(webhook secret, X-Webhook-Timestamp + "." + body ดิบ) ไลบรารีตัวอย่างมี verifyWebhook ให้แล้ว' }),
        h('div', { class: 'ep-label', text: 'payment.paid' }), codeBlock(ex.webhookPaid),
        h('div', { class: 'ep-label', text: 'payment.unlinked (order กลับเป็นยังไม่จ่าย สร้างคำขอใหม่ด้วย order_ref เดิมได้)' }), codeBlock(ex.webhookUnlinked))),
    section({ title: 'การเซ็นคำขอ', en: 'ถ้าไม่ใช้ไลบรารีตัวอย่าง' },
      h('div', { class: 'stack' },
        h('p', { class: 'note', text: 'X-Signature = "v1=" + hex(HMAC_SHA256(secret, "v1:" + timestamp + ":" + nonce + ":" + METHOD + ":" + path พร้อม query + ":" + sha256_hex(body))) โดย body ของ GET คือข้อความว่าง ใช้ nonce ใหม่ทุกคำขอ และเวลาต้องห่างจาก server ไม่เกิน 5 นาที' }),
        codeBlock(ex.signing),
        h('div', { class: 'ep-label', text: 'ตัวอย่างค่าจริง (ใช้ตรวจว่าโค้ดของคุณเซ็นถูก)' }), codeBlock(ex.worked))),
    section({ title: 'รหัสข้อผิดพลาด', en: 'Errors', flush: true },
      h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
        h('thead', null, h('tr', null, ['HTTP', 'error', 'ความหมายและวิธีแก้'].map((t) => h('th', { text: t })))),
        h('tbody', null, API_ERRORS.map(([code, err, desc]) => h('tr', null, h('td', { class: 'mono', text: code }), h('td', { class: 'mono', text: err }), h('td', { text: desc })))))),
      h('div', { class: 'ep-pad' }, h('div', { class: 'ep-label', text: 'รูปแบบเมื่อผิดพลาด' }), codeBlock(json({ ok: false, error: 'bad_signature', message: 'signature does not match' }))))));
  if (can('api_keys.manage')) loadKeys();
  if (can('webhooks.manage')) loadHook();
}

function createKeyDialog(ctx, onDone) {
  const form = h('form', { class: 'form', novalidate: true },
    field('ชื่อ key', input({ name: 'name', required: true, maxlength: 100, placeholder: 'เช่น เว็บไซต์หลัก' })),
    field('IP ของ server เว็บไซต์ (แนะนำ)', h('textarea', { class: 'inp', name: 'ip', rows: 2, placeholder: '203.0.113.10, 203.0.113.0/24' }),
      'เว้นว่าง = ใช้ได้จากทุก IP ถ้าใส่ ระบบจะปฏิเสธคำขอจาก IP อื่นแม้ key จะรั่ว'),
    formMsg(),
    h('div', { class: 'modal-foot' }, h('button', { class: 'btn primary', type: 'submit' }, 'สร้าง key')));
  const m = modal({ title: 'สร้าง API key', content: form });
  onSubmit(form, async (fd) => {
    const ips = String(fd.get('ip') ?? '').split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
    const r = await api(`${ctx.base}/api-keys`, { method: 'POST', body: { name: fd.get('name'), ip_allowlist: ips } });
    m.close();
    onDone();
    revealDialog({
      title: 'สร้าง API key แล้ว',
      intro: 'ใส่ทั้งสองค่าในการตั้งค่าของเว็บไซต์ (ฝั่ง server) secret แสดงครั้งเดียว ถ้าทำหายให้สร้าง key ใหม่แล้วยกเลิก key เดิม',
      items: [{ label: 'Key ID (X-Api-Key)', value: r.data.key_id }, { label: 'Secret', value: r.secret }],
    });
  });
}

function webhookForm(ctx, data, reload) {
  const url = input({ name: 'url', type: 'url', value: data.url ?? '', placeholder: 'https://shop.example.com/aba/webhook', maxlength: 500 });
  const result = h('div');
  const form = h('form', { class: 'form', novalidate: true },
    field('URL ที่รับแจ้ง', url, 'ระบบส่ง POST เมื่อ order ถูกชำระ (payment.paid) และเมื่อพนักงานยกเลิกการผูกที่ผิด (payment.unlinked) ส่งซ้ำอัตโนมัติถ้าเว็บไซต์ไม่ตอบ 2xx'),
    formMsg(),
    h('div', { class: 'actions' }, h('button', { class: 'btn primary', type: 'submit' }, 'บันทึก URL')));
  onSubmit(form, async (fd) => {
    await api(`${ctx.base}/webhook`, { method: 'PUT', body: { url: String(fd.get('url')).trim() || null } });
    toast('บันทึกแล้ว');
    reload();
  });
  const rotate = h('button', {
    class: 'btn', type: 'button',
    on: {
      click: async (e) => {
        if (data.secret_set && !(await confirmDialog('สร้าง secret ใหม่? secret เดิมจะใช้ตรวจ webhook ไม่ได้ทันที ต้องอัปเดตในเว็บไซต์ด้วย', { title: 'สร้าง webhook secret ใหม่', confirm: 'สร้างใหม่', danger: true }))) return;
        busy(e.currentTarget, true);
        try {
          const r = await api(`${ctx.base}/webhook/rotate`, { method: 'POST' });
          revealDialog({ title: 'Webhook secret', intro: 'ใช้ตรวจ header X-Webhook-Signature ในเว็บไซต์', items: [{ label: 'Secret', value: r.secret }] });
          reload();
        } catch (err) {
          fail(err);
        } finally {
          busy(e.currentTarget, false);
        }
      },
    },
  }, data.secret_set ? 'สร้าง secret ใหม่' : 'สร้าง secret');
  const test = h('button', {
    class: 'btn', type: 'button', disabled: !(data.url && data.secret_set),
    on: {
      click: async (e) => {
        busy(e.currentTarget, true);
        try {
          const r = await api(`${ctx.base}/webhook/test`, { method: 'POST' });
          result.replaceChildren(h('p', { class: `callout ${r.data.ok ? 'ok' : 'err'}`, text: r.data.ok ? `ส่งสำเร็จ (HTTP ${r.data.status})` : `ส่งไม่สำเร็จ: ${r.data.error}` }));
        } catch (err) {
          fail(err);
        } finally {
          busy(e.currentTarget, false);
        }
      },
    },
  }, 'ส่งทดสอบ');
  return h('div', { class: 'stack' }, form,
    h('dl', { class: 'kv' }, h('dt', { text: 'Secret' }), h('dd', null, badge(data.secret_set ? ['ตั้งแล้ว', 'b-ok'] : ['ยังไม่ตั้ง', 'b-wait']))),
    h('div', { class: 'actions' }, rotate, test), result,
    h('p', { class: 'note small', text: 'ตรวจทุกครั้ง: HMAC_SHA256(secret, X-Webhook-Timestamp + "." + raw body) ต้องตรงกับ X-Webhook-Signature (sha256=…) และใช้ X-Webhook-Id กันประมวลผลซ้ำ' }));
}

// ----- team -----

function permissionPicker(selected = [], { disabledAll = false } = {}) {
  const mine = new Set(S.me.user.permissions);
  return h('div', { class: 'checks' }, Object.entries(S.meta.permissions).map(([key, label]) => h('label', { class: 'check' },
    h('input', { type: 'checkbox', name: 'perm', value: key, checked: selected.includes(key), disabled: disabledAll || (!isSuper() && !mine.has(key)) }),
    h('span', { text: label }))));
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
  const sel = h('select', { class: 'inp', name: 'role', required: true }, allowed.map(([key, r]) => h('option', { value: key, text: r.label, selected: key === value })));
  return { sel, limited };
}

function roleFields(initialRole, initialPerms) {
  const { sel, limited } = roleSelect(initialRole);
  const note = limited ? h('p', { class: 'small muted', text: 'ให้ได้เฉพาะบทบาทที่อยู่ในสิทธิ์ของคุณ บทบาทที่ต้องใช้สิทธิ์ที่คุณไม่มีจึงไม่อยู่ในรายการ' }) : null;
  const hint = h('div', { class: 'small muted' });
  const picker = h('div');
  const sync = () => {
    const role = sel.value;
    if (role === 'custom') {
      hint.textContent = 'เลือกสิทธิ์ที่ต้องการ (ให้ได้เฉพาะสิทธิ์ที่คุณมี)';
      picker.replaceChildren(permissionPicker(initialPerms));
    } else {
      hint.textContent = '';
      picker.replaceChildren(permissionPicker(S.meta.roles[role]?.permissions ?? [], { disabledAll: true }));
    }
  };
  sel.addEventListener('change', sync);
  sync();
  return { el: h('div', { class: 'stack' }, field('บทบาท', sel), note, hint, picker), sel };
}

function teamPage(ctx) {
  const slot = h('div');
  const manage = can('users.manage');
  const addBtn = manage ? h('button', { class: 'btn primary', type: 'button', on: { click: () => userDialog(ctx, null, load) } }, 'เพิ่มพนักงาน') : null;
  const load = () => fill(slot, () => api(`${ctx.base}/users`), ({ data }) => {
    if (!data.length) return empty('ยังไม่มีผู้ใช้');
    return h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
      h('thead', null, h('tr', null, ['ชื่อ', 'บทบาท', '2FA', 'สถานะ', 'เข้าระบบล่าสุด', ''].map((t) => h('th', { text: t })))),
      h('tbody', null, data.map((u) => h('tr', null,
        h('td', null, h('div', { text: u.name }), h('div', { class: 'muted small', text: u.email })),
        h('td', { text: roleLabel(u.role) }),
        h('td', null, badge(u.totp_enabled ? ['เปิด', 'b-ok'] : ['ปิด', ''])),
        h('td', null, badge(u.status === 'active' ? (u.must_change_password ? ['รอเปลี่ยนรหัสผ่าน', 'b-wait'] : ['ใช้งาน', 'b-ok']) : ['ปิดใช้งาน', 'b-err'])),
        h('td', { class: 'nowrap', text: whenFull(u.last_login_at) }),
        h('td', null, manage && u.id !== S.me.user.id && mayManage(u) ? h('div', { class: 'actions' },
          h('button', { class: 'btn sm', type: 'button', on: { click: () => userDialog(ctx, u, load) } }, 'แก้ไข'),
          h('button', { class: 'btn sm', type: 'button', on: { click: () => resetPassword(ctx, u) } }, 'รีเซ็ตรหัสผ่าน'),
          u.totp_enabled ? h('button', { class: 'btn sm', type: 'button', on: { click: () => resetTwoFactor(ctx, u, load) } }, 'รีเซ็ต 2FA') : null)
          : u.id === S.me.user.id ? h('span', { class: 'muted small', text: 'คุณ' }) : null))))));
  });
  renderShell(ctx, pageFrame({ title: 'พนักงานและสิทธิ์', en: 'Team', crumb: crumbFor(ctx), actions: addBtn },
    h('p', { class: 'note', text: 'ทุกคนใช้บัญชีของตัวเอง ระบบบันทึกว่าใครทำอะไรในหน้า "บันทึก (log)" ปิดบัญชีเมื่อพนักงานลาออกเพื่อออกจากระบบทุกเครื่องทันที' }),
    section({ flush: true }, slot)));
  load();
}

function userDialog(ctx, user, onDone, { role: presetRole = 'viewer' } = {}) {
  const editing = Boolean(user);
  const role = roleFields(user?.role ?? presetRole, user?.custom_permissions ?? []);
  const form = h('form', { class: 'form', novalidate: true },
    field('อีเมล', input({ name: 'email', type: 'email', required: true, value: user?.email ?? '' }),
      editing ? 'เปลี่ยนอีเมลแล้วผู้ใช้จะออกจากระบบทุกเครื่อง และต้องใช้อีเมลใหม่เข้าระบบ' : null),
    field('ชื่อ', input({ name: 'name', value: user?.name ?? '', required: true, maxlength: 150 })),
    role.el,
    editing ? field('สถานะ', h('select', { class: 'inp', name: 'status' },
      h('option', { value: 'active', text: 'ใช้งาน', selected: user.status === 'active' }),
      h('option', { value: 'disabled', text: 'ปิดใช้งาน (ออกจากระบบทุกเครื่องทันที)', selected: user.status !== 'active' }))) : null,
    formMsg(),
    h('div', { class: 'modal-foot' }, h('button', { class: 'btn primary', type: 'submit' }, editing ? 'บันทึก' : 'เพิ่มพนักงาน')));
  const m = modal({ title: editing ? `แก้ไข ${user.name}` : presetRole === 'owner' ? 'เพิ่มเจ้าของร้าน' : 'เพิ่มพนักงาน', content: form });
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
      toast('บันทึกแล้ว');
      onDone();
      return;
    }
    body.email = fd.get('email');
    const r = await api(`${ctx.base}/users`, { method: 'POST', body });
    m.close();
    onDone();
    revealDialog({
      title: `เพิ่ม ${r.data.name} แล้ว`,
      intro: 'ส่งข้อมูลนี้ให้พนักงานโดยตรง รหัสผ่านใช้ได้ครั้งเดียวและต้องเปลี่ยนตอนเข้าครั้งแรก',
      items: [{ label: 'หน้าเข้าสู่ระบบ', value: `${location.origin}/admin` }, { label: 'อีเมล', value: r.data.email }, { label: 'รหัสผ่านชั่วคราว', value: r.temporary_password }],
    });
  });
}

async function resetPassword(ctx, u) {
  if (!(await confirmDialog(`รีเซ็ตรหัสผ่านของ ${u.name}? ระบบจะออกจากระบบทุกเครื่องของผู้ใช้นี้ และสร้างรหัสผ่านชั่วคราวใหม่`, { title: 'รีเซ็ตรหัสผ่าน', confirm: 'รีเซ็ต' }))) return;
  try {
    const r = await api(`${ctx.base}/users/${u.id}/reset-password`, { method: 'POST' });
    revealDialog({ title: 'รหัสผ่านชั่วคราว', intro: `ส่งให้ ${u.name} โดยตรง ใช้ได้ครั้งเดียว`, items: [{ label: u.email, value: r.temporary_password }] });
  } catch (err) {
    fail(err);
  }
}

async function resetTwoFactor(ctx, u, onDone) {
  const why = await reasonDialog({
    title: `รีเซ็ต 2FA ของ ${u.name}`,
    intro: 'ใช้เมื่อผู้ใช้ทำมือถือหายหรือเปลี่ยนเครื่อง ผู้ใช้จะออกจากระบบทุกเครื่อง เข้าระบบได้ด้วยรหัสผ่าน แล้วควรตั้ง 2FA ใหม่ทันที',
    confirm: 'รีเซ็ต 2FA', danger: true, optional: true,
  });
  if (why == null) return;
  try {
    await api(`${ctx.base}/users/${u.id}/reset-2fa`, { method: 'POST', body: why ? { reason: why } : {} });
    toast(`รีเซ็ต 2FA ของ ${u.name} แล้ว`);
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
    return route();
  } catch (err) {
    if (err.code === 'mfa_required') return renderTotp();
    if (err.code === 'unauthorized') return renderLogin();
    if (takeOverForAuth(err)) return undefined;
    $root.replaceChildren(h('main', { class: 'auth' }, h('div', { class: 'auth-card' }, h('h1', 'เปิดระบบไม่สำเร็จ'), h('p', { class: 'note', text: err.message }),
      h('button', { class: 'btn primary', type: 'button', on: { click: boot } }, 'ลองใหม่'))));
  }
  return undefined;
}

boot();
