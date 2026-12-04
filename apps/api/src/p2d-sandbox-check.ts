/**
 * Runs the documented sandbox flow against the real Pix2DePix API with a test key, and prints what happened.
 * No money moves: the key must start with p2d_test_, and anything else stops the script before any call.
 *
 *   P2D_SANDBOX_KEY=p2d_test_... npm run p2d:sandbox -w @depix/api
 */
import { randomUUID } from 'node:crypto';
import { Pix2DepixClient } from './pix2depix.js';

const key = process.env.P2D_SANDBOX_KEY ?? '';
if (!/^p2d_test_\w+$/.test(key)) {
  console.error('P2D_SANDBOX_KEY must be a sandbox key (p2d_test_...). Nothing was called.');
  process.exit(2);
}
const api = new Pix2DepixClient(process.env.P2D_API_URL ?? 'https://apiv2.pix2depix.com', key);
const results: { step: string; ok: boolean; detail: string }[] = [];
async function step<T>(name: string, run: () => Promise<T>, check: (r: T) => string | true) {
  try {
    const r = await run();
    const verdict = check(r);
    results.push({ step: name, ok: verdict === true, detail: verdict === true ? 'ok' : verdict });
    return r;
  } catch (e) {
    results.push({ step: name, ok: false, detail: e instanceof Error ? e.message : String(e) });
    return undefined;
  }
}

const account = await step('GET /v1/account', () => api.account(), (a) => (a.environment === 'test' ? true : `environment=${a.environment}`));
if (account) {
  const externalId = `sandbox-check-${randomUUID()}`;
  const body = { amountInCents: 1500, payerTaxNumber: '52998224725', payerName: 'Teste Sandbox', externalId, description: 'Verificação automática' };
  const charge = await step('POST /v1/charges', () => api.createCharge(body, externalId), (c) => (c.status === 'awaiting_payment' && !!c.pix?.qrCode ? true : `status=${c.status}`));
  await step('POST /v1/charges (repeat, same externalId)', () => api.createCharge(body, externalId), (c) => (c.id === charge?.id ? true : 'a second charge was created'));
  if (charge) {
    await step('advance -> paid_pending_settlement', () => api.advanceCharge(charge.id, 'paid_pending_settlement'), (c) => (c.status === 'paid_pending_settlement' ? true : c.status));
    await step('advance -> settled', () => api.advanceCharge(charge.id, 'settled'), (c) => (c.status === 'settled' ? true : c.status));
    await step('GET /v1/charges/{id}', () => api.getCharge(charge.id), (c) => (c.status === 'settled' && c.amount.grossInCents === 1500 ? true : `status=${c.status}`));
  }
  const other = await step('POST /v1/charges (to cancel)', () => api.createCharge({ ...body, externalId: externalId + '-c' }, externalId + '-c'), () => true);
  if (other) await step('POST /v1/charges/{id}/cancel', () => api.cancelCharge(other.id), (c) => (c.status === 'canceled' ? true : c.status));
  await step('GET /v1/withdrawals/quote', () => api.quote({ amountInCents: 2000 }), (q) => (q.depixInCents === q.payoutInCents + q.feeInCents ? true : 'amounts do not add up'));
  const w = await step('POST /v1/withdrawals', () => api.createWithdrawal({ amountInCents: 2000, pixKeyType: 'cpf', pixKey: '52998224725', payeeTaxNumber: '52998224725', externalId: externalId + '-w' }, externalId + '-w'),
    (x) => (x.status === 'awaiting_deposit' ? true : x.status));
  if (w) {
    await step('advance withdrawal -> processing', () => api.advanceWithdrawal(w.id, 'processing'), (x) => (x.status === 'processing' ? true : x.status));
    await step('advance withdrawal -> paid', () => api.advanceWithdrawal(w.id, 'paid'), (x) => (x.status === 'paid' && !!x.pix?.endToEndId ? true : x.status));
  }
  await step('POST /v1/webhooks/test', () => api.testWebhook(), () => true);
}

for (const r of results) console.log(`${r.ok ? 'OK  ' : 'FAIL'} ${r.step}${r.ok ? '' : `: ${r.detail}`}`);
const failed = results.filter((r) => !r.ok).length;
console.log(`${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
