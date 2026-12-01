// End-to-end check of a running deployment with a REAL payment, through the merchant API:
//   npm run smoke -- --key mk_... --secret sk_...                      (base URL = PUBLIC_BASE_URL)
//   npm run smoke -- --key mk_... --secret sk_... --base https://abax.chokprathan.com --amount 0.50
// The key comes from the console: merchant -> Developers -> create API key.
// Creates a payment request, shows its KHQR right here in the terminal, then waits until it is paid.
import QRCode from 'qrcode';
import { parseArgs } from 'node:util';
import { config } from '../src/config.js';
import { AbaPayClient, AbaPayError } from '../examples/node-client.mjs';

const { values: opts } = parseArgs({
  options: {
    key: { type: 'string', default: process.env.SMOKE_KEY_ID ?? '' },
    secret: { type: 'string', default: process.env.SMOKE_SECRET ?? '' },
    base: { type: 'string', default: config.http.publicBaseUrl },
    amount: { type: 'string', default: '0.20' },
    currency: { type: 'string', default: 'USD' },
    account: { type: 'string' },
    minutes: { type: 'string', default: '10' },
  },
});
const step = (ok, text) => console.log(`${ok ? '✅' : '❌'} ${text}`);
const stop = (text) => {
  step(false, text);
  process.exit(1);
};
if (!opts.key || !opts.secret) stop('ต้องระบุ --key mk_... และ --secret sk_... (สร้างในหน้า console > นักพัฒนา)');

const base = opts.base.replace(/\/+$/, '');
const aba = new AbaPayClient({ baseUrl: base, keyId: opts.key, secret: opts.secret });
console.log(`ทดสอบ ${base}\n`);

// 1. the domain reaches this app
const health = await fetch(`${base}/health`).catch((err) => stop(`เข้า ${base} ไม่ได้: ${err.message}`));
const h = await health.json().catch(() => null);
if (!h || typeof h.ok !== 'boolean') stop(`โดเมนยังไม่ได้ชี้มาที่ระบบนี้ (HTTP ${health.status}) ตรวจ DNS / Cloudflare / server`);
if (!h.ok) stop('ระบบต่อฐานข้อมูลไม่ได้');
step(true, 'โดเมนเข้าถึงระบบได้ และฐานข้อมูลพร้อม');

// 2. signed request works (key, secret, clock)
const ping = await aba.ping().catch((err) => stop(`API key ใช้ไม่ได้: ${err.code ?? ''} ${err.message}`));
step(true, `API key ใช้ได้: ร้าน ${ping.merchant.name}`);

// 3. create a payment request (no order_ref: the server assigns a UUIDv7)
let intent;
try {
  ({ data: intent } = await aba.createPayment({
    amount: opts.amount, currency: opts.currency, accountId: opts.account ? Number(opts.account) : undefined,
  }));
} catch (err) {
  if (err instanceof AbaPayError && err.code === 'account_required') {
    const { data } = await aba.accounts();
    stop(`ร้านนี้มีหลายบัญชี ใส่ --account <id>: ${data.map((a) => `${a.id}=${a.label}${a.ready ? '' : ' (ยังไม่พร้อม)'}`).join(', ')}`);
  }
  stop(`สร้างคำขอชำระเงินไม่ได้: ${err.code ?? ''} ${err.message}`);
}
step(true, `สร้างคำขอแล้ว: order ${intent.order_ref} ราคา ${intent.amount} -> ให้จ่าย ${intent.pay_amount} ${intent.currency}`);

// 4. show the KHQR in the terminal + the payment page link
console.log(`\nสแกน QR นี้ด้วย ABA (ยอด ${intent.pay_amount} ${intent.currency}) หรือเปิดลิงก์บนมือถือ:\n${intent.pay_url}\n`);
console.log(await QRCode.toString(intent.qr_string, { type: 'terminal', small: true, errorCorrectionLevel: 'M' }));
console.log(`รอการชำระเงินสูงสุด ${opts.minutes} นาที (Ctrl+C เพื่อยกเลิก)…`);

// 5. long-poll until it is no longer pending
const deadline = Date.now() + Number(opts.minutes) * 60_000;
while (Date.now() < deadline) {
  const r = await aba.getPayment(intent.id, { wait: 25 }).catch(() => null);
  const d = r?.data;
  if (d && d.status !== 'pending') {
    if (d.status === 'paid') {
      step(true, `ชำระแล้ว! trx ${d.trx_id} เวลา ${d.paid_at}`);
      process.exit(0);
    }
    stop(`สถานะ: ${d.status} (QR หมดอายุก่อนจ่าย) รันใหม่อีกครั้ง`);
  }
}
step(false, 'ยังไม่ได้รับเงินภายในเวลาที่รอ');
await aba.cancelPayment(intent.id).catch(() => {});
process.exit(1);
