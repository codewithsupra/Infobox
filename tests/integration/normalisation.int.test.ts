// Message normalisation against the live database: Gmail resources -> normalizeGmailMessage -> the messages
// table (read back raw and through GET /api/v1/messages). Google is not involved; the database is real.
import request from 'supertest';
import { setAppForTests } from '../../src/app';
import type { UserRecord } from '../../src/db/users';
import { normalizeGmailMessage, type GmailMessage, type GmailPart } from '../../src/providers/gmail/messages';
import type { ProviderMessage } from '../../src/types/provider';
import { createTestServer } from '../helpers/server';
import { bearerFor, cleanupTestData, insertUser, makeLiveApp, supabase } from './helpers/live';

afterAll(async () => {
  setAppForTests(undefined);
  await cleanupTestData();
});

const server = createTestServer();
const b64u = (text: string): string => Buffer.from(text, 'utf8').toString('base64url');
const INTERNAL_DATE_MS = '1704067200000'; // 2024-01-01T00:00:00.000Z

function gmailMessage(id: string, payload: GmailPart, overrides: Partial<GmailMessage> = {}): GmailMessage {
  return {
    id,
    threadId: `thread-${id}`,
    historyId: '5000',
    labelIds: ['INBOX', 'UNREAD'],
    snippet: `snippet of ${id}`,
    internalDate: INTERNAL_DATE_MS,
    sizeEstimate: 4321,
    payload,
    ...overrides,
  };
}

/** Normalises a Gmail resource, stores it through the live messages store, and returns the stored user. */
async function roundTrip(message: GmailMessage, user: UserRecord): Promise<ProviderMessage> {
  const h = makeLiveApp();
  const normalized = normalizeGmailMessage(message);
  await h.app.messages.upsertMessages(user.id, [normalized]);
  return normalized;
}

async function rawRow(userId: string, gmailId: string): Promise<Record<string, unknown>> {
  const { data, error } = await supabase().from('messages').select('*').eq('user_id', userId).eq('gmail_id', gmailId).single();
  if (error) throw new Error(error.message);
  return data as Record<string, unknown>;
}

async function listedMessage(user: UserRecord, gmailId: string): Promise<Record<string, unknown>> {
  const res = await request(server).get('/api/v1/messages').set('Authorization', bearerFor(user.id));
  expect(res.status).toBe(200);
  const found = (res.body as { messages: Array<Record<string, unknown>> }).messages.find((m) => m.id === gmailId);
  if (!found) throw new Error(`message ${gmailId} not in the list response`);
  return found;
}

