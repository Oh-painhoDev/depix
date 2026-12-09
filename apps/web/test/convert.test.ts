import { describe, expect, test } from 'vitest';
import { toBaseUnits } from '../lib/money';

// BrSwap answers amounts as text with a dot ("50.00"). Liquid assets here have 8 decimals.
describe('toBaseUnits', () => {
  test('converts a whole and a fractional amount exactly', () => {
    expect(toBaseUnits('50.00')).toBe(5_000_000_000n);
    expect(toBaseUnits('0.5')).toBe(50_000_000n);
    expect(toBaseUnits('0.00000001')).toBe(1n);
  });
  test('does not lose precision with long decimal strings', () => {
    expect(toBaseUnits('123456.12345678')).toBe(12_345_612_345_678n);
  });
  test('refuses anything that is not a plain positive decimal', () => {
    expect(() => toBaseUnits('')).toThrow('Valor inválido');
    expect(() => toBaseUnits('1,5')).toThrow('Valor inválido');
    expect(() => toBaseUnits('-1')).toThrow('Valor inválido');
    expect(() => toBaseUnits('0.000000001')).toThrow('Valor inválido');
    expect(() => toBaseUnits('1e3')).toThrow('Valor inválido');
  });
});
