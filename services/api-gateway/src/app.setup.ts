import { finished } from 'node:stream';
import type { ArgumentsHost, NestInterceptor } from '@nestjs/common';
import { type AbstractHttpAdapter, BaseExceptionFilter, HttpAdapterHost } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import express, { type Request } from 'express';
import helmet from 'helmet';
import type { GatewayConfig } from './config/gateway.config.js';

/**
 * Largest accepted JSON body. The biggest valid scan report, 10,000 SHA-512 hashes, is about
 * 1.3 MB; Express's default of 100 kB would refuse reports long before validation sees them.
 */
export const MAX_BODY_SIZE = 2 * 1024 * 1024;

const parseJson = express.json({ limit: MAX_BODY_SIZE });

/**
 * Parses the JSON body after the guards: the rate limit refuses a request without parsing its
 * body, and counts malformed and oversized bodies like any other. Parser errors get the answers
 * they get as middleware (`mapException`).
 */
const parseJsonAfterGuards = (adapter: AbstractHttpAdapter): NestInterceptor => ({
  async intercept(context, next) {
    const http = context.switchToHttp();
    await new Promise<void>((resolve, reject) =>
      parseJson(http.getRequest(), http.getResponse(), (error?: unknown) =>
        error ? reject(adapter.mapException(error)) : resolve(),
      ),
    );
    return next.handle();
  },
});

class AnswerAfterBody extends BaseExceptionFilter {
  override catch(exception: unknown, host: ArgumentsHost): void {
    const req = host.switchToHttp().getRequest<Request>();
    // An answer sent mid-upload (a 429 from the guard) lets Node close a `Connection: close`
    // socket with the body unread, and the client sees a reset instead; discard the rest first.
    if (req.complete) return super.catch(exception, host);
    let read = 0;
    req.on('data', (chunk: Buffer) => {
      read += chunk.length;
      // No valid request is this large: close rather than read an unbounded body.
      if (read > MAX_BODY_SIZE) req.socket.destroy();
    });
    finished(req, (error) => {
      if (!error) super.catch(exception, host);
    });
  }
}

/**
 * HTTP setup shared by `main.ts` and the integration tests. Create the app with
 * `bodyParser: false`, so no body is parsed before the guards, and call this before `init` or
 * `listen`.
 */
export function configureApp(app: NestExpressApplication, config: GatewayConfig): void {
  if (config.trustProxy !== undefined) {
    app.set('trust proxy', config.trustProxy);
  }
  app.use(helmet());
  app.enableCors({ origin: config.webOrigin });
  const { httpAdapter } = app.get(HttpAdapterHost);
  app.useGlobalInterceptors(parseJsonAfterGuards(httpAdapter));
  app.useGlobalFilters(new AnswerAfterBody(httpAdapter));
  app.setGlobalPrefix('api');
}