describe('base64url body decoding', () => {
  it('decodes url-safe characters (- and _), no padding, unicode and emoji', async () => {
    const user = await insertUser();
    const text = 'Grüße 👋 日本語 >>>???';
    const data = b64u(text);
    expect(data).toMatch(/[-_]/); // the url-safe alphabet is really exercised
    expect(data).not.toMatch(/[+/=]/); // no standard-alphabet characters and no padding
    const id = 'dec-url-safe';
    await roundTrip(gmailMessage(id, { mimeType: 'text/plain', headers: [], body: { data, size: 40 } }), user);
    expect((await rawRow(user.id, id)).body_plain).toBe(text);
    expect((await listedMessage(user, id)).text).toBe(text);
  });

  it('decodes an odd-length payload whose base64url form has no padding', async () => {
    const user = await insertUser();
    await roundTrip(gmailMessage('dec-odd', { mimeType: 'text/plain', body: { data: b64u('hi') } }), user);
    expect((await rawRow(user.id, 'dec-odd')).body_plain).toBe('hi');
  });

  it('takes text/plain and text/html from a multipart/alternative and stores both raw', async () => {
    const user = await insertUser();
    const id = 'alt-1';
    await roundTrip(
      gmailMessage(id, {
        mimeType: 'multipart/alternative',
        headers: [],
        parts: [
          { mimeType: 'text/plain', headers: [], body: { data: b64u('plain side') } },
          { mimeType: 'text/html', headers: [], body: { data: b64u('<p>html <b>side</b></p>') } },
        ],
      }),
      user,
    );
    const row = await rawRow(user.id, id);
    expect(row.body_plain).toBe('plain side');
    expect(row.body_html).toBe('<p>html <b>side</b></p>');
  });

  it('finds the bodies in a nested multipart/mixed > multipart/alternative and skips attachments with a filename', async () => {
    const user = await insertUser();
    const id = 'mixed-1';
    await roundTrip(
      gmailMessage(id, {
        mimeType: 'multipart/mixed',
        headers: [],
        parts: [
          {
            mimeType: 'multipart/alternative',
            headers: [],
            parts: [
              { mimeType: 'text/plain', body: { data: b64u('nested plain') } },
              { mimeType: 'text/html', body: { data: b64u('<i>nested html</i>') } },
            ],
          },
          // Attachments come first and carry text/plain data: they must not be mistaken for the body.
          { mimeType: 'text/plain', filename: 'notes.txt', body: { data: b64u('ATTACHED TEXT'), size: 13 } },
          { mimeType: 'application/pdf', filename: 'report.pdf', body: { attachmentId: 'att-1', size: 900 } },
        ],
      }),
      user,
    );
    const row = await rawRow(user.id, id);
    expect(row.body_plain).toBe('nested plain');
    expect(row.body_html).toBe('<i>nested html</i>');
  });

  it('a single-part text/plain message with no parts takes payload.body.data', async () => {
    const user = await insertUser();
    await roundTrip(gmailMessage('single-plain', { mimeType: 'text/plain', headers: [], body: { data: b64u('only plain') } }), user);
    const row = await rawRow(user.id, 'single-plain');
    expect(row.body_plain).toBe('only plain');
    expect(row.body_html).toBeNull();
  });

  it('a single-part text/html message with no parts takes payload.body.data into body_html', async () => {
    const user = await insertUser();
    await roundTrip(gmailMessage('single-html', { mimeType: 'text/html', headers: [], body: { data: b64u('<h1>only html</h1>') } }), user);
    const row = await rawRow(user.id, 'single-html');
    expect(row.body_html).toBe('<h1>only html</h1>');
    expect(row.body_plain).toBeNull();
  });
});

