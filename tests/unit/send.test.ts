import type { MessagesStore } from '../../src/db/messages';
import { toMessageRow } from '../../src/db/messages';
import { ProviderError } from '../../src/providers/errors';
import type { GmailMessage } from '../../src/providers/gmail/messages';
import { buildMimeMessage, buildRawMessage, encodeHeaderValue } from '../../src/providers/gmail/mime';
import { sendGmailMessage, type GmailSendApi } from '../../src/providers/gmail/send';
import { SendValidationError, sendMessage, validateSendInput } from '../../src/send';
import type { ProviderMessage, SendInput } from '../../src/types/provider';

const valid: SendInput = { to: ['bob@example.com'], subject: 'Hello', text: 'Hi Bob' };

/** Minimal MIME reader for assertions: headers and decoded base64 parts. */
function parse(raw: string): { headers: Map<string, string>; parts: Array<{ type: string; body: string }> } {
  const mime = Buffer.from(raw, 'base64url').toString('utf8');
  const [head, ...rest] = mime.split('\r\n\r\n');
  const unfolded = head.replace(/\r\n[ \t]/g, ' ');
  const headers = new Map<string, string>();
  for (const line of unfolded.split('\r\n')) {
    const i = line.indexOf(':');
    headers.set(line.slice(0, i).toLowerCase(), line.slice(i + 1).trim());
  }
  const body = rest.join('\r\n\r\n');
  const boundary = /boundary="([^"]+)"/.exec(headers.get('content-type') ?? '')?.[1];
  const segments = boundary
    ? body.split(`--${boundary}`).filter((s) => s.trim() !== '' && s.trim() !== '--')
    : [`Content-Type: ${headers.get('content-type') ?? ''}\r\n\r\n${body}`];
  const parts = segments.map((segment) => {
    const [partHead, ...partBody] = segment.replace(/^\r\n/, '').split('\r\n\r\n');
    const type = /Content-Type: ([^;\r\n]+)/i.exec(partHead)?.[1] ?? '';
    return { type, body: Buffer.from(partBody.join('').replace(/\s/g, ''), 'base64').toString('utf8') };
  });
  return { headers, parts };
}

describe('MIME construction (unit 5)', () => {
  it('builds a single-part text message encoded as base64url', () => {
    const raw = buildRawMessage(valid);
    expect(raw).toMatch(/^[A-Za-z0-9_-]+$/); // no +, / or = padding
    const { headers, parts } = parse(raw);
    expect(headers.get('to')).toBe('bob@example.com');
    expect(headers.get('subject')).toBe('Hello');
    expect(headers.get('mime-version')).toBe('1.0');
    expect(headers.get('content-type')).toContain('text/plain');
    expect(parts).toEqual([{ type: 'text/plain', body: 'Hi Bob' }]);
  });

  it('uses multipart/alternative when both text and html are given', () => {
    const { headers, parts } = parse(buildRawMessage({ ...valid, html: '<p>Hi</p>' }));
    expect(headers.get('content-type')).toContain('multipart/alternative');
    expect(parts).toEqual([
      { type: 'text/plain', body: 'Hi Bob' },
      { type: 'text/html', body: '<p>Hi</p>' },
    ]);
  });

  it('sends html-only as text/html', () => {
    const { parts } = parse(buildRawMessage({ to: ['a@b.co'], subject: 's', html: '<b>x</b>' }));
    expect(parts).toEqual([{ type: 'text/html', body: '<b>x</b>' }]);
  });

  it('writes Cc and Bcc, and threading headers for a reply', () => {
    const { headers } = parse(
      buildRawMessage({ ...valid, to: ['a@b.co', 'c@d.co'], cc: ['e@f.co'], bcc: ['g@h.co'], threadId: 't1', inReplyTo: '<parent@mail>' }),
    );
    expect(headers.get('to')).toBe('a@b.co, c@d.co');
    expect(headers.get('cc')).toBe('e@f.co');
    expect(headers.get('bcc')).toBe('g@h.co');
    expect(headers.get('in-reply-to')).toBe('<parent@mail>');
    expect(headers.get('references')).toBe('<parent@mail>');
    expect(parse(buildRawMessage(valid)).headers.has('in-reply-to')).toBe(false);
  });

  it('encodes non-ASCII subjects as RFC 2047 words and round-trips non-ASCII bodies', () => {
    const subject = 'Café ✓ '.repeat(12).trim();
    const encoded = encodeHeaderValue(subject);
    expect(encoded).toMatch(/^=\?UTF-8\?B\?/);
    for (const word of encoded.split(/\s+/)) expect(word.length).toBeLessThanOrEqual(75);
    const decoded = encoded
      .split(/\s+/)
      .map((w) => Buffer.from(/^=\?UTF-8\?B\?(.*)\?=$/.exec(w)?.[1] ?? '', 'base64').toString('utf8'))
      .join('');
    expect(decoded).toBe(subject);
    expect(parse(buildRawMessage({ ...valid, text: 'naïve ✓ 日本語' })).parts[0].body).toBe('naïve ✓ 日本語');
  });

  it('wraps long bodies at 76 characters per line', () => {
    const mime = buildMimeMessage({ ...valid, text: 'x'.repeat(5000) });
    expect(mime.split('\r\n').every((line) => line.length <= 998)).toBe(true);
    const bodyLines = mime.split('\r\n\r\n')[1].split('\r\n').filter(Boolean);
    expect(bodyLines.slice(0, -1).every((l) => l.length === 76)).toBe(true);
  });
});

