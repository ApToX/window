import type { z } from 'zod';
import { EVENT_SCHEMAS } from './events.js';
import type { EventMap } from './messaging.js';
import type { ScanResult } from './scan.js';
import type { scanResultSchema } from './validation.js';

// Checked by tsc (npm run typecheck): a payload type and its schema must not drift in either
// direction, or z.object strips (z.strictObject rejects) a field the type declares.
describe('payload types', () => {
  it('every EventMap payload is exactly its schema output', () => {
    expectTypeOf<EventMap>().toEqualTypeOf<{
      [K in keyof typeof EVENT_SCHEMAS]: z.output<(typeof EVENT_SCHEMAS)[K]>;
    }>();
  });

  it('ScanResult is exactly the scanResultSchema output', () => {
    expectTypeOf<ScanResult>().toEqualTypeOf<z.output<typeof scanResultSchema>>();
  });
});
