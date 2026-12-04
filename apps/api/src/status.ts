export type Kind = 'deposit' | 'withdrawal';
export type Status = 'creating' | 'pending' | 'processing' | 'review' | 'completed' | 'failed' | 'expired' | 'canceled' | 'refunded';

const FINAL: Status[] = ['completed', 'failed', 'canceled', 'refunded'];
export const canTransition = (from: Status, to: Status) => from !== to && !FINAL.includes(from);

// 'confirmed' is what the DePix App sandbox (sk_test_) reports for a withdrawal.
// Eulen's vocabulary (https://docs.eulen.app/-possible-statuses-1443187m0.md) plus DePix App's (https://depixapp.com/docs).
const MAP: Record<Kind, Record<string, Status>> = {
  deposit: {
    pending: 'pending', pending_pix2fa: 'review', under_review: 'review', under_bank_review: 'review', approved: 'processing', delayed: 'processing',
    depix_sent: 'completed', will_refund: 'review', no_depix_to_send: 'review', refunded: 'refunded',
    // Not final: the provider still owes an outcome.
    canceled: 'canceled', expired: 'expired', error: 'review',
  },
  withdrawal: {
    unsent: 'pending', sending: 'processing', sent: 'completed', confirmed: 'completed', returned: 'review', replaced: 'review',
    refunded: 'refunded', canceled: 'canceled', cancelled: 'canceled', expired: 'expired', error: 'review',
  },
};

/** null: unknown to us, so the operation keeps its status. */
export const mapStatus = (kind: Kind, provider: string): Status | null => MAP[kind][provider] ?? null;
