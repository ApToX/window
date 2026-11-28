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

/**
 * The JSON text of a `T` from the upstream service, which Nest sends to the client as it came;
 * undefined for an empty body (e.g. 204).
 */
export type UpstreamJson<T> = (string & { readonly json?: T }) | undefined;

/** Forwards UI requests to the internal API of the service that owns the data. */
@Injectable()
export class UpstreamClient {
  private readonly logger = new Logger(UpstreamClient.name);

  constructor(@Inject(gatewayConfig.KEY) private readonly config: GatewayConfig) {}

  async request<T>(
    baseUrl: string,
    path: string,
    options: RequestInit,
    client: ClientResponse,
  ): Promise<UpstreamJson<T>> {
    const { response, bodyText } = await this.send(baseUrl, path, options, client);
    // The only upstream header worth passing on.
    const retryAfter = response.headers.get('retry-after');
    if (retryAfter !== null) {
      client.setHeader('retry-after', retryAfter);
    }

    if (!response.ok) {
      const body = this.parseJsonBody(bodyText, response.status, baseUrl, path);
      throw new HttpException(body ?? response.statusText, response.status);
    }
    if (bodyText === '') {
      return undefined;
    }
    // Passed on unparsed: the services answer with JSON.stringify output, which a parse and
    // re-stringify would reproduce byte for byte. A body not labelled JSON, e.g. a page from a
    // proxy in between, is still checked.
    if (!response.headers.get('content-type')?.startsWith('application/json')) {
      this.parseJsonBody(bodyText, response.status, baseUrl, path);
    }
    // Express adds the charset and the ETag as res.json does.
    client.setHeader('content-type', 'application/json');
    return bodyText;
  }

  private async send(
    baseUrl: string,
    path: string,
    options: RequestInit,
    client: ClientResponse,
  ): Promise<{ response: Response; bodyText: string }> {
    const timeout = AbortSignal.timeout(this.config.upstreamTimeoutMs);
    const clientGone = abortedWhenGone(client);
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
        signal: AbortSignal.any([timeout, clientGone]),
      });
      writeAnswered = isWrite;
      // Read here: the timeout and client abort also cover a body that stops arriving.
      return { response, bodyText: await response.text() };
    } catch (error) {
      const stack = error instanceof Error ? error.stack : String(error);
      if (clientGone.aborted) {
        this.logger.warn(`${baseUrl}${path} aborted: the client went away`);
        throw new BadGatewayException('Client closed the request');
      }
      // No answer in time, or a write's answer broke off after its status: a write may have
      // committed upstream, so the outcome is unknown.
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
