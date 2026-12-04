import { randomUUID } from 'node:crypto';
import * as lwk from 'lwk_node';
import type { DepositRequest, PixProvider, WithdrawalRequest } from '../src/provider.js';
import { ProviderRejected } from '../src/provider.js';

const net = lwk.Network.mainnet();
export const newAddress = () =>
  new lwk.Wollet(net, new lwk.Signer(lwk.Mnemonic.fromRandom(12), net).wpkhSlip77Descriptor()).address(0).address().toString();

export const newAddressUnconfidential = () =>
  new lwk.Wollet(net, new lwk.Signer(lwk.Mnemonic.fromRandom(12), net).wpkhSlip77Descriptor()).address(0).address().toUnconfidential().toString();

/** Only for automated tests; never part of the running system. */
export class FakeProvider implements PixProvider {
  private statuses = new Map<string, string>();
  /** Behaves like a DePix App sk_test_ key: placeholder address and no fee output on withdrawals. */
  constructor(readonly sandbox = false) {}

  async createDeposit(_: DepositRequest) {
    const fail = this.failNext.shift();
    if (fail) throw fail;
    const id = randomUUID();
    this.statuses.set(id, 'pending');
    return { id, pixCode: `PIX-${id}` };
  }

  async createWithdrawal(r: WithdrawalRequest) {
    const feeCents = 100, payoutCents = r.amountCents - 200;
    if (payoutCents < 500) throw new ProviderRejected('amount_out_of_range');
    const id = randomUUID();
    this.statuses.set(id, 'unsent');
    if (this.sandbox) return { id, address: 'SANDBOX-LIQUID-ADDRESS-DO-NOT-PAY', payoutCents, depositCents: r.amountCents };
    return { id, address: newAddress(), payoutCents, depositCents: r.amountCents - feeCents, feeCents, feeAddress: newAddressUnconfidential() };
  }

  /** Calls to getStatus, so tests can see a webhook was handled without asking again. */
  statusCalls = 0;
  extra = new Map<string, { liquidTxid?: string; rejectionReasons?: string[] }>();
  /** Next creations fail this way, then succeed. */
  failNext: Error[] = [];

  async getStatus(_kind: string, id: string) { this.statusCalls++; return { status: this.statuses.get(id) ?? 'unknown', ...this.extra.get(id) }; }
  async setStatus(id: string, status: string, extra?: { liquidTxid?: string; rejectionReasons?: string[] }) {
    this.statuses.set(id, status);
    if (extra) this.extra.set(id, extra);
  }
}
