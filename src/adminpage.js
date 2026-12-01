/**
 * Admin dashboard (/admin): request a payment (locked-amount KHQR), watch payments arrive live,
 * link the ones without an order. Self-contained: no external assets, CSP nonce, data only via the
 * token-protected API. The client script below avoids template literals on purpose (it lives inside one).
 */

const STYLE = `
:root{
  --bg:oklch(0.972 0.004 25);--surface:oklch(1 0 0);--surface-2:oklch(0.958 0.005 25);
  --line:oklch(0.905 0.006 25);--ink:oklch(0.23 0.012 25);--ink-2:oklch(0.43 0.012 25);
  --brand:oklch(0.585 0.215 27);--action:oklch(0.52 0.2 27);--action-hover:oklch(0.47 0.19 27);
  --ok:oklch(0.47 0.12 150);--ok-bg:oklch(0.95 0.04 150);
  --wait:oklch(0.47 0.1 70);--wait-bg:oklch(0.955 0.05 85);
  --err:oklch(0.48 0.18 27);--err-bg:oklch(0.958 0.025 25);
  --idle-bg:oklch(0.94 0.004 25);--focus:oklch(0.55 0.16 255);
  --r:12px;--r-sm:8px;
  --font:system-ui,-apple-system,"Segoe UI","Noto Sans Thai","Sukhumvit Set","Leelawadee UI",Roboto,sans-serif;
  --mono:ui-monospace,"SF Mono",Menlo,Consolas,monospace;
  --z-sticky:10;--z-toast:50;
}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--ink);font:400 15px/1.5 var(--font)}
button,input{font:inherit;color:inherit}
:focus-visible{outline:2px solid var(--focus);outline-offset:2px;border-radius:6px}
.en{color:var(--ink-2);font-weight:400}
.muted{color:var(--ink-2)}
.mono{font-family:var(--mono);font-size:.86em;letter-spacing:0}
.num{font-variant-numeric:tabular-nums}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
[hidden]{display:none!important}

/* top bar */
.top{position:sticky;top:0;z-index:var(--z-sticky);display:flex;align-items:center;gap:12px;flex-wrap:wrap;
  padding:12px clamp(14px,3vw,28px);background:var(--bg);border-bottom:1px solid var(--line)}
.brand{display:flex;align-items:center;gap:10px;font-weight:700;font-size:17px;margin-right:auto}
.brand-mark{flex:none;width:30px;height:30px;border-radius:8px;background:var(--brand);color:#fff;display:grid;place-items:center;
  font-size:12.5px;font-weight:800}
.brand-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.live{display:inline-flex;align-items:center;gap:8px;font-size:13px;color:var(--ink-2)}
.live i{width:8px;height:8px;border-radius:50%;background:var(--ink-2)}
.live.on i{background:var(--ok);box-shadow:0 0 0 0 color-mix(in oklch,var(--ok) 50%,transparent);animation:pulse 2s infinite}
.live.off i{background:var(--wait)}
@keyframes pulse{70%{box-shadow:0 0 0 7px transparent}100%{box-shadow:0 0 0 0 transparent}}

/* layout */
.wrap{max-width:1240px;margin:0 auto;padding:20px clamp(14px,3vw,28px) 56px}
.grid{display:grid;gap:20px;grid-template-columns:minmax(0,1fr);grid-template-areas:"request" "incoming" "requests"}
@media (min-width:980px){.grid{grid-template-columns:minmax(330px,390px) minmax(0,1fr);
  grid-template-areas:"request incoming" "requests incoming";align-items:start}}
#request{grid-area:request}#incoming{grid-area:incoming}#requests{grid-area:requests}
.panel{background:var(--surface);border:1px solid var(--line);border-radius:var(--r);padding:18px}
.panel-head{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap;margin-bottom:14px}
h1,h2{margin:0;text-wrap:balance}
h2{font-size:17px;font-weight:700}
.summary{font-size:13px;color:var(--ink-2);margin-left:auto}

/* controls */
.btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:40px;padding:0 14px;border-radius:var(--r-sm);
  border:1px solid var(--line);background:var(--surface);cursor:pointer;font-weight:600;text-decoration:none;color:var(--ink);
  transition:background-color .15s ease-out,border-color .15s ease-out}
.btn:hover{background:var(--surface-2)}
.btn:disabled{opacity:.55;cursor:not-allowed}
.btn.primary{background:var(--action);border-color:var(--action);color:#fff}
.btn.primary:hover{background:var(--action-hover);border-color:var(--action-hover)}
.btn.small{min-height:32px;padding:0 10px;font-size:13px}
.btn.quiet{border-color:transparent;background:transparent}
.btn.quiet:hover{background:var(--surface-2)}
.btn.danger{color:var(--err)}
.btn.block{width:100%}
.field{display:grid;gap:6px;font-size:13px;color:var(--ink-2)}
.inp{min-height:42px;width:100%;padding:0 12px;border:1px solid var(--line);border-radius:var(--r-sm);background:var(--surface);color:var(--ink)}
.inp:hover{border-color:color-mix(in oklch,var(--line) 60%,var(--ink-2))}
.inp::placeholder{color:var(--ink-2)}
.inp-amount{font-size:22px;font-weight:700;font-variant-numeric:tabular-nums}
.row{display:flex;gap:10px;flex-wrap:wrap;align-items:end}
.row>.grow{flex:1 1 140px}
.seg{display:inline-flex;border:1px solid var(--line);border-radius:var(--r-sm);overflow:hidden;min-height:42px}
.seg label{display:grid;place-items:center;padding:0 14px;cursor:pointer;font-weight:600;font-size:14px}
.seg input{position:absolute;opacity:0;pointer-events:none}
.seg input:checked+span{color:#fff}
.seg label:has(input:checked){background:var(--ink);color:#fff}
.seg label:has(input:focus-visible){outline:2px solid var(--focus);outline-offset:-2px}
.form-msg{margin:8px 0 0;font-size:13px;color:var(--err);min-height:0}
.form-msg:empty{display:none}

/* badges */
.badge{display:inline-flex;align-items:center;gap:6px;padding:3px 9px;border-radius:999px;font-size:12.5px;font-weight:600;white-space:nowrap}
.badge::before{content:"";width:6px;height:6px;border-radius:50%;background:currentColor}
.b-ok{background:var(--ok-bg);color:var(--ok)}
.b-wait{background:var(--wait-bg);color:var(--wait)}
.b-idle{background:var(--idle-bg);color:var(--ink-2)}
.b-err{background:var(--err-bg);color:var(--err)}

/* current request */
.req{margin-top:16px;padding-top:16px;border-top:1px solid var(--line);display:grid;gap:12px}
.req-top{display:flex;gap:16px;align-items:center}
.qr{flex:none;width:168px;aspect-ratio:1;border:1px solid var(--line);border-radius:var(--r-sm);padding:6px;background:#fff}
.qr img{width:100%;height:100%;display:block;image-rendering:pixelated}
.qr.done{display:grid;place-items:center;font-size:56px;background:var(--ok-bg);border-color:transparent}
.pay{font-size:34px;font-weight:800;line-height:1.1;font-variant-numeric:tabular-nums;letter-spacing:-.01em}
.req-sub{font-size:13px;color:var(--ink-2)}
.bar{height:4px;background:var(--surface-2);border-radius:4px;overflow:hidden}
.bar i{display:block;height:100%;width:100%;background:var(--brand);transition:width 1s linear}
.req-actions{display:flex;gap:8px;flex-wrap:wrap}
.warn-note{font-size:12.5px;color:var(--wait);background:var(--wait-bg);padding:8px 10px;border-radius:var(--r-sm)}

/* lists */
.filters{display:flex;gap:6px;margin:-4px 0 12px}
.chip{min-height:32px;padding:0 12px;border-radius:999px;border:1px solid var(--line);background:var(--surface);cursor:pointer;font-size:13px;font-weight:600}
.chip[aria-pressed="true"]{background:var(--ink);border-color:var(--ink);color:#fff}
.list{list-style:none;margin:0;padding:0}
.tx{display:grid;grid-template-columns:minmax(92px,auto) minmax(0,1fr) auto;gap:4px 16px;align-items:center;
  padding:12px 6px;border-top:1px solid var(--line)}
.tx:first-child{border-top:0}
.tx-amt{font-size:19px;font-weight:700;font-variant-numeric:tabular-nums}
.tx-who{font-weight:600;overflow-wrap:anywhere}
.tx-meta{font-size:13px;color:var(--ink-2);display:flex;flex-wrap:wrap;gap:2px 10px}
.tx-state{display:flex;gap:8px;align-items:center;justify-content:flex-end;flex-wrap:wrap}
.linkbtn{background:none;border:0;padding:0;cursor:pointer;color:inherit;text-decoration:underline dotted;text-underline-offset:3px}
.tx.is-new{animation:arrive 1.8s cubic-bezier(.16,1,.3,1)}
@keyframes arrive{from{background:color-mix(in oklch,var(--ok-bg) 100%,transparent)}to{background:transparent}}
.link-form{grid-column:1/-1;display:flex;gap:8px;flex-wrap:wrap;align-items:center;padding:10px;margin-top:6px;
  background:var(--surface-2);border-radius:var(--r-sm)}
.link-form .inp{flex:1 1 160px;min-height:36px}
.link-form .form-msg{flex-basis:100%;margin:0}
@media (max-width:560px){.top{flex-wrap:nowrap;gap:6px}.live-text,.btn-label{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
  .tx{grid-template-columns:minmax(0,1fr) auto}.tx-main{grid-column:1/-1;grid-row:2}
  .tx-state{grid-column:2;grid-row:1}.req-top{flex-direction:column;align-items:flex-start}.qr{width:100%;max-width:260px}}
@media (min-width:561px){.reqs .tx{grid-template-columns:minmax(0,1fr) auto auto}}
.empty{padding:28px 8px;text-align:center;color:var(--ink-2);font-size:14px}
.empty strong{display:block;color:var(--ink);font-size:15px;margin-bottom:4px}
.skel{height:52px;border-radius:var(--r-sm);background:linear-gradient(90deg,var(--surface-2),var(--bg),var(--surface-2));
  background-size:200% 100%;animation:shimmer 1.4s infinite linear;margin:8px 0}
@keyframes shimmer{to{background-position:-200% 0}}

/* sign in */
.signin{min-height:100dvh;display:grid;place-items:center;padding:20px}
.signin .panel{width:min(400px,100%);display:grid;gap:14px}
.signin h1{font-size:21px}
.hint{margin:0}
.row-gap{margin-top:10px}
.check{display:flex;gap:8px;align-items:center;font-size:14px;color:var(--ink-2)}
.toast{position:fixed;left:50%;bottom:20px;transform:translateX(-50%);z-index:var(--z-toast);background:var(--ink);color:#fff;
  padding:10px 16px;border-radius:999px;font-size:14px;opacity:0;transition:opacity .2s ease-out;pointer-events:none}
.toast.show{opacity:1}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}`;