describe('headers, addresses and subjects', () => {
  it('reads header names case-insensitively and maps Date, Message-ID and In-Reply-To into their columns', async () => {
    const user = await insertUser();
    const id = 'hdr-case';
    await roundTrip(
      gmailMessage(id, {
        mimeType: 'text/plain',
        headers: [
          { name: 'FROM', value: 'Ada <ada@example.com>' },
          { name: 'subject', value: 'lowercase subject' },
          { name: 'DATE', value: 'Mon, 01 Jan 2024 10:00:00 +0000' },
          { name: 'message-id', value: '<abc123@mail.example.com>' },
          { name: 'in-reply-to', value: '<parent456@mail.example.com>' },
          { name: 'cC', value: 'carol@example.com' },
          { name: 'bcc', value: 'dave@example.com' },
        ],
        body: { data: b64u('x') },
      }),
      user,
    );
    const row = await rawRow(user.id, id);
    expect(row.from_name).toBe('Ada');
    expect(row.from_address).toBe('ada@example.com');
    expect(row.subject).toBe('lowercase subject');
    expect(new Date(row.date_header as string).toISOString()).toBe('2024-01-01T10:00:00.000Z');
    expect(row.message_id_header).toBe('<abc123@mail.example.com>');
    expect(row.in_reply_to).toBe('<parent456@mail.example.com>');
    expect(row.cc).toEqual([{ name: null, email: 'carol@example.com' }]);
    expect(row.bcc).toEqual([{ name: null, email: 'dave@example.com' }]);
  });

  it('decodes an RFC 2047 base64 subject and a Q-encoded one', async () => {
    const user = await insertUser();
    const b = (s: string) => `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`;
    await roundTrip(
      gmailMessage('subj-b', { mimeType: 'text/plain', headers: [{ name: 'Subject', value: b('Café ☕ déjà vu') }], body: { data: b64u('x') } }),
      user,
    );
    await roundTrip(
      gmailMessage('subj-q', { mimeType: 'text/plain', headers: [{ name: 'Subject', value: '=?UTF-8?Q?Hello_W=C3=B6rld?=' }], body: { data: b64u('x') } }),
      user,
    );
    expect((await rawRow(user.id, 'subj-b')).subject).toBe('Café ☕ déjà vu');
    expect((await rawRow(user.id, 'subj-q')).subject).toBe('Hello Wörld');
  });

  it('decodes an RFC 2047 encoded display name', async () => {
    const user = await insertUser();
    const name = 'Ádá Lovelace';
    const encoded = `=?UTF-8?B?${Buffer.from(name, 'utf8').toString('base64')}?=`;
    await roundTrip(
      gmailMessage('from-encoded', { mimeType: 'text/plain', headers: [{ name: 'From', value: `${encoded} <ada@example.com>` }], body: { data: b64u('x') } }),
      user,
    );
    const row = await rawRow(user.id, 'from-encoded');
    expect(row.from_name).toBe(name);
    expect(row.from_address).toBe('ada@example.com');
  });

  it('keeps a quoted display name containing a comma as one recipient, and maps several recipients with names', async () => {
    const user = await insertUser();
    await roundTrip(
      gmailMessage('to-multi', {
        mimeType: 'text/plain',
        headers: [{ name: 'To', value: '"Doe, Jane" <jane@example.com>, Bob Smith <bob@example.com>, carol@example.com' }],
        body: { data: b64u('x') },
      }),
      user,
    );
    const row = await rawRow(user.id, 'to-multi');
    expect(row.to_address).toEqual([
      { name: 'Doe, Jane', email: 'jane@example.com' },
      { name: 'Bob Smith', email: 'bob@example.com' },
      { name: null, email: 'carol@example.com' },
    ]);
  });

  it('a message with no From, To or Subject stores null from fields and empty address arrays', async () => {
    const user = await insertUser();
    await roundTrip(gmailMessage('bare', { mimeType: 'text/plain', headers: [], body: { data: b64u('x') } }), user);
    const row = await rawRow(user.id, 'bare');
    expect(row.from_name).toBeNull();
    expect(row.from_address).toBeNull();
    expect(row.subject).toBeNull();
    expect(row.to_address).toEqual([]);
    expect(row.cc).toEqual([]);
    expect(row.bcc).toEqual([]);
  });
});

describe('column mapping and derived flags', () => {
  it('maps label_ids, snippet, thread, history, internal date and size into their columns', async () => {
    const user = await insertUser();
    await roundTrip(
      gmailMessage('cols', { mimeType: 'text/plain', headers: [{ name: 'To', value: 'me@example.com' }], body: { data: b64u('x') } }, { labelIds: ['INBOX', 'Work'] }),
      user,
    );
    const row = await rawRow(user.id, 'cols');
    expect(row.thread_id).toBe('thread-cols');
    expect(row.history_id).toBe('5000');
    expect(row.snippet).toBe('snippet of cols');
    expect(row.label_ids).toEqual(['INBOX', 'Work']);
    expect(new Date(row.internal_date as string).toISOString()).toBe('2024-01-01T00:00:00.000Z');
    expect(row.size_estimate).toBe(4321);
    expect(row.to_address).toEqual([{ name: null, email: 'me@example.com' }]);
  });

  it.each([
    ['INBOX'],
    ['INBOX', 'UNREAD'],
    ['STARRED'],
    ['UNREAD', 'STARRED'],
  ])('derives is_read and is_starred from labels %j', async (...labels) => {
    const user = await insertUser();
    const id = `flags-${labels.join('-')}`;
    await roundTrip(gmailMessage(id, { mimeType: 'text/plain', headers: [], body: { data: b64u('x') } }, { labelIds: labels }), user);
    const row = await rawRow(user.id, id);
    expect(row.is_read).toBe(!labels.includes('UNREAD'));
    expect(row.is_starred).toBe(labels.includes('STARRED'));
    const listed = await listedMessage(user, id);
    expect(listed.isRead).toBe(!labels.includes('UNREAD'));
  });

  it('the database itself rejects is_read disagreeing with label_ids', async () => {
    const user = await insertUser();
    const { error } = await supabase()
      .from('messages')
      .insert({
        user_id: user.id,
        gmail_id: 'db-bad-read',
        thread_id: 't',
        history_id: '1',
        is_read: true,
        label_ids: ['UNREAD'],
        internal_date: new Date().toISOString(),
        size_estimate: 1,
      });
    expect(error).not.toBeNull();
    expect(error?.message).toMatch(/is_read_matches_labels|check constraint/i);
  });

  it('the database itself rejects is_starred disagreeing with label_ids', async () => {
    const user = await insertUser();
    const { error } = await supabase()
      .from('messages')
      .insert({
        user_id: user.id,
        gmail_id: 'db-bad-star',
        thread_id: 't',
        history_id: '1',
        is_read: true,
        is_starred: true,
        label_ids: ['INBOX'],
        internal_date: new Date().toISOString(),
        size_estimate: 1,
      });
    expect(error).not.toBeNull();
    expect(error?.message).toMatch(/is_starred_matches_labels|check constraint/i);
  });
});

