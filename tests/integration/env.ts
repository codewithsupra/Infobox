import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Reads SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY: the process environment wins, then the git-ignored .env. */
export function loadSupabaseEnv(): { url: string; serviceKey: string } {
  let fromFile: Record<string, string> = {};
  try {
    fromFile = Object.fromEntries(
      readFileSync(join(__dirname, '../../.env'), 'utf8')
        .split('\n')
        .map((line) => /^([A-Z_]+)=(.*)$/.exec(line))
        .filter((m): m is RegExpExecArray => m !== null)
        .map((m) => [m[1], m[2].replace(/^"|"$/g, '')]),
    );
  } catch {
    // no .env: rely on the process environment
  }
  const url = process.env.SUPABASE_URL || fromFile.SUPABASE_URL || '';
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || fromFile.SUPABASE_SERVICE_ROLE_KEY || '';
  return { url, serviceKey };
}