const SCRIPT = String.raw`
(function () {
  'use strict';
  var CFG = JSON.parse(document.getElementById('cfg').textContent);
  var TZ = 'Asia/Phnom_Penh';
  var $ = function (sel) { return document.querySelector(sel); };
  var sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };

  function h(tag, props) {
    var el = document.createElement(tag);
    props = props || {};
    Object.keys(props).forEach(function (k) {
      var v = props[k];
      if (v == null || v === false) return;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    });
    for (var i = 2; i < arguments.length; i++) append(el, arguments[i]);
    return el;
  }
  function append(el, c) {
    if (c == null || c === false) return;
    if (Array.isArray(c)) { c.forEach(function (x) { append(el, x); }); return; }
    el.append(c.nodeType ? c : document.createTextNode(String(c)));
  }

  function money(amount, cur) {
    var n = Number(amount);
    return cur === 'KHR' ? '៛' + Math.round(n).toLocaleString('en-US')
      : '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  var fmtDay = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
  var fmtTime = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  var fmtDate = new Intl.DateTimeFormat('th-TH', { timeZone: TZ, day: 'numeric', month: 'short' });
  function dayOf(iso) { return fmtDay.format(new Date(iso)); }
  function when(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    return dayOf(iso) === fmtDay.format(new Date()) ? fmtTime.format(d) : fmtDate.format(d) + ' ' + fmtTime.format(d).slice(0, 5);
  }
  function badge(kind, text) { return h('span', { class: 'badge b-' + kind, text: text }); }

  var toastTimer;
  function toast(msg) {
    var t = $('#toast');
    t.textContent = msg; t.classList.add('show');
    clearTimeout(toastTimer); toastTimer = setTimeout(function () { t.classList.remove('show'); }, 2200);
  }
  function copy(text, label) {
    (navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject())
      .then(function () { toast('คัดลอก' + (label || '') + 'แล้ว'); }, function () { toast('คัดลอกไม่ได้'); });
  }

  // ---------- sound (WebAudio; needs one user gesture first) ----------
  var audio = null;
  function soundOn() { return localStorage.getItem('abaSound') !== 'off'; }
  function unlockAudio() {
    try { audio = audio || new (window.AudioContext || window.webkitAudioContext)(); if (audio.state === 'suspended') audio.resume(); } catch (e) {}
  }
  document.addEventListener('pointerdown', unlockAudio, { once: true });
  function chime() {
    if (!soundOn() || !audio) return;
    var t = audio.currentTime;
    [[880, 0], [1318.5, 0.12]].forEach(function (n) {
      var o = audio.createOscillator(), g = audio.createGain();
      o.type = 'sine'; o.frequency.value = n[0];
      g.gain.setValueAtTime(0.0001, t + n[1]);
      g.gain.exponentialRampToValueAtTime(0.16, t + n[1] + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + n[1] + 0.35);
      o.connect(g); g.connect(audio.destination); o.start(t + n[1]); o.stop(t + n[1] + 0.4);
    });
  }
  function renderSound() {
    var b = $('#sound');
    b.setAttribute('aria-pressed', soundOn() ? 'true' : 'false');
    b.setAttribute('aria-label', soundOn() ? 'เสียงแจ้งเงินเข้า: เปิด' : 'เสียงแจ้งเงินเข้า: ปิด');
    b.querySelector('.ico').textContent = soundOn() ? '🔔' : '🔕';
    b.querySelector('.btn-label').textContent = soundOn() ? 'เสียงเปิด' : 'เสียงปิด';
  }

  // ---------- auth + API ----------
  var token = sessionStorage.getItem('abaToken') || localStorage.getItem('abaToken');
  var run = null; // AbortController of the signed-in session
  function Unauthorized() {}
  function api(path, opts) {
    opts = opts || {};
    var headers = { authorization: 'Bearer ' + token };
    if (opts.body) headers['content-type'] = 'application/json';
    return fetch(path, { method: opts.method || 'GET', headers: headers, cache: 'no-store', signal: opts.signal,
      body: opts.body ? JSON.stringify(opts.body) : undefined })
      .then(function (r) {
        if (r.status === 401) { signOut('Token ไม่ถูกต้อง หรือถูกเปลี่ยนแล้ว'); throw new Unauthorized(); }
        return r.json().catch(function () { return {}; }).then(function (j) {
          if (!r.ok) { var e = new Error(j.message || j.error || ('HTTP ' + r.status)); e.code = j.error; e.status = r.status; throw e; }
          return j;
        });
      });
  }

  function showSignIn(message) {
    $('#app').hidden = true; $('#signin').hidden = false;
    $('#signin-msg').textContent = message || '';
    $('#token').value = ''; $('#token').focus();
  }
  function signOut(message) {
    if (run) run.abort();
    run = null; token = null;
    sessionStorage.removeItem('abaToken'); localStorage.removeItem('abaToken');
    showSignIn(message);
  }
  $('#signin-form').addEventListener('submit', function (ev) {
    ev.preventDefault();
    unlockAudio();
    var value = $('#token').value.trim();
    if (!value) return;
    token = value;
    var btn = $('#signin-btn'); btn.disabled = true; btn.textContent = 'กำลังตรวจสอบ…';
    api('/api/transactions?order=desc&limit=1').then(function () {
      (($('#remember').checked) ? localStorage : sessionStorage).setItem('abaToken', value);
      start();
    }).catch(function (e) {
      if (!(e instanceof Unauthorized)) $('#signin-msg').textContent = 'เชื่อมต่อไม่ได้: ' + e.message;
    }).finally(function () { btn.disabled = false; btn.textContent = 'เข้าสู่ระบบ'; });
  });
  $('#signout').addEventListener('click', function () { signOut(''); });
  $('#sound').addEventListener('click', function () {
    unlockAudio();
    localStorage.setItem('abaSound', soundOn() ? 'off' : 'on');
    renderSound();
    if (soundOn()) chime();
  });

  function setLive(state) {
    $('#live').className = 'live ' + (state === true ? 'on' : state === false ? 'off' : '');
    $('#live-text').textContent = state === true ? 'ออนไลน์ · Live' : state === false ? 'กำลังเชื่อมต่อใหม่…' : 'กำลังเชื่อมต่อ…';
  }

  // ---------- incoming payments ----------
  var tx = { rows: [], maxId: 0, filter: 'all', els: new Map(), openLink: null, loaded: false };

  function stateCell(r) {
    if (r.claimed_ref) return h('div', { class: 'tx-state' }, badge('ok', 'ผูกกับ ' + r.claimed_ref));
    return h('div', { class: 'tx-state' }, badge('idle', 'ยังไม่ผูก order'),
      h('button', { class: 'btn small', type: 'button', onclick: function () { toggleLink(r); } }, 'ผูกกับ order'));
  }
  function buildTxRow(r) {
    var li = h('li', { class: 'tx' + (r._new ? ' is-new' : ''), 'data-key': r.trx_id },
      h('div', { class: 'tx-amt', text: money(r.amount, r.currency) }),
      h('div', { class: 'tx-main' },
        h('div', { class: 'tx-who' }, r.payer_name || 'ไม่ทราบชื่อผู้จ่าย',
          r.payer_account ? h('span', { class: 'muted', text: ' · ' + r.payer_account }) : null),
        h('div', { class: 'tx-meta' },
          h('time', { datetime: r.received_at, text: when(r.received_at) }),
          h('span', { text: r.method || r.source }),
          h('button', { class: 'linkbtn mono', type: 'button', title: 'คัดลอก Trx ID', onclick: function () { copy(r.trx_id, ' Trx ID '); } }, 'Trx ' + r.trx_id),
          r.apv ? h('span', { class: 'mono', text: 'APV ' + r.apv }) : null)),
      stateCell(r));
    li._ref = r.claimed_ref || '';
    r._new = false;
    return li;
  }
  function toggleLink(r) {
    var li = tx.els.get(r.trx_id);
    var existing = li.querySelector('.link-form');
    if (existing) { existing.remove(); tx.openLink = null; return; }
    tx.openLink = r.trx_id;
    var input = h('input', { class: 'inp', name: 'order', placeholder: 'เลข order เช่น 1001', autocomplete: 'off', 'aria-label': 'เลข order', required: true });
    var msg = h('p', { class: 'form-msg', role: 'alert' });
    var force = h('button', { class: 'btn small danger', type: 'button', hidden: true }, 'ผูกแม้ยอดไม่ตรง');
    function submit(forceIt) {
      var ref = input.value.trim();
      if (!ref) { input.focus(); return; }
      api('/api/payment-intents/' + encodeURIComponent(ref) + '/match', { method: 'POST', body: { trx_id: r.trx_id, force: forceIt } })
        .then(function () { tx.openLink = null; toast('ผูกกับ ' + ref + ' แล้ว'); refreshIncoming(); loadRequests(); })
        .catch(function (e) {
          if (e instanceof Unauthorized) return;
          var text = { not_found: 'ไม่พบ order นี้ (ต้องเป็น order ที่สร้างผ่านระบบ)', already_paid: 'order นี้ชำระแล้ว',
            transaction_already_used: 'รายการนี้ถูกผูกไปแล้ว', amount_mismatch: 'ยอดไม่ตรงกับ order: ' + e.message }[e.code] || e.message;
          msg.textContent = text;
          force.hidden = e.code !== 'amount_mismatch';
        });
    }
    force.addEventListener('click', function () { submit(true); });
    var form = h('form', { class: 'link-form', onsubmit: function (ev) { ev.preventDefault(); submit(false); } },
      input, h('button', { class: 'btn small primary', type: 'submit' }, 'ผูก'),
      h('button', { class: 'btn small quiet', type: 'button', onclick: function () { toggleLink(r); } }, 'ยกเลิก'), force, msg);
    li.append(form);
    input.focus();
  }
  function renderIncoming() {
    var list = $('#tx-list');
    var keep = new Set();
    var prev = null;
    var open = 0;
    tx.rows.forEach(function (r) {
      keep.add(r.trx_id);
      if (!r.claimed_ref) open++;
      var el = tx.els.get(r.trx_id);
      if (!el) { el = buildTxRow(r); tx.els.set(r.trx_id, el); }
      else if (el._ref !== (r.claimed_ref || '')) {
        el.querySelector('.tx-state').replaceWith(stateCell(r));
        el._ref = r.claimed_ref || '';
        if (r.claimed_ref) { var f = el.querySelector('.link-form'); if (f) f.remove(); }
      }
      el.hidden = tx.filter === 'open' && Boolean(r.claimed_ref);
      var want = prev ? prev.nextSibling : list.firstChild;
      if (want !== el) list.insertBefore(el, want);
      prev = el;
    });
    tx.els.forEach(function (el, key) { if (!keep.has(key)) { el.remove(); tx.els.delete(key); } });

    $('#tx-skel').hidden = true;
    var visible = tx.rows.filter(function (r) { return tx.filter !== 'open' || !r.claimed_ref; }).length;
    $('#tx-empty').hidden = visible > 0;
    $('#tx-empty-text').textContent = tx.filter === 'open' ? 'ทุกรายการผูกกับ order แล้ว' : 'ยังไม่มีเงินเข้า';
    $('#count-open').textContent = open ? ' (' + open + ')' : '';

    var today = fmtDay.format(new Date());
    var totals = {}, count = 0;
    tx.rows.forEach(function (r) {
      if (dayOf(r.received_at) !== today) return;
      count++; totals[r.currency] = (totals[r.currency] || 0) + Number(r.amount);
    });
    var sum = Object.keys(totals).map(function (c) { return money(totals[c], c); }).join(' + ');
    var more = tx.rows.length >= 100 && dayOf(tx.rows[tx.rows.length - 1].received_at) === today ? '+' : '';
    $('#tx-summary').textContent = count ? 'วันนี้ ' + count + more + ' รายการ · ' + sum : 'วันนี้ยังไม่มีรายการ';
  }
  function refreshIncoming() {
    return api('/api/transactions?order=desc&limit=100', { signal: run && run.signal }).then(function (j) {
      tx.rows = j.data;
      tx.maxId = Math.max(tx.maxId, j.next_after_id || 0);
      renderIncoming();
      setLive(true);
    }).catch(function (e) { if (!(e instanceof Unauthorized) && !(run && run.signal.aborted)) setLive(false); });
  }
  function pollIncoming(signal) {
    (function loop() {
      if (signal.aborted) return;
      api('/api/transactions?after_id=' + tx.maxId + '&wait=25&limit=100', { signal: signal }).then(function (j) {
        setLive(true);
        if (j.data.length) {
          var fresh = j.data.slice().reverse();
          fresh.forEach(function (r) { r._new = true; });
          tx.rows = fresh.concat(tx.rows.filter(function (r) { return !fresh.some(function (f) { return f.trx_id === r.trx_id; }); })).slice(0, 200);
          tx.maxId = Math.max(tx.maxId, j.next_after_id || 0);
          renderIncoming();
          chime();
          var first = fresh[0];
          $('#announcer').textContent = 'เงินเข้า ' + money(first.amount, first.currency) + ' จาก ' + (first.payer_name || 'ไม่ทราบชื่อ');
          loadRequests();
        }
        loop();
      }).catch(function (e) {
        if (signal.aborted || e instanceof Unauthorized) return;
        setLive(false);
        sleep(3000).then(loop);
      });
    })();
  }
  document.querySelectorAll('[data-filter]').forEach(function (b) {
    b.addEventListener('click', function () {
      tx.filter = b.getAttribute('data-filter');
      document.querySelectorAll('[data-filter]').forEach(function (x) { x.setAttribute('aria-pressed', String(x === b)); });
      renderIncoming();
    });
  });

  // ---------- payment request ----------
  var cur = null; // { intent, abort, timer }
  var STATUS = { pending: ['wait', 'รอชำระ · Waiting'], paid: ['ok', 'ชำระแล้ว · Paid'], expired: ['idle', 'หมดอายุ · Expired'],
    cancelled: ['idle', 'ยกเลิกแล้ว · Cancelled'] };
  function pathOf(url) { try { return new URL(url, location.origin).pathname; } catch (e) { return ''; } }
  function pad(n) { return String(n).padStart(2, '0'); }

  function showRequest(intent) {
    if (cur) { cur.abort.abort(); clearInterval(cur.timer); }
    var abort = new AbortController();
    cur = { intent: intent, abort: abort, timer: null };
    paintRequest();
    cur.timer = setInterval(tick, 1000); tick();
    watchRequest(intent.order_ref, abort.signal);
  }
  function paintRequest() {
    var i = cur.intent, box = $('#req');
    var page = pathOf(i.pay_url);
    var st = STATUS[i.status] || ['idle', i.status];
    var adj = Number(i.adjustment);
    var qr = i.status === 'paid'
      ? h('div', { class: 'qr done', 'aria-hidden': 'true', text: '✅' })
      : h('div', { class: 'qr' }, i.status === 'pending'
        ? h('img', { src: page + '/qr.png?v=' + Date.parse(i.expires_at), alt: 'KHQR สำหรับจ่าย ' + money(i.pay_amount, i.currency), width: 156, height: 156 })
        : h('div', { class: 'empty', text: 'QR ใช้ไม่ได้แล้ว' }));
    var actions = h('div', { class: 'req-actions' });
    if (i.status === 'pending') {
      actions.append(
        h('a', { class: 'btn small', href: page, target: '_blank', rel: 'noopener' }, 'เปิดหน้าจ่ายเงิน'),
        h('button', { class: 'btn small', type: 'button', onclick: function () { copy(i.pay_url, 'ลิงก์'); } }, 'คัดลอกลิงก์'),
        h('button', { class: 'btn small quiet danger', type: 'button', onclick: cancelRequest }, 'ยกเลิก'));
    } else if (i.status === 'expired' || i.status === 'cancelled') {
      actions.append(h('button', { class: 'btn small primary', type: 'button', onclick: function () { createRequest(i.amount, i.currency, i.order_ref); } }, 'สร้าง QR ใหม่'));
    }
    if (i.status !== 'pending') actions.append(h('button', { class: 'btn small quiet', type: 'button', onclick: closeRequest }, 'ปิด'));
    var wrongHost = new URL(i.pay_url, location.origin).origin !== location.origin;
    box.replaceChildren.apply(box, [
      h('div', { class: 'req-top' }, qr,
        h('div', null,
          h('div', { class: 'req-sub', text: 'order ' + i.order_ref }),
          h('div', { class: 'pay', text: money(i.pay_amount, i.currency) }),
          h('div', { class: 'req-sub', text: adj ? 'ราคา ' + money(i.amount, i.currency) + ' · ' + (adj < 0 ? 'ลด ' : 'เพิ่ม ') + money(Math.abs(adj), i.currency) + ' เพื่อให้ยอดไม่ซ้ำ' : '' }),
          h('div', { style: null }, badge(st[0], st[1])))),
      i.status === 'pending' ? h('div', null, h('div', { class: 'req-sub', id: 'req-left', text: ' ' }), h('div', { class: 'bar' }, h('i', { id: 'req-bar' }))) : null,
      i.status === 'paid' && i.trx_id ? h('div', { class: 'req-sub', text: 'Trx ' + i.trx_id + ' · ' + when(i.paid_at) + (i.matched_by === 'manual' ? ' · ผูกด้วยมือ' : '') }) : null,
      wrongHost ? h('p', { class: 'warn-note', text: 'ลิงก์สำหรับลูกค้าชี้ไปที่ ' + new URL(i.pay_url).host + ' ตรวจค่า PUBLIC_BASE_URL บน server' }) : null,
      actions].filter(Boolean));
    box.hidden = false;
  }
  function tick() {
    if (!cur || cur.intent.status !== 'pending') return;
    var i = cur.intent;
    var left = Date.parse(i.expires_at) - Date.now();
    var total = Date.parse(i.expires_at) - Date.parse(i.created_at);
    if (left <= 0) { i.status = 'expired'; paintRequest(); return; }
    var l = $('#req-left'), b = $('#req-bar');
    if (l) l.textContent = 'QR หมดอายุใน ' + pad(Math.floor(left / 60000)) + ':' + pad(Math.floor(left / 1000) % 60) + ' · รอลูกค้าสแกนจ่าย';
    if (b) b.style.width = Math.max(0, Math.min(100, left / total * 100)) + '%';
  }
  function watchRequest(ref, signal) {
    (function loop() {
      if (signal.aborted) return;
      api('/api/payment-intents/' + encodeURIComponent(ref) + '?wait=25', { signal: signal }).then(function (j) {
        if (signal.aborted || !cur) return;
        var before = cur.intent.status;
        cur.intent = j.data;
        if (j.data.status !== before) paintRequest();
        if (j.data.status === 'pending') loop();
        else { loadRequests(); if (j.data.status === 'paid') toast('ได้รับเงินแล้ว ' + money(j.data.pay_amount, j.data.currency)); }
      }).catch(function (e) {
        if (signal.aborted || e instanceof Unauthorized) return;
        sleep(3000).then(loop);
      });
    })();
  }
  function closeRequest() {
    if (cur) { cur.abort.abort(); clearInterval(cur.timer); }
    cur = null; $('#req').hidden = true; $('#amount').focus();
  }
  function cancelRequest() {
    var i = cur.intent;
    api('/api/payment-intents/' + encodeURIComponent(i.order_ref) + '/cancel', { method: 'POST' })
      .then(function (j) { cur.intent = j.data; paintRequest(); loadRequests(); })
      .catch(function (e) { if (!(e instanceof Unauthorized)) toast(e.message); });
  }
  function autoRef() {
    var p = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: '2-digit', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date()).reduce(function (o, x) { o[x.type] = x.value; return o; }, {});
    return 'WEB-' + p.year + p.month + p.day + '-' + p.hour + p.minute + p.second;
  }
  function createRequest(amount, currency, ref) {
    var btn = $('#create-btn'), msg = $('#req-msg');
    msg.textContent = ''; btn.disabled = true; btn.textContent = 'กำลังสร้าง…';
    return api('/api/payment-intents', { method: 'POST', body: { order_ref: ref || autoRef(), amount: String(amount), currency: currency } })
      .then(function (j) { showRequest(j.data); loadRequests(); })
      .catch(function (e) {
        if (e instanceof Unauthorized) return;
        msg.textContent = { no_free_amount: 'ยอดไม่ซ้ำสำหรับราคานี้เต็มชั่วคราว ลองใหม่ในอีกไม่กี่นาที หรือใช้ราคาอื่น',
          too_many_pending: 'ลูกค้ารายนี้มีคำขอที่ยังไม่จ่ายหลายรายการแล้ว', invalid_request: e.message,
          payment_requests_disabled: 'ยังไม่ได้ตั้ง KHQR_TEMPLATE บน server' }[e.code] || e.message;
      })
      .finally(function () { btn.disabled = false; btn.textContent = 'สร้าง QR'; });
  }
  $('#req-form').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var amount = $('#amount').value.replace(/,/g, '').trim();
    var currency = document.querySelector('input[name="currency"]:checked').value;
    if (!/^\d+(\.\d{1,2})?$/.test(amount) || Number(amount) <= 0) { $('#req-msg').textContent = 'ใส่ยอดเงิน เช่น 1.20'; $('#amount').focus(); return; }
    if (currency === 'KHR' && amount.indexOf('.') !== -1) { $('#req-msg').textContent = 'เงินเรียลต้องเป็นจำนวนเต็ม'; return; }
    createRequest(amount, currency, $('#order-ref').value.trim());
  });

  // ---------- recent requests ----------
  function loadRequests() {
    if (!CFG.intentsEnabled) return Promise.resolve();
    return api('/api/payment-intents?order=desc&limit=12', { signal: run && run.signal }).then(function (j) {
      var list = $('#req-list');
      list.replaceChildren.apply(list, j.data.map(function (i) {
        var st = STATUS[i.status] || ['idle', i.status];
        return h('li', { class: 'tx' },
          h('div', { class: 'tx-main' },
            h('div', { class: 'tx-who mono', text: i.order_ref }),
            h('div', { class: 'tx-meta' }, h('time', { datetime: i.created_at, text: when(i.created_at) }),
              i.trx_id ? h('span', { class: 'mono', text: 'Trx ' + i.trx_id }) : null)),
          h('div', { class: 'tx-amt', text: money(i.pay_amount, i.currency) }),
          h('div', { class: 'tx-state' }, badge(st[0], st[1].split(' · ')[0]),
            i.status === 'pending' ? h('button', { class: 'btn small', type: 'button', onclick: function () { showRequest(i); window.scrollTo({ top: 0, behavior: 'smooth' }); } }, 'แสดง QR') : null));
      }));
      $('#req-empty').hidden = j.data.length > 0;
    }).catch(function () {});
  }

  // ---------- start ----------
  function start() {
    $('#signin').hidden = true; $('#app').hidden = false;
    renderSound(); setLive(null);
    if (run) run.abort();
    run = new AbortController();
    var signal = run.signal;
    refreshIncoming().then(function () { pollIncoming(signal); });
    loadRequests();
    var timer = setInterval(function () {
      if (signal.aborted) { clearInterval(timer); return; }
      refreshIncoming(); loadRequests();
    }, 20000);
    if (!CFG.intentsEnabled) { $('#req-form').hidden = true; $('#req-disabled').hidden = false; $('#requests').hidden = true; }
    else $('#amount').focus();
  }

  document.title = CFG.merchant + ' · Payments';
  if (token) start(); else showSignIn('');
})();
`;

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export function renderAdminPage({ nonce, merchant, intentsEnabled }) {
  const cfg = JSON.stringify({ merchant, intentsEnabled }).replace(/</g, '\\u003c');
  const initials = String(merchant).split(/\s+/).filter(Boolean).map((w) => w[0]).join('').slice(0, 2).toUpperCase() || 'K';
  return `<!doctype html>
<html lang="th"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<meta name="color-scheme" content="light"><title>${esc(merchant)} · Payments</title>
<style nonce="${nonce}">${STYLE}</style></head>
<body>
<script id="cfg" type="application/json" nonce="${nonce}">${cfg}</script>

<section class="signin" id="signin" hidden>
  <form class="panel" id="signin-form" autocomplete="off">
    <h1>เข้าสู่ระบบแอดมิน <span class="en">Admin sign in</span></h1>
    <p class="muted hint">${esc(merchant)} · ใส่ API_TOKEN จากไฟล์ .env บน server</p>
    <label class="field" for="token">API token
      <input class="inp" id="token" type="password" autocomplete="off" spellcheck="false" required></label>
    <label class="check"><input type="checkbox" id="remember"> จำไว้ในเครื่องนี้</label>
    <button class="btn primary block" id="signin-btn" type="submit">เข้าสู่ระบบ</button>
    <p class="form-msg" id="signin-msg" role="alert"></p>
  </form>
</section>

<div id="app" hidden>
  <header class="top">
    <div class="brand"><span class="brand-mark" aria-hidden="true">${esc(initials)}</span><span class="brand-name">${esc(merchant)}</span></div>
    <span class="live" id="live" role="status"><i aria-hidden="true"></i><span id="live-text" class="live-text">กำลังเชื่อมต่อ…</span></span>
    <button class="btn small quiet" id="sound" type="button" aria-pressed="true"><span class="ico" aria-hidden="true">🔔</span><span class="btn-label">เสียงเปิด</span></button>
    <button class="btn small quiet" id="signout" type="button">ออกจากระบบ</button>
  </header>

  <main class="wrap grid">
    <section class="panel" id="request" aria-labelledby="h-request">
      <div class="panel-head"><h2 id="h-request">รับเงิน <span class="en">Request payment</span></h2></div>
      <form id="req-form" novalidate>
        <div class="row">
          <label class="field grow" for="amount">ยอดเงิน
            <input class="inp inp-amount" id="amount" inputmode="decimal" placeholder="0.00" autocomplete="off" required></label>
          <div class="seg" role="radiogroup" aria-label="สกุลเงิน">
            <label><input type="radio" name="currency" value="USD" checked><span>USD</span></label>
            <label><input type="radio" name="currency" value="KHR"><span>KHR</span></label>
          </div>
        </div>
        <div class="row row-gap">
          <label class="field grow" for="order-ref"><span>เลข order <span class="en">(ไม่ใส่ก็ได้)</span></span>
            <input class="inp" id="order-ref" placeholder="เช่น 1001" autocomplete="off" maxlength="100"></label>
          <button class="btn primary" id="create-btn" type="submit">สร้าง QR</button>
        </div>
        <p class="form-msg" id="req-msg" role="alert"></p>
      </form>
      <p class="empty" id="req-disabled" hidden><strong>ยังสร้าง QR ไม่ได้</strong>ตั้งค่า KHQR_TEMPLATE ใน .env บน server แล้วรีสตาร์ต</p>
      <div class="req" id="req" hidden aria-live="polite"></div>
    </section>

    <section class="panel" id="incoming" aria-labelledby="h-incoming">
      <div class="panel-head">
        <h2 id="h-incoming">เงินเข้า <span class="en">Incoming</span></h2>
        <span class="summary num" id="tx-summary"></span>
      </div>
      <div class="filters" role="group" aria-label="ตัวกรอง">
        <button class="chip" type="button" data-filter="all" aria-pressed="true">ทั้งหมด</button>
        <button class="chip" type="button" data-filter="open" aria-pressed="false">ยังไม่ผูก order<span id="count-open"></span></button>
      </div>
      <div id="tx-skel"><div class="skel"></div><div class="skel"></div><div class="skel"></div></div>
      <ul class="list" id="tx-list"></ul>
      <div class="empty" id="tx-empty" hidden><strong id="tx-empty-text">ยังไม่มีเงินเข้า</strong>
        เมื่อลูกค้าจ่ายผ่าน KHQR ของร้าน รายการจะขึ้นที่นี่ภายในไม่กี่วินาที</div>
    </section>

    <section class="panel" id="requests" aria-labelledby="h-requests">
      <div class="panel-head"><h2 id="h-requests">คำขอล่าสุด <span class="en">Recent requests</span></h2></div>
      <ul class="list reqs" id="req-list"></ul>
      <p class="empty" id="req-empty" hidden>ยังไม่มีคำขอ สร้าง QR ด้านบนเพื่อเริ่ม</p>
    </section>
  </main>
</div>
<p class="sr" id="announcer" aria-live="polite"></p>
<div class="toast" id="toast" role="status"></div>
<script nonce="${nonce}">${SCRIPT}</script>
</body></html>`;
}
