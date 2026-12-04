import { ArgumentsHost, Catch, ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';

export class Problem extends HttpException {
  constructor(status: number, readonly code: string, title: string, readonly retryAfterSeconds?: number) { super(title, status); }
}

const LABEL: Record<string, string> = { amountCents: 'valor', taxId: 'CPF ou CNPJ', address: 'endereço Liquid', pixKey: 'chave Pix', reason: 'motivo' };

export function parse<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const r = schema.safeParse(value);
  if (!r.success) throw new Problem(400, 'invalid_request', `Campo inválido: ${r.error.issues.map((i) => LABEL[i.path.join('.')] ?? (i.path.join('.') || 'requisição')).join(', ')}`);
  return r.data;
}
export const uuid = (v: unknown) => parse(z.uuid(), v);

@Catch()
export class ProblemFilter implements ExceptionFilter {
  private log = new Logger('http');

  catch(e: unknown, host: ArgumentsHost) {
    const status = e instanceof HttpException ? e.getStatus() : 500;
    // Never log request bodies: they carry CPF and Pix keys.
    if (status >= 500) this.log.error(e instanceof Error ? (e.stack ?? e.message) : String(e));
    const title = e instanceof HttpException ? e.message : 'Erro interno';
    const code = e instanceof Problem ? e.code : `http_${status}`;
    const res = host.switchToHttp().getResponse<Response>();
    if (e instanceof Problem && e.retryAfterSeconds) res.setHeader('retry-after', String(e.retryAfterSeconds));
    res.status(status).type('application/problem+json')
      .send(JSON.stringify({ type: 'about:blank', title, status, code }));
  }
}
