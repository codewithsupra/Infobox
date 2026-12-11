import { ProviderError } from '../../src/providers/errors';
import { GmailReader, type GmailMessagesApi } from '../../src/providers/gmail/reader';
import {
  decodeBase64Url,
  headerValue,
  normalizeGmailMessage,
  parseAddressList,
  type GmailMessage,
} from '../../src/providers/gmail/messages';
import { toMessageRow } from '../../src/db/messages';

const b64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64url');

function multipart(overrides: Partial<GmailMessage> = {}): GmailMessage {
  return {
    id: 'm1',
    threadId: 't1',
    historyId: '900',
    labelIds: ['INBOX', 'UNREAD', 'STARRED'],
    snippet: 'hi',
    internalDate: '1700000000000',
    sizeEstimate: 1234,
    payload: {
      mimeType: 'multipart/alternative',
      headers: [
        { name: 'FROM', value: '"Ada, Lovelace" <ada@example.com>' },
        { name: 'to', value: 'Bob <bob@example.com>, carol@example.com' },
        { name: 'SuBjEcT', value: '=?UTF-8?B?SMOpbGxv?=' },
        { name: 'Date', value: 'Tue, 14 Nov 2023 22:13:20 +0000' },
        { name: 'Message-ID', value: '<abc@mail>' },
      ],
      parts: [
        { mimeType: 'text/plain', body: { data: b64('plain ✓') } },
        {
          mimeType: 'multipart/related',
          parts: [{ mimeType: 'text/html', body: { data: b64('<p>html</p>') } }],
        },
        { mimeType: 'text/plain', filename: 'notes.txt', body: { data: b64('attachment') } },
      ],
    },
    ...overrides,
  };
}

describe('Gmail message normalisation (unit 3)', () => {
  it('reads headers case-insensitively and parses addresses', () => {
    const m = normalizeGmailMessage(multipart());
    expect(m.from).toEqual({ name: 'Ada, Lovelace', email: 'ada@example.com' });
    expect(m.to).toEqual([
      { name: 'Bob', email: 'bob@example.com' },
      { name: null, email: 'carol@example.com' },
    ]);
    expect(m.subject).toBe('Héllo');
    expect(m.date).toBe('2023-11-14T22:13:20.000Z');
    expect(m.messageIdHeader).toBe('<abc@mail>');
    expect(headerValue([{ name: 'X-Y', value: 'v' }], 'x-y')).toBe('v');
    expect(headerValue(undefined, 'x')).toBeNull();
  });

  it('decodes base64url bodies by mimeType, recursing into nested parts and skipping attachments', () => {
    const m = normalizeGmailMessage(multipart());
    expect(m.text).toBe('plain ✓');
    expect(m.html).toBe('<p>html</p>');
    expect(decodeBase64Url(b64('a?b>c~'))).toBe('a?b>c~');
  });

  it('falls back to payload.body.data for a single-part message', () => {
    const plain = normalizeGmailMessage(
      multipart({ payload: { mimeType: 'text/plain', headers: [], body: { data: b64('only text') } } }),
    );
    expect(plain.text).toBe('only text');
    expect(plain.html).toBeNull();
    const html = normalizeGmailMessage(
      multipart({ payload: { mimeType: 'text/html', headers: [], body: { data: b64('<b>x</b>') } } }),
    );
    expect(html.html).toBe('<b>x</b>');
    expect(html.text).toBeNull();
  });

  it('derives is_read and is_starred from labelIds', () => {
    const unreadStarred = normalizeGmailMessage(multipart());
    expect(unreadStarred.isRead).toBe(false);
    expect(unreadStarred.isStarred).toBe(true);
    const readPlain = normalizeGmailMessage(multipart({ labelIds: ['INBOX'] }));
    expect(readPlain.isRead).toBe(true);
    expect(readPlain.isStarred).toBe(false);
    expect(normalizeGmailMessage(multipart({ labelIds: null })).isRead).toBe(true);
  });

  it('maps ids, history, internal date and size; rejects incomplete resources', () => {
    const m = normalizeGmailMessage(multipart());
    expect(m).toMatchObject({ id: 'm1', threadId: 't1', syncCursor: '900', sizeBytes: 1234 });
    expect(m.receivedAt).toBe(new Date(1700000000000).toISOString());
    expect(() => normalizeGmailMessage(multipart({ historyId: null }))).toThrow(ProviderError);
  });

  it('tolerates missing headers and unparseable values', () => {
    const m = normalizeGmailMessage(multipart({ payload: { mimeType: 'text/plain', headers: [{ name: 'Date', value: 'nope' }] } }));
    expect(m.from).toBeNull();
    expect(m.to).toEqual([]);
    expect(m.subject).toBeNull();
    expect(m.date).toBeNull();
    expect(parseAddressList('undisclosed-recipients:;')).toEqual([]);
  });

  it('maps to the database row columns (from_address, to_address, body_plain)', () => {
    const row = toMessageRow('user-1', normalizeGmailMessage(multipart()), new Date('2024-01-01T00:00:00Z'));
    expect(row).toMatchObject({
      user_id: 'user-1',
      gmail_id: 'm1',
      from_address: 'ada@example.com',
      from_name: 'Ada, Lovelace',
      body_plain: 'plain ✓',
      body_html: '<p>html</p>',
      is_read: false,
      is_starred: true,
      history_id: '900',
      synced_at: '2024-01-01T00:00:00.000Z',
    });
    expect(row.to_address).toHaveLength(2);
    expect(row).not.toHaveProperty('from');
    expect(row).not.toHaveProperty('to');
  });
});

