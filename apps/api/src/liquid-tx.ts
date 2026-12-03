/**
 * Reads what the operator must check before co-signing: the coins a Liquid transaction spends,
 * and its explicit outputs. Confidential amounts and assets stay unknown (undefined).
 */
export type TxOutput = { asset?: string; value?: bigint; script: string };
export type ParsedTx = { inputs: { txid: string; vout: number }[]; outputs: TxOutput[] };

export function parseTx(hex: string): ParsedTx {
  const b = Buffer.from(hex, 'hex');
  let at = 0;
  const take = (n: number) => {
    if (at + n > b.length) throw new Error('truncated transaction');
    const s = b.subarray(at, at + n);
    at += n;
    return s;
  };
  const varint = () => {
    const first = take(1)[0];
    if (first < 0xfd) return first;
    if (first === 0xfd) return take(2).readUInt16LE();
    if (first === 0xfe) return take(4).readUInt32LE();
    throw new Error('count too large');
  };
  const sized = (prefix: number, explicit: number, size: number) => {
    if (prefix === 0) return undefined;
    if (prefix === explicit) return take(size);
    take(32); // a commitment, prefix 8, 9, 10 or 11
    return undefined;
  };

  take(4); // version
  take(1); // witness flag
  const inputs = Array.from({ length: varint() }, () => {
    const txid = Buffer.from(take(32)).reverse().toString('hex');
    const index = take(4).readUInt32LE();
    // Issuance (bit 31) and peg-in (bit 30) inputs carry extra fields and are never needed here.
    if (index !== 0xffffffff && index & 0xc0000000) throw new Error('issuance or peg-in input');
    take(varint()); // scriptSig
    take(4); // sequence
    return { txid, vout: index };
  });
  const outputs = Array.from({ length: varint() }, (): TxOutput => {
    const asset = sized(take(1)[0], 1, 32);
    const value = sized(take(1)[0], 1, 8);
    const nonce = take(1)[0];
    if (nonce !== 0) take(32);
    return {
      ...(asset && { asset: Buffer.from(asset).reverse().toString('hex') }),
      ...(value && { value: value.readBigUInt64BE() }),
      script: take(varint()).toString('hex'),
    };
  });
  return { inputs, outputs };
}
