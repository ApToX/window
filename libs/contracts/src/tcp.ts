import type { EliminationResult } from './scan.js';

/**
 * TCP protocol between tcp-commander and endpoint devices.
 *
 * The endpoint opens one long-lived connection and sends `hello` first. Each frame is a single
 * JSON object terminated by `\n` (newline-delimited JSON).
 */

/** Frames sent by an endpoint device. */
export type EndpointFrame =
  | { type: 'hello'; endpointUuid: string; nextExpectedAt?: string }
  | {
      type: 'scan_result';
      /** Set when answering a `scan` command; absent for a report the endpoint sends on its own. */
      commandId?: string;
      scanId: string;
      hashes: string[];
      nextExpectedAt: string;
    }
  | {
      type: 'terminate_result';
      commandId: string;
      scanId: string;
      results: EliminationResult[];
      nextExpectedAt?: string;
    };

/** Frames sent by Window. */
export type WindowFrame =
  | { type: 'welcome' }
  | { type: 'scan'; commandId: string }
  | { type: 'terminate'; commandId: string; scanId: string; hashes: string[] }
  /** The referenced report is durably queued; the endpoint may forget it. */
  | { type: 'ack'; ref: string }
  /** The referenced report was not accepted; the endpoint should send it again later. */
  | { type: 'error'; ref?: string; message: string };
