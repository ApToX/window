import { type ConfigType, registerAs } from '@nestjs/config';
import { z } from 'zod';

const port = z.coerce.number().int().min(1).max(65_535);
const positiveInt = z.coerce.number().int().positive();
// Node fires a longer timer after 1 ms instead.
const timerMs = z.coerce.number().int().max(2_147_483_647);
const text = z.string().min(1);

const envSchema = z.object({
  PORT: port.default(3003),
  TCP_PORT: port.default(4000),
  DATABASE_URL: text.default('postgres://window:window@localhost:5432/window'),
  RABBITMQ_URL: text.default('amqp://localhost:5672'),
  TCP_HELLO_TIMEOUT_MS: timerMs.positive().default(10_000),
  // 0 turns it off: the protocol has no heartbeat, so a healthy endpoint may be silent for hours.
  TCP_IDLE_TIMEOUT_MS: timerMs.min(0).default(0),
  TCP_MAX_CONNECTIONS: positiveInt.default(10_000),
  TCP_STALL_TIMEOUT_MS: timerMs.positive().default(30_000),
  COMMAND_SWEEP_INTERVAL_MS: timerMs.positive().default(5_000),
  COMMAND_RESEND_AFTER_MS: positiveInt.default(60_000),
  PRESENCE_INTERVAL_MS: timerMs.positive().default(30_000),
  PRESENCE_LEASE_MS: positiveInt.default(90_000),
  MAX_FRAME_BYTES: positiveInt.default(1024 * 1024),
});

/** Runtime settings, read once from the environment; an invalid value stops the service at boot. */
export const tcpCommanderConfig = registerAs('tcpCommander', () => {
  const env = envSchema
    .refine((env) => env.PRESENCE_LEASE_MS > env.PRESENCE_INTERVAL_MS, {
      error: 'PRESENCE_LEASE_MS must be longer than PRESENCE_INTERVAL_MS',
      path: ['PRESENCE_LEASE_MS'],
    })
    .parse(process.env);
  return {
    /** HTTP port: health checks and scan requests. */
    port: env.PORT,
    /** Port endpoint devices connect to. */
    tcpPort: env.TCP_PORT,
    databaseUrl: env.DATABASE_URL,
    rabbitmqUrl: env.RABBITMQ_URL,
    /** How often open commands are re-checked for connected endpoints. */
    sweepIntervalMs: env.COMMAND_SWEEP_INTERVAL_MS,
    /** A command sent but not answered within this time is sent again. */
    resendAfterMs: env.COMMAND_RESEND_AFTER_MS,
    /** How often the open connections are announced, keeping them marked as connected. */
    presenceIntervalMs: env.PRESENCE_INTERVAL_MS,
    /**
     * How long a connection counts as open after an announcement. Longer than the interval, so one
     * lost announcement changes nothing; a crashed instance's connections expire after it.
     */
    presenceLeaseMs: env.PRESENCE_LEASE_MS,
    /** Longest accepted frame; a longer line closes the connection. */
    maxFrameBytes: env.MAX_FRAME_BYTES,
    /** A connection that has not said `hello` within this time is closed. */
    helloTimeoutMs: env.TCP_HELLO_TIMEOUT_MS,
    /** A connection that sends nothing for this long is closed; 0 (the default) never closes it. */
    idleTimeoutMs: env.TCP_IDLE_TIMEOUT_MS,
    /** Open TCP connections, with or without `hello`, above which new ones are refused. */
    maxConnections: env.TCP_MAX_CONNECTIONS,
    /** A connection whose write the device does not take within this time is closed. */
    stallTimeoutMs: env.TCP_STALL_TIMEOUT_MS,
  };
});

export type TcpCommanderConfig = ConfigType<typeof tcpCommanderConfig>;
