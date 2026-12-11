import { createClient } from '@supabase/supabase-js';
import { loadSupabaseEnv } from './env';

// Every column the engine reads or writes, per CONTRACT.md §5.
const REQUIRED: Record<string, string> = {
  users:
    'id, google_id, email, access_token_encrypted, refresh_token_encrypted, token_expiry, history_id, watch_expiry, reauth_required, last_synced_at',
  messages:
    'user_id, gmail_id, thread_id, history_id, from_name, from_address, to_address, cc, bcc, subject, date_header, message_id_header, in_reply_to, body_plain, body_html, snippet, label_ids, is_read, is_starred, internal_date, size_estimate, synced_at',
};

/** Fails the whole integration run, loudly, when the database is unreachable or the schema is not the contract's. */
export default async function globalSetup(): Promise<void> {
  const { url, serviceKey } = loadSupabaseEnv();
  if (!url || !serviceKey) {
    throw new Error('Integration tests need SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (in .env or the environment).');
  }
  const client = createClient(url, serviceKey, { auth: { persistSession: false } });
  const problems: string[] = [];
  for (const [table, columns] of Object.entries(REQUIRED)) {
    const { error } = await client.from(table).select(columns).limit(1);
    if (error) problems.push(`${table}: ${error.message}`);
  }
  if (problems.length > 0) {
    throw new Error(
      `The database at ${new URL(url).host} does not match CONTRACT.md §5; apply the schema session's migrations first (or use tests/integration/local-stack/up.sh).\n  ${problems.join('\n  ')}`,
    );
  }
}
