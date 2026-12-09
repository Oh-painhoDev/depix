import 'reflect-metadata';
import { ConsoleLogger, Controller, DynamicModule, Get, Inject, Logger, Module, OnApplicationShutdown } from '@nestjs/common';
import { APP_GUARD, NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { json } from 'express';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import pg from 'pg';
import { AdminController, OperatorGuard } from './admin.js';
import { AuthController, SessionGuard } from './auth.js';
import type { Config } from './config.js';
import { Crypto } from './crypto.js';
import { AdminDepixController } from './admin-depixapp.js';
import { DepixMerchantController, DepixMerchantService, DepixMerchantWebhookController } from './merchant-depix.js';
import { DepixAppClient, DepixAppProvider } from './depixapp.js';
import { Problem, ProblemFilter } from './http.js';
import { OperationController, OperationService } from './operations.js';
import type { PixProvider } from './provider.js';
import { Reconciler } from './reconciler.js';
import { SponsorController, SponsorService } from './sponsor.js';
import { MerchantController, MerchantService } from './merchant.js';
import { P2dEventService, P2dWebhookController } from './p2d-events.js';
import { AdminP2dController } from './admin-p2d.js';
import { LiquidChain } from './liquid-chain.js';
import { Pix2DepixClient, type Pix2DepixFactory } from './pix2depix.js';
import { CONFIG, DB, DEPIX_CLIENT, PIX2DEPIX, PROVIDER } from './tokens.js';
import { WebhookController } from './webhooks.js';
import { BrswapController, BrswapService, BrswapWebhookController } from './brswap-routes.js';
import { PdvMerchantController, PdvMerchantService } from './pdv-merchant.js';

@Controller()
class HealthController {
  constructor(@Inject(DB) private db: pg.Pool, @Inject(CONFIG) private config: Config) {}
  @Get('health') async get() { await this.db.query('SELECT 1'); return { status: 'ok' }; }
  /** Public: the wallet shows a test-mode banner with a DePix App sk_test_ key, and hides Pix when there is no key. */
  @Get('v1/config') settings() { return { sandbox: this.config.depixSandbox, pix: this.config.depixEnabled }; }
}

@Module({})
class AppModule implements OnApplicationShutdown {
  constructor(@Inject(DB) private db: pg.Pool) {}
  async onApplicationShutdown() { await this.db.end(); }

  static forRoot(config: Config, provider: PixProvider, pix2depix: Pix2DepixFactory): DynamicModule {
    const db = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });
    return {
      module: AppModule,
      imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: config.rateLimit }])],
      controllers: [HealthController, AuthController, OperationController, SponsorController, MerchantController, P2dWebhookController, WebhookController, AdminController, AdminP2dController, AdminDepixController, DepixMerchantController, DepixMerchantWebhookController, BrswapController, BrswapWebhookController, PdvMerchantController],
      providers: [
        { provide: DB, useValue: db },
        { provide: CONFIG, useValue: config },
        { provide: Crypto, useValue: new Crypto(config.dataKey, config.hmacKey) },
        { provide: PROVIDER, useValue: provider },
        { provide: PIX2DEPIX, useValue: pix2depix },
        { provide: DEPIX_CLIENT, useValue: config.depixApiKey ? new DepixAppClient(config.depixApiUrl, config.depixApiKey) : null },
        { provide: APP_GUARD, useClass: ThrottlerGuard },
        OperationService, DepixMerchantService, Reconciler, SponsorService, MerchantService, P2dEventService, LiquidChain, SessionGuard, OperatorGuard, BrswapService, PdvMerchantService,
      ],
    };
  }
}

const ORDER = ['debug', 'log', 'warn', 'error', 'fatal'] as const;

/** Without DEPIX_API_KEY: OperationService refuses first; this only makes sure nothing ever reaches DePix App. */
const pixOff = (): never => { throw new Problem(503, 'pix_unavailable', 'Depósito e saque por Pix não estão disponíveis neste servidor'); };
const PIX_OFF: PixProvider = { createDeposit: async () => pixOff(), createWithdrawal: async () => pixOff(), getStatus: async () => pixOff() };

export async function createApp(
  config: Config,
  provider: PixProvider = config.depixApiKey ? new DepixAppProvider(config.depixApiUrl, config.depixApiKey) : PIX_OFF,
  pix2depix: Pix2DepixFactory = (key) => new Pix2DepixClient(config.pix2depixUrl, key, { timeoutMs: config.p2dTimeoutMs, ratePerMinute: config.p2dRatePerMinute }),
) {
  const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot(config, provider, pix2depix), {
    logger: new ConsoleLogger({ json: true, logLevels: ORDER.slice(ORDER.indexOf(config.logLevel)) }), abortOnError: false, bodyParser: false,
  });
  // JSON bodies are capped at 100 kB, except support attachments (about 3 MB once decoded, so about 4 MB in base64).
  // The raw bytes are kept for webhook signatures.
  const keepRaw = (req: any, _res: unknown, buf: Buffer) => { req.rawBody = buf; };
  app.use(/^\/v1\/admin\/depixapp\/tickets\/[^/]+\/attachments$/, json({ limit: '4500kb', verify: keepRaw }));
  app.use(json({ limit: '100kb', verify: keepRaw }));
  if (config.depixSandbox) new Logger('config').warn('DEPIX_API_KEY is sk_test_: DePix App sandbox, nothing is paid');
  if (!config.depixEnabled) new Logger('config').warn('No DEPIX_API_KEY: Pix deposit and withdrawal are off');
  app.set('trust proxy', config.trustProxy);
  app.disable('x-powered-by');
  app.enableCors({ origin: config.webOrigin, methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], allowedHeaders: ['authorization', 'content-type', 'idempotency-key'] });
  app.useGlobalFilters(new ProblemFilter());
  app.enableShutdownHooks();
  return app;
}
