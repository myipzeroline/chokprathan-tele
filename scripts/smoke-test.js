// End-to-end check of a running deployment with a REAL payment:
//   npm run smoke                                   -> uses PUBLIC_BASE_URL from .env, $0.20
//   npm run smoke -- https://abax.chokprathan.com 0.50
// Creates a payment request, shows its KHQR right here in the terminal, then waits until it is paid.
import QRCode from 'qrcode';
import { config } from '../src/config.js';

const base = (process.argv[2] || config.http.publicBaseUrl).replace(/\/+$/, '');
const amount = process.argv[3] || '0.20';
const waitMinutes = Number(process.env.SMOKE_WAIT_MIN ?? 10);
const headers = {
  authorization: `Bearer ${config.http.apiToken}`,
  'content-type': 'application/json',
  'user-agent': 'aba-tele-smoke-test/1',
};
const step = (ok, text) => console.log(`${ok ? '✅' : '❌'} ${text}`);
const stop = (text) => {
  step(false, text);
  process.exit(1);
};

console.log(`ทดสอบ ${base}\n`);

// 1. the domain reaches this app (not another site / Cloudflare error page)
const probe = await fetch(`${base}/pay/AAAAAAAAAAAAAAAAAAAAAA`, { headers }).catch((err) => stop(`เข้า ${base} ไม่ได้: ${err.message}`));
const probeText = await probe.text();
if (!/Payment request not found/.test(probeText)) {
  stop(`โดเมนยังไม่ได้ชี้มาที่ระบบนี้ (HTTP ${probe.status}${probe.headers.get('server') ? `, server: ${probe.headers.get('server')}` : ''}) ตรวจ DNS / Cloudflare / การตั้งค่าบน server`);
}
step(true, 'โดเมนเข้าถึงระบบได้');

// 2. create a payment request
const orderRef = `SMOKE-${Date.now()}`;
const res = await fetch(`${base}/api/payment-intents`, { method: 'POST', headers, body: JSON.stringify({ order_ref: orderRef, amount, currency: 'USD' }) });
const body = await res.json().catch(() => ({}));
if (res.status === 401) stop('API_TOKEN ใน .env ของเครื่องนี้ไม่ตรงกับบน server');
if (!res.ok) stop(`สร้างคำขอชำระเงินไม่ได้ (HTTP ${res.status}): ${body.message ?? body.error ?? ''}`);
const intent = body.data;
step(true, `สร้างคำขอแล้ว: order ${orderRef} ราคา $${intent.amount} -> ให้จ่าย $${intent.pay_amount}`);

// 3. show the KHQR in the terminal + the payment page link
console.log(`\nสแกน QR นี้ด้วย ABA (ต้องขึ้น ${'BOU BIBI'} · ${intent.pay_amount} USD) หรือเปิดลิงก์บนมือถือ:\n${intent.pay_url}\n`);
console.log(await QRCode.toString(intent.qr_string, { type: 'terminal', small: true, errorCorrectionLevel: 'M' }));
console.log(`รอการชำระเงินสูงสุด ${waitMinutes} นาที (Ctrl+C เพื่อยกเลิก)…`);

// 4. long-poll until it is no longer pending
const deadline = Date.now() + waitMinutes * 60_000;
while (Date.now() < deadline) {
  const r = await fetch(`${base}/api/payment-intents/${orderRef}?wait=25`, { headers }).catch(() => null);
  const d = r?.ok ? (await r.json()).data : null;
  if (d && d.status !== 'pending') {
    if (d.status === 'paid') {
      step(true, `ชำระแล้ว! trx ${d.trx_id} เวลา ${d.paid_at} (จับคู่: ${d.matched_by})`);
      process.exit(0);
    }
    stop(`สถานะ: ${d.status} (QR หมดอายุก่อนจ่าย) รันใหม่อีกครั้ง`);
  }
}
step(false, 'ยังไม่ได้รับเงินภายในเวลาที่รอ');
await fetch(`${base}/api/payment-intents/${orderRef}/cancel`, { method: 'POST', headers }).catch(() => {});
process.exit(1);
