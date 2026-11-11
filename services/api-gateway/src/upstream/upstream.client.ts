import { BadGatewayException, HttpException, Inject, Injectable, Logger } from '@nestjs/common';
import { gatewayConfig, type GatewayConfig } from '../config/gateway.config.js';

/** Forwards UI requests to the internal API of the service that owns the data. */
@Injectable()
export class UpstreamClient {
  private readonly logger = new Logger(UpstreamClient.name);

  constructor(@Inject(gatewayConfig.KEY) private readonly config: GatewayConfig) {}

  /** Returns the upstream JSON body, or throws with the upstream status and body. */
  async request<T>(baseUrl: string, path: string, init: RequestInit = {}): Promise<T> {
    let response: Response;
    try {
      response = await fetch(new URL(path, baseUrl), {
        ...init,
        headers: { 'content-type': 'application/json', ...init.headers },
        signal: AbortSignal.timeout(this.config.upstreamTimeoutMs),
      });
    } catch (error) {
      this.logger.error(`${baseUrl}${path} unreachable`, String(error));
      throw new BadGatewayException('Upstream service unavailable');
    }

    const text = await response.text();
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      // Not from the service itself, e.g. an HTML error page from a proxy in between.
      this.logger.error(`${baseUrl}${path} answered ${response.status} with a non-JSON body`);
      throw new BadGatewayException('Upstream service sent an invalid response');
    }
    if (!response.ok) {
      throw new HttpException(body ?? response.statusText, response.status);
    }
    return body as T;
  }
}

/** Rebuilds a query string from parsed query parameters. */
export function withQuery(path: string, query: Record<string, string | string[]>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    for (const item of Array.isArray(value) ? value : [value]) {
      params.append(key, item);
    }
  }
  const search = params.toString();
  return search ? `${path}?${search}` : path;
}
