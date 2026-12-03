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

  async createDeposit(_: DepositRequest) {
    const id = randomUUID();
    this.statuses.set(id, 'pending');
    return { id, pixCode: `PIX-${id}` };
  }

  async createWithdrawal(r: WithdrawalRequest) {
    const feeCents = 100, payoutCents = r.amountCents - 200;
    if (payoutCents < 500) throw new ProviderRejected('amount_out_of_range');
    const id = randomUUID();
    this.statuses.set(id, 'unsent');
    return { id, address: newAddress(), payoutCents, depositCents: r.amountCents - feeCents, feeCents, feeAddress: newAddressUnconfidential() };
  }

  async getStatus(_kind: string, id: string) { return this.statuses.get(id) ?? 'unknown'; }
  async setStatus(id: string, status: string) { this.statuses.set(id, status); }
}
