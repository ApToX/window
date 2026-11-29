// Preloaded into the gateway by rate-limit-abuse.compose.yml. On SIGWINCH it writes the event-loop delay
// since the last signal (ms) to /tmp/event-loop-delay.json and starts over.
import { writeFileSync } from 'node:fs';
import { monitorEventLoopDelay } from 'node:perf_hooks';

const delay = monitorEventLoopDelay({ resolution: 10 });
delay.enable();

// SIGWINCH: Nest's shutdown hooks stop the app on SIGUSR2.
process.on('SIGWINCH', () => {
  const ms = (ns) => +(ns / 1e6).toFixed(2);
  writeFileSync(
    '/tmp/event-loop-delay.json',
    JSON.stringify({
      p50: ms(delay.percentile(50)),
      p99: ms(delay.percentile(99)),
      max: ms(delay.max),
    }),
  );
  delay.reset();
});