describe('send validation (unit 5)', () => {
  it('accepts a valid request', () => {
    expect(() => validateSendInput({ ...valid, cc: ['c@d.co'], threadId: 't', inReplyTo: '<a@b>' })).not.toThrow();
  });

  it.each([
    ['empty to', { ...valid, to: [] }, 'to'],
    ['invalid email', { ...valid, to: ['not-an-email'] }, 'to'],
    ['header injection in an address', { ...valid, to: ['a@b.co\r\nBcc: evil@x.co'] }, 'to'],
    ['more than 50 recipients', { ...valid, to: Array.from({ length: 51 }, (_, i) => `u${i}@x.co`) }, 'to'],
    ['invalid cc', { ...valid, cc: ['bad'] }, 'cc'],
    ['empty subject', { ...valid, subject: '' }, 'subject'],
    ['CR/LF in subject', { ...valid, subject: 'Hi\r\nBcc: evil@x.co' }, 'subject'],
    ['subject over 998 chars', { ...valid, subject: 'x'.repeat(999) }, 'subject'],
    ['no body', { to: ['a@b.co'], subject: 's' }, 'body'],
    ['inReplyTo without threadId', { ...valid, inReplyTo: '<a@b>' }, 'inReplyTo'],
    ['CR/LF in inReplyTo', { ...valid, threadId: 't', inReplyTo: '<a@b>\r\nX: y' }, 'inReplyTo'],
  ])('rejects %s', (_name, input, field) => {
    try {
      validateSendInput(input as SendInput);
      throw new Error('expected validation to fail');
    } catch (err) {
      expect(err).toBeInstanceOf(SendValidationError);
      expect(Object.keys((err as SendValidationError).details)).toContain(field);
    }
  });
});

function sentResource(): GmailMessage {
  return {
    id: 'sent1',
    threadId: 'th1',
    historyId: '500',
    labelIds: ['SENT'],
    snippet: 'Hi Bob',
    internalDate: '1700000000000',
    sizeEstimate: 321,
    payload: {
      mimeType: 'text/plain',
      headers: [
        { name: 'From', value: 'Ada <ada@example.com>' },
        { name: 'To', value: 'bob@example.com' },
        { name: 'Subject', value: 'Hello' },
      ],
      body: { data: Buffer.from('Hi Bob').toString('base64url') },
    },
  };
}

