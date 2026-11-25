const BASE_URL = '/api';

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

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'DELETE';
  params?: Record<string, string | number>;
  body?: unknown;
}

/** Calls the API gateway and returns the parsed JSON body (undefined for 204). */
export async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { method = 'GET', params, body } = options;
  const search = params
    ? `?${new URLSearchParams(Object.entries(params).map(([key, value]) => [key, String(value)]))}`
    : '';

  const response = await fetch(`${BASE_URL}${path}${search}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const data = await readJson(response);
  if (response.status === 429) {
    // The gateway's per-address write limit; Retry-After says when the window ends.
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