describe('GmailReader (unit 3)', () => {
  function fakeApi(pages: Array<{ ids: string[]; next?: string }>, missing: string[] = []) {
    const listCalls: Array<Record<string, unknown>> = [];
    const getCalls: Array<Record<string, unknown>> = [];
    const api: GmailMessagesApi = {
      users: {
        messages: {
          list: (params) => {
            listCalls.push(params);
            const index = params.pageToken ? Number(params.pageToken) : 0;
            const page = pages[index];
            return Promise.resolve({
              data: { messages: page.ids.map((id) => ({ id })), nextPageToken: page.next ?? null },
            });
          },
          get: (params) => {
            getCalls.push(params);
            if (missing.includes(params.id)) return Promise.reject({ code: 404, message: 'Not Found' });
            return Promise.resolve({ data: multipart({ id: params.id }) });
          },
        },
        getProfile: () => Promise.resolve({ data: { historyId: '777' } }),
      },
    };
    return { api, listCalls, getCalls };
  }

  it('lists with labelIds and pageToken, then gets each id in FULL format', async () => {
    const { api, listCalls, getCalls } = fakeApi([{ ids: ['a', 'b'], next: '1' }, { ids: ['c'] }]);
    const reader = new GmailReader(api);
    const first = await reader.listMessages({ limit: 10, label: 'INBOX' });
    expect(first.items.map((m) => m.id)).toEqual(['a', 'b']);
    expect(first.nextCursor).toBe('1');
    expect(listCalls[0]).toMatchObject({ userId: 'me', labelIds: ['INBOX'], maxResults: 10 });
    expect(listCalls[0]).not.toHaveProperty('pageToken');
    const second = await reader.listMessages({ limit: 10, label: 'INBOX', cursor: '1' });
    expect(second.nextCursor).toBeNull();
    expect(listCalls[1]).toMatchObject({ pageToken: '1' });
    expect(getCalls.every((c) => c.format === 'full')).toBe(true);
  });

  it('skips a message deleted between list and get, and maps other failures', async () => {
    const { api } = fakeApi([{ ids: ['a', 'gone'] }], ['gone']);
    const page = await new GmailReader(api).listMessages({ limit: 5 });
    expect(page.items.map((m) => m.id)).toEqual(['a']);
    api.users.messages.list = () => Promise.reject({ code: 429, message: 'slow' });
    await expect(new GmailReader(api).listMessages({ limit: 5 })).rejects.toMatchObject({ kind: 'rate_limited' });
  });

  it('returns the profile historyId as the sync cursor', async () => {
    const { api } = fakeApi([{ ids: [] }]);
    await expect(new GmailReader(api).getSyncCursor()).resolves.toBe('777');
  });
});
