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

interface Sent {
  response: Response;
  bodyText: string;
}

interface Call {
  result: Promise<Sent>;
  waiting: number;
  clientsGone: AbortController;
}

/** Forwards UI requests to the internal API of the service that owns the data. */
@Injectable()
export class UpstreamClient {
  private readonly logger = new Logger(UpstreamClient.name);
  private readonly readsInFlight = new Map<string, Call>();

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

  private send(
    baseUrl: string,
    path: string,
    options: RequestInit,
    client: ClientResponse,
  ): Promise<Sent> {
    const url = new URL(path, baseUrl);
    // Reads carry no body or per-client headers, so the URL is the whole key: identical reads in
    // flight together share one upstream request. Nothing is kept once it settles.
    const key = (options.method ?? 'GET') === 'GET' ? url.href : undefined;
    let call = key === undefined ? undefined : this.readsInFlight.get(key);
    if (call === undefined) {
      const clientsGone = new AbortController();
      const started: Call = {
        clientsGone,
        waiting: 0,
        result: this.fetchOnce(url, options, clientsGone.signal).finally(() =>
          this.forget(key, started),
        ),
      };
      if (key !== undefined) {
        this.readsInFlight.set(key, started);
      }
      call = started;
    }

    const joined = call;
    joined.waiting += 1;
    // Aborted only once every client sharing it has gone; a later identical read starts afresh.
    client.once('close', () => {
      if (!client.writableFinished && --joined.waiting === 0) {
        this.forget(key, joined);
        joined.clientsGone.abort();
      }
    });
    return joined.result;
  }

  private forget(key: string | undefined, call: Call): void {
    if (key !== undefined && this.readsInFlight.get(key) === call) {
      this.readsInFlight.delete(key);
    }
  }

  private async fetchOnce(url: URL, options: RequestInit, clientsGone: AbortSignal): Promise<Sent> {
    const timeout = AbortSignal.timeout(this.config.upstreamTimeoutMs);
    // A write whose status arrived ran upstream, even if its body then breaks off.
    const isWrite = (options.method ?? 'GET') !== 'GET';
    let writeAnswered = false;

    try {
      const response = await fetch(url, {
        ...options,
        headers:
          options.body === undefined
            ? options.headers
            : // Callers pass headers as a plain object; a Headers instance would not spread.
              { 'content-type': 'application/json', ...options.headers },
        signal: AbortSignal.any([timeout, clientsGone]),
      });
      writeAnswered = isWrite;
      // Read here: the timeout and client abort also cover a body that stops arriving.
      return { response, bodyText: await response.text() };
    } catch (error) {
      const stack = error instanceof Error ? error.stack : String(error);
      if (clientsGone.aborted) {
        this.logger.warn(`${url.href} aborted: the client went away`);
        throw new BadGatewayException('Client closed the request');
      }
      // No answer in time, or a write's answer broke off after its status: a write may have
      // committed upstream, so the outcome is unknown.
      if (writeAnswered || (error instanceof Error && error.name === 'TimeoutError')) {
        this.logger.error(`${url.href} did not answer in full`, stack);
        throw new GatewayTimeoutException(
          'Upstream service did not answer in full; the outcome is unknown, refresh to check',
        );
      }
      this.logger.error(`${url.href} unreachable`, stack);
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
