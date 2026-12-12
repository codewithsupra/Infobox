import type { ProviderConfig } from './types/provider';

export interface AppConfig {
  jwtSecret: string;
  frontendUrl: string;
  pubsubVerificationToken: string;
  pubsubTopic: string;
  /** CRON_SECRET; unset means the cron route rejects every call. */
  cronSecret: string | undefined;
  google: ProviderConfig;
}

const REQUIRED = [
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
  'GOOGLE_REDIRECT_URI',
  'GOOGLE_PUBSUB_TOPIC',
  'GOOGLE_PUBSUB_VERIFICATION_TOKEN',
  'JWT_SECRET',
  'FRONTEND_URL',
] as const;

/** The server is missing or has invalid configuration. The API reports it as CONFIG_ERROR without naming the setting. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

/** Reads the settings from the environment (CONTRACT.md §7); names every missing variable, never prints values. */
export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const missing = REQUIRED.filter((name) => !env[name]);
  if (missing.length > 0) {
    throw new ConfigError(`missing environment variables: ${missing.join(', ')}`);
  }
  return {
    jwtSecret: env.JWT_SECRET as string,
    frontendUrl: (env.FRONTEND_URL as string).replace(/\/+$/, ''),
    pubsubVerificationToken: env.GOOGLE_PUBSUB_VERIFICATION_TOKEN as string,
    pubsubTopic: env.GOOGLE_PUBSUB_TOPIC as string,
    cronSecret: env.CRON_SECRET || undefined,
    google: {
      clientId: env.GOOGLE_CLIENT_ID as string,
      clientSecret: env.GOOGLE_CLIENT_SECRET as string,
      redirectUri: env.GOOGLE_REDIRECT_URI as string,
    },
  };
}
