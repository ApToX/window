import type { MaliciousHash, Page } from '@window/contracts';
import { request } from '../../shared/api/http';

export interface HashListQuery {
  /** 1-based, as the API expects. */
  page: number;
  pageSize: number;
}

export interface NewMaliciousHash {
  hash: string;
  description?: string;
}

/** Same rule as hash-analyzer: hex, MD5 (32) to SHA-512 (128) characters. */
export const HASH_PATTERN = /^[0-9a-f]{32,128}$/i;

export function fetchMaliciousHashes(query: HashListQuery): Promise<Page<MaliciousHash>> {
  return request('/malicious-hashes', { params: { ...query } });
}

/** Adds a hash, or updates its description when it is already listed. */
export function addMaliciousHash(entry: NewMaliciousHash): Promise<MaliciousHash> {
  return request('/malicious-hashes', { method: 'POST', body: entry });
}

export function removeMaliciousHash(hash: string): Promise<void> {
  return request(`/malicious-hashes/${encodeURIComponent(hash)}`, { method: 'DELETE' });
}
