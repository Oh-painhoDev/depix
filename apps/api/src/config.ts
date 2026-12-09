import * as lwk from 'lwk_node';
import { z } from 'zod';

const isMnemonic = (v: string) => { try { new lwk.Mnemonic(v); return true; } catch { return false; } };

const int = (d: number) => z.coerce.number().int().positive().default(d);
/** docker compose passes an unset variable as '', which means "not configured" here. */
const optional = <T extends z.ZodType>(t: T) => z.preprocess((v) => (v === '' ? undefined : v), t.optional());
const schema = z.object({
  DATABASE_URL: z.string().min(1),
  DATA_KEY: z.string().regex(/^[0-9a-f]{64}$/),
  HMAC_KEY: z.string().regex(/^[0-9a-f]{64}$/),
  // Both optional (owner request, 2026-12-09): without the key the server runs with Pix deposit and withdrawal off.
  WEBHOOK_SECRET: optional(z.string().min(16)),
  // sk_live_ for production; sk_test_ runs the DePix App sandbox (nothing is paid), as the owner asked on 2026-12-04.
  DEPIX_API_KEY: optional(z.string().regex(/^sk_(live|test)_[0-9A-Za-z_]+$/)),
  DEPIX_API_URL: z.url({ protocol: /^https$/ }).default('https://api.depixapp.com'),
  WEB_ORIGIN: z.url({ protocol: /^https$/ }),
  // Signs the operator's L-BTC that pays withdrawal network fees (ADR-10). Keep only what that needs in it.
  OPERATOR_MNEMONIC: z.string().refine(isMnemonic),
  // Owner request (2026-12-09): nothing goes to Blockstream.
  ESPLORA_URL: z.url().default('https://liquid.network/api'),
  P2D_API_URL: z.url({ protocol: /^https$/ }).default('https://apiv2.pix2depix.com'),
  P2D_TIMEOUT_MS: int(12_000),
  /** Calls per minute per merchant key, kept under the provider's own limit. */
  P2D_RATE_LIMIT_PER_MINUTE: int(100),
  SPONSOR_MAX_FEE_SATS: int(500),
  SPONSOR_DAILY_SATS: int(100_000),
  // BrSwap partner keys (conversions to other networks). Optional: without them the conversion route answers 503.
  BRSWAP_API_URL: z.url({ protocol: /^https$/ }).default('https://brswap.me/api/v1'),
  // PDV DEPIX partner API (merchant area): each merchant brings their own key, so only the address is configured.
  PDV_API_URL: z.url({ protocol: /^https$/ }).default('https://pdvdepix.app'),
  BRSWAP_API_KEY: optional(z.string().min(1)),
  BRSWAP_API_SECRET: optional(z.string().min(1)),
  PORT: int(3001),
  TRUST_PROXY: z.coerce.number().int().min(0).default(0),
  LOG_LEVEL: z.enum(['debug', 'log', 'warn', 'error', 'fatal']).default('log'),
  RATE_LIMIT_PER_MINUTE: int(120),
  MIN_CENTS: int(500),
  MAX_CENTS: int(600_000),
  DAILY_CENTS: int(600_000),
  HOURLY_OPERATION_LIMIT: int(10),
  RECONCILE_SECONDS: int(60),
}).refine((e) => !e.DEPIX_API_KEY || e.WEBHOOK_SECRET, { path: ['WEBHOOK_SECRET'], message: 'required with DEPIX_API_KEY' });

export function loadConfig(env: Record<string, string | undefined>) {
  const parsed = schema.safeParse(env);
  // Only field names: values may be secrets.
  if (!parsed.success) throw new Error(`Invalid configuration: ${parsed.error.issues.map((i) => i.path.join('.')).join(', ')}`);
  const e = parsed.data;
  return {
    databaseUrl: e.DATABASE_URL, dataKey: e.DATA_KEY, hmacKey: e.HMAC_KEY, webhookSecret: e.WEBHOOK_SECRET,
    depixApiKey: e.DEPIX_API_KEY, depixEnabled: e.DEPIX_API_KEY !== undefined, depixSandbox: e.DEPIX_API_KEY?.startsWith('sk_test_') ?? false, depixApiUrl: e.DEPIX_API_URL, webOrigin: e.WEB_ORIGIN, port: e.PORT, trustProxy: e.TRUST_PROXY, logLevel: e.LOG_LEVEL,
    rateLimit: e.RATE_LIMIT_PER_MINUTE, minCents: e.MIN_CENTS, maxCents: e.MAX_CENTS, dailyCents: e.DAILY_CENTS,
    hourlyLimit: e.HOURLY_OPERATION_LIMIT, operatorMnemonic: e.OPERATOR_MNEMONIC, esploraUrl: e.ESPLORA_URL, pix2depixUrl: e.P2D_API_URL, p2dTimeoutMs: e.P2D_TIMEOUT_MS, p2dRatePerMinute: e.P2D_RATE_LIMIT_PER_MINUTE,
    sponsorMaxFeeSats: e.SPONSOR_MAX_FEE_SATS, sponsorDailySats: e.SPONSOR_DAILY_SATS, reconcileSeconds: e.RECONCILE_SECONDS,
    brswapApiUrl: e.BRSWAP_API_URL, brswapApiKey: e.BRSWAP_API_KEY, brswapApiSecret: e.BRSWAP_API_SECRET, pdvApiUrl: e.PDV_API_URL,
  };
}
export type Config = ReturnType<typeof loadConfig>;
