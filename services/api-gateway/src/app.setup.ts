import { ValidationPipe } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import helmet from 'helmet';
import type { GatewayConfig } from './config/gateway.config.js';

/**
 * Largest accepted JSON body. The biggest valid scan report, 10,000 SHA-512 hashes, is about
 * 1.3 MB; Express's default of 100 kB would refuse reports long before validation sees them.
 */
export const MAX_BODY_SIZE = '2mb';

/** HTTP setup shared by `main.ts` and the integration tests. Call before `init` or `listen`. */
export function configureApp(app: NestExpressApplication, config: GatewayConfig): void {
  app.useBodyParser('json', { limit: MAX_BODY_SIZE });
  app.use(helmet());
  app.enableCors({ origin: config.webOrigin });
  app.setGlobalPrefix('api');
  app.useGlobalPipes(
    new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
  );
}
