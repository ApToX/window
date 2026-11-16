/**
 * k6 provides Web Crypto's `crypto` as a global (checked on k6 2.4), but @types/k6 does not declare
 * it. Only what these tests use is declared.
 */
declare const crypto: { randomUUID(): string };
