const BASE_URL = '/api';
export const REQUEST_TIMEOUT_MS = 15_000;

/** A non-2xx API response, carrying the server's validation or error message. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export class RequestTimeoutError extends Error {
  constructor() {
    super('the server did not answer in time');
    this.name = 'RequestTimeoutError';
  }
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'DELETE';
  params?: Record<string, string | number>;
  body?: unknown;
  signal?: AbortSignal;
}

/** Calls the API gateway and returns the parsed JSON body (undefined for 204). */
export async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { method = 'GET', params, body, signal } = options;
  const search = params
    ? `?${new URLSearchParams(Object.entries(params).map(([key, value]) => [key, String(value)]))}`
    : '';

  let response: Response;
  let data: unknown;
  try {
    response = await fetch(`${BASE_URL}${path}${search}`, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
        : AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    data = await readJson(response);
  } catch (error) {
    // Only the timeout is mapped; any other error is rethrown as is.
    throw error instanceof DOMException && error.name === 'TimeoutError'
      ? new RequestTimeoutError()
      : error;
  }
  if (response.status === 429) {
    const seconds = response.headers.get('retry-after') ?? '';
    const when = /^\d+$/.test(seconds) ? `in ${seconds} s` : 'shortly';
    throw new ApiError(429, `too many requests right now, try again ${when}`);
  }
  if (!response.ok) {
    throw new ApiError(
      response.status,
      errorMessage(data) ?? `${response.status} ${response.statusText}`,
    );
  }
  return data as T;
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) {
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Nest error bodies carry `message` as a string or a list of validation messages. */
function errorMessage(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null || !('message' in body)) {
    return undefined;
  }
  const { message } = body;
  if (Array.isArray(message)) {
    return message.join('; ');
  }
  return typeof message === 'string' ? message : undefined;
}
