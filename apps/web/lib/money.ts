// DePix on Liquid uses 8 decimals: one cent is 1,000,000 base units.
export const centsToSats = (cents: number) => BigInt(cents) * 1_000_000n;

function parse(text: string, decimals: number): bigint | null {
  const m = new RegExp(`^(\\d{1,3}(?:\\.\\d{3})+|\\d+)(?:,(\\d{1,${decimals}}))?$`).exec(text.trim());
  return m ? BigInt(m[1].replace(/\./g, '') + (m[2] ?? '').padEnd(decimals, '0')) : null;
}
export const parseSats = (text: string) => parse(text, 8);

/** Exact conversion of a plain decimal with a dot ("50.00", as BrSwap sends it) into base units. */
export function toBaseUnits(text: string, decimals = 8): bigint {
  const m = new RegExp(`^(\\d{1,12})(?:\\.(\\d{1,${decimals}}))?$`).exec(text);
  const v = m ? BigInt(m[1] + (m[2] ?? '').padEnd(decimals, '0')) : 0n;
  if (v <= 0n) throw new Error('Valor inválido');
  return v;
}
export function parseCents(text: string): number | null {
  const v = parse(text, 2);
  return v === null ? null : Number(v);
}

export function formatSats(sats: bigint): string {
  const s = sats.toString().padStart(9, '0');
  return `${group(s.slice(0, -8))},${s.slice(-8).replace(/0{1,6}$/, '')}`;
}
export function formatCents(cents: number): string {
  const s = String(cents).padStart(3, '0');
  return `R$ ${group(s.slice(0, -2))},${s.slice(-2)}`;
}
const group = (int: string) => int.replace(/\B(?=(\d{3})+$)/g, '.');

// Estimates from DePix App's published prices; the exact amounts come from the provider's answer.
export const depositFeeCents = (cents: number) => Math.round(cents * 0.02) + 99;
export const withdrawalFeeCents = (cents: number) => cents <= 10000 ? Math.round(cents * 0.01) + 100 : Math.round(cents * 0.02);
