import { BadGatewayException, HttpException, Inject, Injectable, Logger } from '@nestjs/common';
import { gatewayConfig, type GatewayConfig } from '../config/gateway.config.js';

/** Forwards UI requests to the internal API of the service that owns the data. */
@Injectable()
export class UpstreamClient {
  private readonly logger = new Logger(UpstreamClient.name);

  constructor(@Inject(gatewayConfig.KEY) private readonly config: GatewayConfig) {}

  /**
   * Returns the upstream JSON body. An upstream error is relayed with its own status and body;
   * an unreachable service or a non-JSON answer becomes 502.
   */
  async request<T>(baseUrl: string, path: string, options: RequestInit = {}): Promise<T> {
    const response = await this.send(baseUrl, path, options);
    const body = await this.parseJsonBody(response, baseUrl, path);

    if (!response.ok) {
      throw new HttpException(body ?? response.statusText, response.status);
    }
    return body as T;
  }

  private async send(baseUrl: string, path: string, options: RequestInit): Promise<Response> {
    try {
      return await fetch(new URL(path, baseUrl), {
        ...options,
        headers: { 'content-type': 'application/json', ...options.headers },
        signal: AbortSignal.timeout(this.config.upstreamTimeoutMs),
      });
    } catch (error) {
      this.logger.error(`${baseUrl}${path} unreachable`, String(error));
      throw new BadGatewayException('Upstream service unavailable');
    }
  }

  /** Returns undefined for an empty body (e.g. 204). */
  private async parseJsonBody(response: Response, baseUrl: string, path: string): Promise<unknown> {
    const bodyText = await response.text();
    if (bodyText === '') {
      return undefined;
    }

    try {
      return JSON.parse(bodyText);
    } catch {
      // Not from the service itself, e.g. an HTML error page from a proxy in between.
      this.logger.error(`${baseUrl}${path} answered ${response.status} with a non-JSON body`);
      throw new BadGatewayException('Upstream service sent an invalid response');
    }
  }
}

/** Rebuilds a query string from parsed query parameters. */
export function withQuery(path: string, query: Record<string, string | string[]>): string {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(query)) {
    if (Array.isArray(value)) {
      for (const repeatedValue of value) {
        params.append(name, repeatedValue);
      }
    } else {
      params.append(name, value);
    }
  }

  const queryString = params.toString();
  if (queryString === '') {
    return path;
  }
  return `${path}?${queryString}`;
}
