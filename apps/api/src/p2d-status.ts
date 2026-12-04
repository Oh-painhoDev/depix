/**
 * Pix2DePix state machines (https://www.pix2depix.com/docs/status). A charge never goes back, and a final state
 * never changes, with one documented exception: a canceled QR that the customer still pays moves to
 * paid_pending_settlement. "creating" is ours: saved here, not yet answered by the provider.
 */
const CHARGE_NEXT: Record<string, string[]> = {
  created: ['awaiting_payment', 'paid_pending_settlement', 'expired', 'canceled', 'failed', 'settled', 'refunded'],
  awaiting_payment: ['paid_pending_settlement', 'expired', 'canceled', 'failed', 'settled', 'refunded'],
  canceled: ['paid_pending_settlement', 'settled', 'refunded'],
  paid_pending_settlement: ['settled', 'refunded'],
};
const WITHDRAWAL_NEXT: Record<string, string[]> = {
  awaiting_deposit: ['processing', 'paid', 'failed'],
  processing: ['paid', 'failed'],
};

export const CHARGE_FINAL = ['settled', 'expired', 'failed', 'refunded'];
export const WITHDRAWAL_FINAL = ['paid', 'failed'];

/** True when a status read from the provider may replace the stored one. The same status refreshes details. */
export const chargeMayMove = (from: string, to: string) => from === 'creating' || from === to || (CHARGE_NEXT[from] ?? []).includes(to);
export const withdrawalMayMove = (from: string, to: string) => from === 'creating' || from === to || (WITHDRAWAL_NEXT[from] ?? []).includes(to);
