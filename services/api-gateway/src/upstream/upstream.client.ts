import {
  BadGatewayException,
  GatewayTimeoutException,
  HttpException,
  Inject,
  Injectable,
  Logger,
} from '@nestjs/common';
import type { Response as ClientResponse } from 'express';
import { gatewayConfig, type GatewayConfig } from '../config/gateway.config.js';

/** Forwards UI requests to the internal API of the service that owns the data. */
@Injectable()
export class UpstreamClient {
  private readonly logger = new Logger(UpstreamClient.name);

  constructor(@Inject(gatewayConfig.KEY) private readonly config: GatewayConfig) {}

  /**
   * Returns the upstream JSON body. An upstream error is relayed with its own status and body;
   * an unreachable service or a non-JSON answer becomes 502, no full answer in time 504. With the
   * client's response, the upstream request is aborted when the client goes away, and
   * Retry-After is copied onto it.
   */
  async request<T>(
    baseUrl: string,
    path: string,
    options: RequestInit = {},
    client?: ClientResponse,
  ): Promise<T> {
    const { response, bodyText } = await this.send(baseUrl, path, options, client);
    // The only upstream header worth passing on.
    const retryAfter = response.headers.get('retry-after');
    if (retryAfter !== null) {
      client?.setHeader('retry-after', retryAfter);
    }
    const body = this.parseJsonBody(bodyText, response.status, baseUrl, path);

    if (!response.ok) {
      throw new HttpException(body ?? response.statusText, response.status);
    }
    return body as T;
  }

  private async send(
    baseUrl: string,
    path: string,
    options: RequestInit,
    client: ClientResponse | undefined,
  ): Promise<{ response: Response; bodyText: string }> {
    const timeout = AbortSignal.timeout(this.config.upstreamTimeoutMs);
    const clientGone = client ? abortedWhenGone(client) : undefined;
    // A write whose status arrived ran upstream, even if its body then breaks off.
    const isWrite = (options.method ?? 'GET') !== 'GET';
    let writeAnswered = false;

    try {
      const response = await fetch(new URL(path, baseUrl), {
        ...options,
        headers:
          options.body === undefined
            ? options.headers
            : // Callers pass headers as a plain object; a Headers instance would not spread.
              { 'content-type': 'application/json', ...options.headers },
        signal: clientGone ? AbortSignal.any([timeout, clientGone]) : timeout,
      });
      writeAnswered = isWrite;
      // Read here: the timeout and client abort also cover a body that stops arriving.
      return { response, bodyText: await response.text() };
    } catch (error) {
      const stack = error instanceof Error ? error.stack : String(error);
      if (clientGone?.aborted) {
        this.logger.warn(`${baseUrl}${path} aborted: the client went away`);
        throw new BadGatewayException('Client closed the request');
      }
      // No answer in time, or a write's answer broke off after its status: a write may have
      // committed upstream, so this is not "unavailable".
      if (writeAnswered || (error instanceof Error && error.name === 'TimeoutError')) {
        this.logger.error(`${baseUrl}${path} did not answer in full`, stack);
        throw new GatewayTimeoutException(
          'Upstream service did not answer in full; the outcome is unknown, refresh to check',
        );
      }
      this.logger.error(`${baseUrl}${path} unreachable`, stack);
      throw new BadGatewayException('Upstream service unavailable');
    }
  }

  /** Returns undefined for an empty body (e.g. 204). */
  private parseJsonBody(bodyText: string, status: number, baseUrl: string, path: string): unknown {
    if (bodyText === '') {
      return undefined;
    }

    try {
      return JSON.parse(bodyText);
    } catch {
      // Not from the service itself, e.g. an HTML error page from a proxy in between.
      this.logger.error(`${baseUrl}${path} answered ${status} with a non-JSON body`);
      throw new BadGatewayException('Upstream service sent an invalid response');
    }
  }
}

/** Aborts once the client closed the connection before its response was sent. */
function abortedWhenGone(client: ClientResponse): AbortSignal {
  const controller = new AbortController();
  client.once('close', () => {
    if (!client.writableFinished) {
      controller.abort();
    }
  });
  return controller.signal;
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