describe('Gmail send (unit 5)', () => {
  function fakeApi(options: { sendError?: unknown; getError?: unknown } = {}) {
    const sends: Array<{ userId: string; requestBody: { raw: string; threadId?: string } }> = [];
    const gets: Array<{ id: string; format: string }> = [];
    const api: GmailSendApi = {
      users: {
        messages: {
          send: (params) => {
            sends.push(params);
            return options.sendError ? Promise.reject(options.sendError) : Promise.resolve({ data: { id: 'sent1', threadId: 'th1', labelIds: ['SENT'] } });
          },
          get: (params) => {
            gets.push(params);
            return options.getError ? Promise.reject(options.getError) : Promise.resolve({ data: sentResource() });
          },
        },
      },
    };
    return { api, sends, gets };
  }

  it('calls messages.send as "me" with the base64url raw message and threadId, then reads the message back in FULL', async () => {
    const { api, sends, gets } = fakeApi();
    const message = await sendGmailMessage(api, { ...valid, threadId: 'th1', inReplyTo: '<p@m>' });
    expect(sends).toHaveLength(1);
    expect(sends[0].userId).toBe('me');
    expect(sends[0].requestBody.threadId).toBe('th1');
    expect(parse(sends[0].requestBody.raw).headers.get('to')).toBe('bob@example.com');
    expect(gets).toEqual([{ userId: 'me', id: 'sent1', format: 'full' }]);
    expect(message).toMatchObject({ id: 'sent1', threadId: 'th1', labels: ['SENT'], isRead: true });
  });

  it('omits threadId when not replying', async () => {
    const { api, sends } = fakeApi();
    await sendGmailMessage(api, valid);
    expect(sends[0].requestBody).not.toHaveProperty('threadId');
  });

  it('maps failures: rate limit, revoked token, upstream; an unknown thread is not_found', async () => {
    await expect(sendGmailMessage(fakeApi({ sendError: { code: 429, message: 'quota' } }).api, valid)).rejects.toMatchObject({ kind: 'rate_limited' });
    await expect(sendGmailMessage(fakeApi({ sendError: { code: 401, message: 'x' } }).api, valid)).rejects.toMatchObject({ kind: 'token_revoked' });
    await expect(sendGmailMessage(fakeApi({ sendError: { code: 503, message: 'x' } }).api, valid)).rejects.toMatchObject({ kind: 'upstream' });
    await expect(sendGmailMessage(fakeApi({ sendError: { code: 400, message: 'Invalid thread_id value' } }).api, { ...valid, threadId: 'nope' })).rejects.toMatchObject({ kind: 'not_found' });
    await expect(sendGmailMessage(fakeApi({ sendError: { code: 404, message: 'Not Found' } }).api, { ...valid, threadId: 'nope' })).rejects.toMatchObject({ kind: 'not_found' });
  });

  it('never retries, and warns not to retry when the sent message cannot be read back', async () => {
    const failing = fakeApi({ getError: { code: 503, message: 'down' } });
    await expect(sendGmailMessage(failing.api, valid)).rejects.toThrow(/was sent but could not be read back; do not retry/);
    expect(failing.sends).toHaveLength(1);
    const rejected = fakeApi({ sendError: { code: 503, message: 'x' } });
    await expect(sendGmailMessage(rejected.api, valid)).rejects.toBeInstanceOf(ProviderError);
    expect(rejected.sends).toHaveLength(1);
  });
});

describe('send layer (unit 5)', () => {
  function stores() {
    const rows = new Map<string, ProviderMessage>();
    const messages: MessagesStore = {
      async upsertMessages(userId, items) {
        for (const m of items) rows.set(`${userId}:${m.id}`, m);
        return items.length;
      },
      async deleteMessages() {},
    };
    return { rows, messages };
  }

  it('validates, sends, normalises to the database shape and upserts for the user', async () => {
    const { rows, messages } = stores();
    const { api } = (() => {
      const calls = { sent: 0 };
      const a: GmailSendApi = {
        users: { messages: { send: async () => { calls.sent += 1; return { data: { id: 'sent1', threadId: 'th1' } }; }, get: async () => ({ data: sentResource() }) } },
      };
      return { api: a };
    })();
    const sent = await sendMessage({ mailbox: { sendMessage: (i) => sendGmailMessage(api, i) }, messages }, { id: 'u1' }, valid);
    expect(rows.get('u1:sent1')).toBe(sent);
    const row = toMessageRow('u1', sent);
    expect(row).toMatchObject({
      user_id: 'u1',
      gmail_id: 'sent1',
      thread_id: 'th1',
      from_address: 'ada@example.com',
      from_name: 'Ada',
      to_address: [{ name: null, email: 'bob@example.com' }],
      subject: 'Hello',
      body_plain: 'Hi Bob',
      label_ids: ['SENT'],
      is_read: true,
    });
  });

  it('does not call the provider or store anything when validation fails', async () => {
    const { rows, messages } = stores();
    let calls = 0;
    const mailbox = { sendMessage: async (): Promise<ProviderMessage> => { calls += 1; throw new Error('should not run'); } };
    await expect(sendMessage({ mailbox, messages }, { id: 'u1' }, { ...valid, to: [] })).rejects.toBeInstanceOf(SendValidationError);
    expect(calls).toBe(0);
    expect(rows.size).toBe(0);
  });

  it('stores nothing when the provider fails', async () => {
    const { rows, messages } = stores();
    const mailbox = { sendMessage: async (): Promise<ProviderMessage> => { throw new ProviderError('rate_limited', 'quota'); } };
    await expect(sendMessage({ mailbox, messages }, { id: 'u1' }, valid)).rejects.toMatchObject({ kind: 'rate_limited' });
    expect(rows.size).toBe(0);
  });
});
