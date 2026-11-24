import type { CommunicationType, FinalEliminationStatus } from './endpoint.js';
import type { EliminationReportedEvent, ScanReceivedEvent } from './events.js';
import type { ScanResult } from './scan.js';

// Checked by tsc (npm run typecheck): pins the public shape of ScanReceivedEvent,
// EliminationReportedEvent and ScanResult; a schema change that adds, drops or retypes one of their
// fields fails here.
describe('payload types', () => {
  it('ScanReceivedEvent', () => {
    expectTypeOf<ScanReceivedEvent>().toEqualTypeOf<{
      scanId: string;
      commandId?: string;
      endpointUuid: string;
      hashes: string[];
      nextExpectedAt: string;
      // Spelled as its members: expect-type brands the bare enum name as a different type.
      communicationType: CommunicationType.Rest | CommunicationType.Tcp;
      receivedAt: string;
    }>();
  });

  it('EliminationReportedEvent', () => {
    expectTypeOf<EliminationReportedEvent>().toEqualTypeOf<{
      commandId: string;
      scanId: string;
      endpointUuid: string;
      results: { hash: string; status: FinalEliminationStatus }[];
      receivedAt: string;
      nextExpectedAt?: string;
    }>();
  });

  it('ScanResult', () => {
    expectTypeOf<ScanResult>().toEqualTypeOf<{
      scanId: string;
      commandId?: string;
      endpointUuid: string;
      hashes: string[];
      nextExpectedAt: string;
    }>();
  });
});
