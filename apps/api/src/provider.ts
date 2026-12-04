import type { Kind } from './status.js';

/** The provider answered and refused: the user can be told why. */
export class ProviderRejected extends Error {}

/** reference identifies the operation, so a provider with idempotency never creates it twice. */
export type DepositRequest = { reference: string; amountCents: number; taxId: string; address: string };
export type WithdrawalRequest = { reference: string; amountCents: number; taxId: string; pixKey: string; refundAddress?: string };
/** depositCents goes to address; the fee, when there is one, must be an extra output of the same transaction. */
export type WithdrawalQuote = { id: string; address: string; payoutCents: number; depositCents: number; feeCents?: number; feeAddress?: string };

/** What the provider reports about one operation. */
export type ProviderStatus = { status: string; liquidTxid?: string; rejectionReasons?: string[] };

export interface PixProvider {
  /** true with a sandbox key: nothing is real, and withdrawals are not paid on-chain. */
  readonly sandbox?: boolean;
  createDeposit(r: DepositRequest): Promise<{ id: string; pixCode: string }>;
  createWithdrawal(r: WithdrawalRequest): Promise<WithdrawalQuote>;
  getStatus(kind: Kind, id: string): Promise<ProviderStatus>;
}
