// The userId-keyed database layer (src/db/index.ts) against a live Supabase.
import { createDb } from '../../src/db';
import { decryptToken, encryptToken, tokenAad } from '../../src/providers/gmail/crypto';
import { providerMessage } from '../helpers/fakes';
import { cleanupTestData, insertUser, supabase } from './helpers/live';

afterAll(cleanupTestData);
const db = () => createDb(supabase());

describe('database layer (live)', () => {
  it('upsertMessage maps from/to to from_address/to_address and upserts on (user_id, gmail_id)', async () => {
    const user = await insertUser();
    const first = await db().upsertMessage(user.id, providerMessage('m1', { subject: 'one' }));
    expect(first).toMatchObject({ gmail_id: 'm1', from_address: 'ada@example.com', from_name: 'Ada', to_address: [{ name: null, email: 'me@example.com' }], subject: 'one' });
    const again = await db().upsertMessage(user.id, providerMessage('m1', { subject: 'two' }));
    expect(again.subject).toBe('two');
    expect(again.id).toBe(first.id); // same row updated, not duplicated
    const { data } = await supabase().from('messages').select('id').eq('user_id', user.id);
    expect(data).toHaveLength(1);
  });

  it('upsertMessage keeps two users holding the same gmail_id apart', async () => {
    const a = await insertUser();
    const b = await insertUser();
    await db().upsertMessage(a.id, providerMessage('shared', { subject: 'A' }));
    await db().upsertMessage(b.id, providerMessage('shared', { subject: 'B' }));
    const { data } = await supabase().from('messages').select('user_id, subject').in('user_id', [a.id, b.id]);
    expect(data).toHaveLength(2);
  });

  it('getUser returns the row by users.id, or null', async () => {
    const user = await insertUser();
    expect(await db().getUser(user.id)).toMatchObject({ id: user.id, google_id: user.googleId, email: user.email });
    expect(await db().getUser('00000000-0000-0000-0000-000000000000')).toBeNull();
  });

  it('updateUserTokens writes encrypted values and only the fields given', async () => {
    const user = await insertUser({ refreshToken: 'keep-me' });
    const access = encryptToken('new-access', tokenAad(user.googleId, 'access'));
    await db().updateUserTokens(user.id, { accessTokenEncrypted: access, tokenExpiry: '2031-01-01T00:00:00.000Z' });
    const row = await db().getUser(user.id);
    expect(row?.access_token_encrypted).toBe(access);
    expect(row?.access_token_encrypted).toMatch(/^v1:/);
    expect(decryptToken(row?.refresh_token_encrypted as string, tokenAad(user.googleId, 'refresh'))).toBe('keep-me');
    expect(Date.parse(row?.token_expiry as string)).toBe(Date.parse('2031-01-01T00:00:00.000Z'));
    await expect(db().updateUserTokens(user.id, {})).resolves.toBeUndefined();
  });

  it('updateHistoryId writes history_id (and last_synced_at when given)', async () => {
    const user = await insertUser({ historyId: '1', lastSyncedAt: null });
    await db().updateHistoryId(user.id, '555');
    expect(await db().getUser(user.id)).toMatchObject({ history_id: '555', last_synced_at: null });
    await db().updateHistoryId(user.id, '556', '2024-05-05T00:00:00.000Z');
    const row = await db().getUser(user.id);
    expect(row?.history_id).toBe('556');
    expect(Date.parse(row?.last_synced_at as string)).toBe(Date.parse('2024-05-05T00:00:00.000Z'));
  });

  it('updateWatchExpiry writes only watch_expiry', async () => {
    const user = await insertUser({ historyId: '42' });
    await db().updateWatchExpiry(user.id, '2030-06-01T00:00:00.000Z');
    const row = await db().getUser(user.id);
    expect(Date.parse(row?.watch_expiry as string)).toBe(Date.parse('2030-06-01T00:00:00.000Z'));
    expect(row?.history_id).toBe('42');
  });

  it('rejects writes that break the schema instead of swallowing them', async () => {
    const user = await insertUser();
    await expect(db().upsertMessage(user.id, providerMessage('bad', { labels: ['INBOX', 'UNREAD'], isRead: true }))).rejects.toThrow(/db\.upsertMessage failed/);
  });
});
