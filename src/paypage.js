import { formatMoney, fromCents, toCents } from './money.js';
import { bankName } from './banks.js';
import { bankLogoPath } from './bank-logos.js';
import { BRAND, brandLogoPath } from './brand.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const STYLE = `
:root{--red:#e1232e;--ink:#16181d;--muted:#6b7280;--line:#e5e7eb;--bg:#f4f5f7}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Noto Sans Khmer","Khmer OS",sans-serif}
.top{display:flex;justify-content:center;margin:22px auto 0}.top img{display:block;width:170px;height:auto}
.card{max-width:420px;margin:14px auto 24px;background:#fff;border-radius:20px;overflow:hidden;box-shadow:0 10px 30px rgba(0,0,0,.08)}
.band{background:var(--red);color:#fff;padding:14px 22px;font-weight:800;letter-spacing:.12em}
.body{padding:22px}
.merchant{font-size:22px;font-weight:800;margin:0}.order{color:var(--muted);font-size:14px;margin:2px 0 16px}
.bank{display:flex;align-items:center;gap:7px;margin:4px 0 0;font-size:14px;font-weight:600;color:var(--muted)}.bank-logo{border-radius:5px;flex:none}
.amount{font-size:44px;font-weight:800;line-height:1.1;font-variant-numeric:tabular-nums}
.sub{color:var(--muted);font-size:14px;margin-top:4px}
.qr{margin:18px auto 8px;width:260px;height:260px;border:1px solid var(--line);border-radius:14px;padding:8px;background:#fff}
.qr img{width:100%;height:100%;image-rendering:pixelated;display:block}
.timer{text-align:center;font-variant-numeric:tabular-nums;color:var(--muted);font-size:14px}
.bar{height:4px;background:var(--line);border-radius:4px;margin:8px 0 16px;overflow:hidden}.bar i{display:block;height:100%;background:var(--red);width:100%;transition:width 1s linear}
.btn{display:block;width:100%;text-align:center;padding:13px;border-radius:12px;font-weight:700;text-decoration:none;border:0;font-size:16px;cursor:pointer}
.primary{background:var(--ink);color:#fff}.ghost{background:#fff;color:var(--ink);border:1px solid var(--line);margin-top:10px}
.how{font-size:13px;color:var(--muted);margin:14px 0 0;padding-left:18px}.how li{margin:2px 0}
.status{display:flex;align-items:center;gap:10px;justify-content:center;margin-top:18px;font-weight:600}
.dot{width:10px;height:10px;border-radius:50%;background:var(--red);animation:p 1.2s infinite}@keyframes p{50%{opacity:.25}}
.km{display:block;font-weight:400;font-size:13px;color:var(--muted)}
.big{font-size:64px;text-align:center;margin:10px 0 0}.center{text-align:center}.hidden{display:none!important}
.foot{color:var(--muted);font-size:12px;text-align:center;padding:0 22px 18px}`;

/** The platform's logo above the card (ZEROGATEPAYKH). */
const brandHeader = () => `<header class="top"><img src="${esc(brandLogoPath())}" alt="${esc(BRAND.name)}" width="170" height="42"></header>`;

/** The bank the money goes to, with its logo (customers may still pay from any KHQR app). */
function bankLine(bank) {
  const logo = bankLogoPath(bank);
  if (!logo) return '';
  return `\n    <p class="bank"><img class="bank-logo" src="${esc(logo)}" alt="" width="20" height="20">${esc(bankName(bank))}</p>`;
}

/** Payment page: one-time KHQR with the amount locked, live status, countdown, renew on expiry. */
export function renderPayPage({ state, publicId, nonce, bank = null }) {
  // the QR amount sits a few cents off the price (unique among the account's pending requests): a raised amount is
  // explained as a fee, a lowered one is not mentioned
  const extra = toCents(state.pay_amount) - toCents(state.amount);
  const diffText = extra > 0 ? `incl. ${esc(formatMoney(fromCents(extra), state.currency))} fee` : '';
  const json = JSON.stringify({ ...state, id: publicId }).replace(/</g, '\\u003c');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Pay ${esc(formatMoney(state.pay_amount, state.currency))} · ${esc(state.merchant)}</title>
<style nonce="${nonce}">${STYLE}</style></head><body>
${brandHeader()}
<main class="card">
  <div class="band">KHQR</div>
  <div class="body">
    <p class="merchant">${esc(state.merchant)}</p>${bankLine(bank)}
    <p class="order">Order ${esc(state.order_ref)}</p>

    <section id="pending">
      <div class="amount">${esc(formatMoney(state.pay_amount, state.currency))}</div>
      <div class="sub">Order total ${esc(formatMoney(state.amount, state.currency))} ${diffText}</div>
      <div class="qr"><img id="qr" alt="KHQR payment code" src="/pay/${esc(publicId)}/qr.png?v=${state.expires_at}"></div>
      <div class="timer" id="timer">&nbsp;</div><div class="bar"><i id="bar"></i></div>
      <a class="btn primary" id="save" href="/pay/${esc(publicId)}/qr.png?download=1&amp;v=${state.expires_at}">Save QR image</a>
      <ol class="how">
        <li>Open any KHQR banking app (ABA, ACLEDA, Wing, Woori…)</li>
        <li>Tap Scan, then scan this code or pick the saved image</li>
        <li>Confirm. The amount is already filled in, please don't change it</li>
      </ol>
      <div class="status"><span class="dot"></span><span>Waiting for payment<span class="km">កំពុងរង់ចាំការទូទាត់</span></span></div>
    </section>

    <section id="paid" class="hidden center">
      <div class="big">✅</div>
      <div class="amount">${esc(formatMoney(state.pay_amount, state.currency))}</div>
      <p><strong>Payment received</strong><span class="km">ទូទាត់ជោគជ័យ</span></p>
      <p class="sub" id="back"></p>
    </section>

    <section id="expired" class="hidden center">
      <div class="big">⌛</div>
      <p><strong>This QR code has expired</strong><span class="km">QR ផុតកំណត់</span></p>
      <p class="sub">Please don't pay with the old code.</p>
      <button class="btn primary" id="renew">Get a new QR code</button>
    </section>

    <section id="cancelled" class="hidden center">
      <div class="big">✖️</div><p><strong>This payment request was cancelled</strong></p>
    </section>
  </div>
  <div class="foot">Paid to ${esc(state.merchant)} via KHQR. Confirmed automatically from the bank notification.</div>
</main>
<script nonce="${nonce}">
(() => {
  let s = ${json};
  const $ = (id) => document.getElementById(id);
  const total = Math.max(1, s.expires_at - Date.now());
  const show = (name) => ['pending', 'paid', 'expired', 'cancelled'].forEach((n) => $(n).classList.toggle('hidden', n !== name));
  const pad = (n) => String(n).padStart(2, '0');
  function render() {
    let status = s.status;
    if (status === 'pending' && Date.now() >= s.expires_at) status = 'expired';
    show(status);
    if (status === 'expired') $('renew').classList.toggle('hidden', !s.can_renew);
    if (status === 'paid' && s.return_url) {
      $('back').textContent = 'Returning to the shop…';
      setTimeout(() => { location.href = s.return_url; }, 2500);
    }
  }
  function tick() {
    const left = s.expires_at - Date.now();
    if (left <= 0) { render(); return; }
    $('timer').textContent = 'Expires in ' + pad(Math.floor(left / 60000)) + ':' + pad(Math.floor(left / 1000) % 60);
    $('bar').style.width = Math.min(100, (left / total) * 100) + '%';
  }
  async function poll() {
    const graceUntil = s.expires_at + 180000; // a payment made just before expiry can still be confirmed
    while ((s.status === 'pending' || s.status === 'expired') && Date.now() < graceUntil) {
      const waiting = Date.now() < s.expires_at;
      try {
        const r = await fetch('/pay/' + s.id + '/status?wait=' + (waiting ? 25 : 0), { cache: 'no-store' });
        if (r.ok) { const j = await r.json(); s = { ...s, ...j.data, id: s.id }; render(); }
        if (!waiting || !r.ok) await new Promise((res) => setTimeout(res, 5000));
      } catch { await new Promise((res) => setTimeout(res, 3000)); }
    }
  }
  $('renew').addEventListener('click', async () => {
    $('renew').disabled = true;
    const r = await fetch('/pay/' + s.id + '/renew', { method: 'POST' }).catch(() => null);
    if (r && r.ok) location.reload(); else { $('renew').disabled = false; alert('Could not create a new QR code. Please contact the shop.'); }
  });
  render(); tick(); setInterval(tick, 1000); poll();
})();
</script></body></html>`;
}

export function renderMessagePage(message, nonce) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(message)}</title><style nonce="${nonce}">${STYLE}</style></head><body>
${brandHeader()}
<main class="card"><div class="band">KHQR</div><div class="body center"><p><strong>${esc(message)}</strong></p></div></main></body></html>`;
}
