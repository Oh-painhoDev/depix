import type * as Lwk from 'lwk_wasm';

/** DePix on Liquid mainnet. */
export const ASSET = '02f22f8d9c76ab41661a2729e4752e2c5d1a263012141b86ea98af5472df5189';
const ESPLORA = process.env.NEXT_PUBLIC_ESPLORA_URL || 'https://blockstream.info/liquid/api';

const normalize = (words: string) => words.trim().toLowerCase().split(/\s+/).join(' ');

export const newMnemonic = (lwk: typeof Lwk) => lwk.Mnemonic.fromRandom(12).toString();

export type Signed = { txid: string; hex: string };
export type Fee = { to: string; sats: bigint };
/** An explicit L-BTC coin of the operator, reserved for one withdrawal. */
export type SponsorCoin = { txid: string; vout: number; value: number; txHex: string; changeAddress: string; maxFeeSats: number };

export function openWallet(lwk: typeof Lwk, input: string, esplora = ESPLORA) {
  const net = lwk.Network.mainnet();
  let mnemonic: Lwk.Mnemonic;
  try { mnemonic = new lwk.Mnemonic(normalize(input)); } catch { throw new Error('Palavras inválidas'); }
  const words = mnemonic.toString();
  const signer = new lwk.Signer(mnemonic, net);
  const wollet = new lwk.Wollet(net, signer.wpkhSlip77Descriptor());
  const policy = net.policyAsset().toString();
  // The default client scans one address at a time and takes about 20 s on a new wallet.
  const client = new lwk.EsploraClient(net, esplora, false, 5, false);
  const of = (b: Lwk.Balance, id: string): bigint => BigInt(b.entries().get(id) ?? 0);
  const depixBalance = () => of(wollet.balance(), ASSET);

  function check(to: string, sats: bigint, providerFee?: Fee) {
    if (sats <= 0n || (providerFee && providerFee.sats <= 0n)) throw new Error('Valor inválido');
    let address: Lwk.Address;
    try { address = lwk.Address.parse(to.trim(), net); } catch {
      // A provider may hand out a non-confidential deposit address; it is accepted, on the right network only.
      try { address = new lwk.Address(to.trim()); } catch { throw new Error('Endereço inválido'); }
      if (address.isMainnet() !== net.isMainnet()) throw new Error('Endereço inválido');
    }
    let feeAddress: Lwk.Address | undefined;
    if (providerFee) {
      // Address.parse only accepts confidential addresses, and this one must not be.
      try { feeAddress = new lwk.Address(providerFee.to); } catch { /* reported below */ }
      if (!feeAddress || feeAddress.isBlinded() || feeAddress.isMainnet() !== net.isMainnet()) throw new Error('Endereço de taxa inválido');
    }
    if (depixBalance() < sats + (providerFee?.sats ?? 0n)) throw new Error('Saldo de DePix insuficiente');
    return { address, feeAddress };
  }

  function build(start: (b: Lwk.TxBuilder) => Lwk.TxBuilder, address: Lwk.Address, sats: bigint, feeAddress?: Lwk.Address, providerFee?: Fee, lbtcChange?: Lwk.Address) {
    try {
      // A non-confidential destination can only receive an explicit output.
      let b = address.isBlinded()
        ? start(net.txBuilder()).addRecipient(address, sats, new lwk.AssetId(ASSET))
        : start(net.txBuilder()).addExplicitRecipient(address, sats, new lwk.AssetId(ASSET));
      if (feeAddress) b = b.addExplicitRecipient(feeAddress, providerFee!.sats, new lwk.AssetId(ASSET));
      if (lbtcChange) b = b.drainLbtcToExplicit(lbtcChange);
      return b.finish(wollet);
    } catch { throw new Error('Não foi possível montar a transação. Confira o L-BTC para a taxa'); }
  }

  return {
    words,
    address: () => wollet.address().address().toString(),
    balance: () => ({ depix: of(wollet.balance(), ASSET), lbtc: of(wollet.balance(), policy) }),
    transactions: () => wollet.transactions().map((t) => ({
      txid: t.txid().toString(), confirmed: t.height() !== undefined, depix: of(t.balance(), ASSET),
    })),
    async sync() {
      const update = await client.fullScan(wollet);
      if (update) wollet.applyUpdate(update);
    },
    /** Counts a transaction before the network reports it. */
    track(hex: string) { wollet.applyTransaction(lwk.Transaction.fromString(hex)); },
    /** Safe to repeat: the same transaction can only be spent once. */
    async broadcast(hex: string) {
      await client.broadcastTx(lwk.Transaction.fromString(hex));
      // The next sync shows it anyway.
      try { this.track(hex); } catch { /* already known */ }
    },
    /**
     * Builds without signing, so the user reviews the fee first. The user's wallet pays the network fee in L-BTC.
     * A provider fee is a second, unblinded DePix output: blinded, it counts as unpaid and the withdrawal is lost.
     */
    prepare(to: string, sats: bigint, providerFee?: Fee) {
      const { address, feeAddress } = check(to, sats, providerFee);
      if (this.balance().lbtc === 0n) throw new Error('Falta L-BTC para a taxa da rede');
      const pset = build((b) => b, address, sats, feeAddress, providerFee);
      let signed: Signed | undefined;
      return {
        to: to.trim(), sats, fee: wollet.psetDetails(pset).balance().fee(), providerFee, sponsored: false,
        sign(): Signed {
          if (!signed) {
            const tx = wollet.finalize(signer.sign(pset)).extractTx();
            signed = { txid: tx.txid().toString(), hex: tx.toString() };
          }
          return signed;
        },
      };
    },
    /**
     * A Pix withdrawal whose network fee the operator pays (ADR-10): its explicit L-BTC coin is an extra input,
     * its change goes back explicitly, and only the user's DePix inputs are spent from this wallet.
     * The result is signed by this wallet only; the operator co-signs and broadcasts.
     */
    prepareWithdrawal(to: string, sats: bigint, providerFee: Fee | undefined, coin: SponsorCoin) {
      const { address, feeAddress } = check(to, sats, providerFee);
      const mine = wollet.utxos().filter((u) => u.unblinded().asset().toString() === ASSET).map((u) => u.outpoint());
      const external = new lwk.ExternalUtxo(coin.vout, lwk.Transaction.fromString(coin.txHex),
        lwk.TxOutSecrets.fromExplicit(new lwk.AssetId(policy), BigInt(coin.value)), wollet.maxWeightToSatisfy(), true);
      let change: Lwk.Address;
      try { change = new lwk.Address(coin.changeAddress); } catch { throw new Error('Resposta inválida do servidor'); }
      const pset = build((b) => b.setWalletUtxos(mine).addExternalUtxos([external]), address, sats, feeAddress, providerFee, change);
      const fee = wollet.psetDetails(pset).balance().fee();
      if (fee > BigInt(coin.maxFeeSats)) throw new Error('Taxa da rede acima do limite. Tente de novo mais tarde');
      let signed: string | undefined;
      return {
        to: to.trim(), sats, fee, providerFee, sponsored: true,
        signPset: () => (signed ??= signer.sign(pset).toString()),
      };
    },
  };
}
export type Wallet = ReturnType<typeof openWallet>;
