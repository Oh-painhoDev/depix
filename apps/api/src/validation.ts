import * as lwk from 'lwk_node';

const digit = (base: string, weights: number[]) => {
  const r = weights.reduce((s, w, i) => s + (base.charCodeAt(i) - 48) * w, 0) % 11;
  return r < 2 ? 0 : 11 - r;
};
const CPF_WEIGHTS = [10, 9, 8, 7, 6, 5, 4, 3, 2];
const CNPJ_WEIGHTS = [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];

// The second digit uses the same weights, preceded by the next one up (11 for CPF, 6 for CNPJ).
const check = (v: string, w: number[]) => v.slice(w.length) === `${digit(v, w)}${digit(v, [w[0] + 1, ...w])}`;

export function isValidTaxId(v: string): boolean {
  if (/^(.)\1*$/.test(v)) return false;
  if (/^\d{11}$/.test(v)) return check(v, CPF_WEIGHTS);
  // Alphanumeric CNPJ: each character is worth its ASCII code minus 48.
  if (/^[0-9A-Z]{12}\d{2}$/.test(v)) return check(v, CNPJ_WEIGHTS);
  return false;
}

export function isPixKey(v: string): boolean {
  return isValidTaxId(v)
    || (v.length <= 77 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v))
    || /^\+[1-9]\d{10,13}$/.test(v)
    || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
}

export function isLiquidAddress(v: string): boolean {
  try { return lwk.Address.parse(v, lwk.Network.mainnet()).isBlinded(); } catch { return false; }
}
