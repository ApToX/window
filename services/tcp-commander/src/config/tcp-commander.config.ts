import { type ConfigType, registerAs } from '@nestjs/config';

/** Runtime settings, read once from the environment. */
export const tcpCommanderConfig = registerAs('tcpCommander', () => ({
  /** HTTP port: health checks and scan requests. */
  port: Number(process.env.PORT ?? 3003),
  /** Port endpoint devices connect to. */
  tcpPort: Number(process.env.TCP_PORT ?? 4000),
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://window:window@localhost:5432/window',
  rabbitmqUrl: process.env.RABBITMQ_URL ?? 'amqp://localhost:5672',
  /** How often open commands are re-checked for connected endpoints. */
  sweepIntervalMs: Number(process.env.COMMAND_SWEEP_INTERVAL_MS ?? 5_000),
  /** A command sent but not answered within this time is sent again. */
  resendAfterMs: Number(process.env.COMMAND_RESEND_AFTER_MS ?? 60_000),
  /** How often the open connections are announced, keeping them marked as connected. */
  presenceIntervalMs: Number(process.env.PRESENCE_INTERVAL_MS ?? 30_000),
  /**
   * How long a connection counts as open after an announcement. Longer than the interval, so one
   * lost announcement changes nothing; a crashed instance's connections expire after it.
   */
  presenceLeaseMs: Number(process.env.PRESENCE_LEASE_MS ?? 90_000),
  /** Longest accepted frame; a longer line closes the connection. */
  maxFrameBytes: Number(process.env.MAX_FRAME_BYTES ?? 1024 * 1024),
}));

export type TcpCommanderConfig = ConfigType<typeof tcpCommanderConfig>;