describe('upsert and deletion', () => {
  it('the same gmail_id written twice leaves one row and the second write wins', async () => {
    const user = await insertUser();
    const h = makeLiveApp();
    const first = normalizeGmailMessage(gmailMessage('twice', { mimeType: 'text/plain', headers: [{ name: 'Subject', value: 'first' }], body: { data: b64u('a') } }));
    const second = normalizeGmailMessage(
      gmailMessage('twice', { mimeType: 'text/plain', headers: [{ name: 'Subject', value: 'second' }], body: { data: b64u('b') } }, { labelIds: ['INBOX'] }),
    );
    await h.app.messages.upsertMessages(user.id, [first]);
    await h.app.messages.upsertMessages(user.id, [second]);
    const { data } = await supabase().from('messages').select('subject, is_read').eq('user_id', user.id).eq('gmail_id', 'twice');
    expect(data).toHaveLength(1);
    expect(data?.[0]).toMatchObject({ subject: 'second', is_read: true });
  });

  it('two different users may hold the same gmail_id, each with their own row', async () => {
    const alice = await insertUser();
    const bob = await insertUser();
    const h = makeLiveApp();
    const body = (subject: string) => normalizeGmailMessage(gmailMessage('shared-gmail-id', { mimeType: 'text/plain', headers: [{ name: 'Subject', value: subject }], body: { data: b64u('x') } }));
    await h.app.messages.upsertMessages(alice.id, [body('for alice')]);
    await h.app.messages.upsertMessages(bob.id, [body('for bob')]);
    const { data } = await supabase().from('messages').select('user_id, subject').eq('gmail_id', 'shared-gmail-id');
    const mine = (data ?? []).filter((r) => r.user_id === alice.id || r.user_id === bob.id);
    expect(mine).toHaveLength(2);
    expect(mine.find((r) => r.user_id === alice.id)?.subject).toBe('for alice');
    expect(mine.find((r) => r.user_id === bob.id)?.subject).toBe('for bob');
  });

  it('deleteMessages removes only the given user rows, even when the other user has the same gmail_id', async () => {
    const alice = await insertUser();
    const bob = await insertUser();
    const h = makeLiveApp();
    const item = normalizeGmailMessage(gmailMessage('del-shared', { mimeType: 'text/plain', headers: [], body: { data: b64u('x') } }));
    const keep = normalizeGmailMessage(gmailMessage('del-keep', { mimeType: 'text/plain', headers: [], body: { data: b64u('x') } }));
    await h.app.messages.upsertMessages(alice.id, [item, keep]);
    await h.app.messages.upsertMessages(bob.id, [item]);
    await h.app.messages.deleteMessages(alice.id, ['del-shared']);
    expect((await supabase().from('messages').select('id').eq('user_id', alice.id).eq('gmail_id', 'del-shared')).data).toHaveLength(0);
    expect((await supabase().from('messages').select('id').eq('user_id', alice.id).eq('gmail_id', 'del-keep')).data).toHaveLength(1);
    expect((await supabase().from('messages').select('id').eq('user_id', bob.id).eq('gmail_id', 'del-shared')).data).toHaveLength(1);
  });
});
