const BASE_URL = '/api';
/** A request still unanswered after this fails instead of hanging. */
const TIMEOUT_MS = 15_000;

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

/** The request got no answer within the time limit; the server may still have acted on it. */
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
  /** Aborts the request, e.g. TanStack Query's signal when a query is cancelled. */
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
        ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)])
        : AbortSignal.timeout(TIMEOUT_MS),
    });
    data = await readJson(response);
  } catch (error) {
    // The caller's own abort (a cancelled query) stays an AbortError.
    throw error instanceof DOMException && error.name === 'TimeoutError'
      ? new RequestTimeoutError()
      : error;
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
