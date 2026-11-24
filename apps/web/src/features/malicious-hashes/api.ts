import type { MaliciousHash, Page, PageQuery } from '@window/contracts';
import { request } from '../../shared/api/http';

export interface NewMaliciousHash {
  hash: string;
  description?: string;
}

export function fetchMaliciousHashes(query: PageQuery): Promise<Page<MaliciousHash>> {
  return request('/malicious-hashes', { params: { ...query } });
}

/** Adds a hash, or updates its description when it is already listed; a blank one keeps the stored one. */
export function addMaliciousHash(entry: NewMaliciousHash): Promise<MaliciousHash> {
  return request('/malicious-hashes', { method: 'POST', body: entry });
}

export function removeMaliciousHash(hash: string): Promise<void> {
  return request(`/malicious-hashes/${encodeURIComponent(hash)}`, { method: 'DELETE' });
}
