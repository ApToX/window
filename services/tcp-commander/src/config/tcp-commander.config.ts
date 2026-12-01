import { type ConfigType, registerAs } from '@nestjs/config';
import { z } from 'zod';

const port = z.coerce.number().int().min(1).max(65_535);
const positiveInt = z.coerce.number().int().positive();
const text = z.string().min(1);

const envSchema = z.object({
  PORT: port.default(3003),
  TCP_PORT: port.default(4000),
  DATABASE_URL: text.default('postgres://window:window@localhost:5432/window'),
  RABBITMQ_URL: text.default('amqp://localhost:5672'),
  COMMAND_SWEEP_INTERVAL_MS: positiveInt.default(5_000),
  COMMAND_RESEND_AFTER_MS: positiveInt.default(60_000),
  PRESENCE_INTERVAL_MS: positiveInt.default(30_000),
  PRESENCE_LEASE_MS: positiveInt.default(90_000),
  // Above the largest valid scan_result (10,000 128-char hashes, about 1.3 MB), like REST's 2mb.
  MAX_FRAME_BYTES: positiveInt.default(2 * 1024 * 1024),
});

/** Runtime settings, read once from the environment; an invalid value stops the service at boot. */
export const tcpCommanderConfig = registerAs('tcpCommander', () => {
  const env = envSchema.parse(process.env);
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
  };
});

export type TcpCommanderConfig = ConfigType<typeof tcpCommanderConfig>;
