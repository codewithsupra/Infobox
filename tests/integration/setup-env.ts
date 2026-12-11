import { randomBytes } from 'node:crypto';
import { loadSupabaseEnv } from './env';

// Per-run secrets and dummy Google settings; the real Supabase target comes from .env or the environment.
const { url, serviceKey } = loadSupabaseEnv();
process.env.SUPABASE_URL = url;
process.env.SUPABASE_SERVICE_ROLE_KEY = serviceKey;
process.env.JWT_SECRET = 'integration-jwt-secret-'.padEnd(40, 'x');
process.env.ENCRYPTION_KEY = randomBytes(32).toString('base64');
process.env.CRON_SECRET = 'integration-cron-secret';
process.env.GOOGLE_CLIENT_ID = 'integration-client-id';
process.env.GOOGLE_CLIENT_SECRET = 'integration-client-secret';
process.env.GOOGLE_REDIRECT_URI = 'http://localhost:3000/api/v1/auth/google/callback';
process.env.GOOGLE_PUBSUB_TOPIC = 'projects/integration/topics/gmail';
process.env.GOOGLE_PUBSUB_VERIFICATION_TOKEN = 'integration-hook-token';
process.env.FRONTEND_URL = 'https://app.example.test';
