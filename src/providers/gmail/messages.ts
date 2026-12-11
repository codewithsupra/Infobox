import { ProviderError } from '../errors';
import type { EmailAddress, ProviderMessage } from '../../types/provider';

/** Label the initial sync is restricted to. */
export const GMAIL_INITIAL_SYNC_LABEL = 'INBOX';

const UNREAD_LABEL = 'UNREAD';
const STARRED_LABEL = 'STARRED';

// The slice of the Gmail API's Message resource that normalisation reads.
export interface GmailHeader {
  name?: string | null;
  value?: string | null;
}

export interface GmailPart {
  mimeType?: string | null;
  filename?: string | null;
  headers?: GmailHeader[] | null;
  body?: { data?: string | null; size?: number | null; attachmentId?: string | null } | null;
  parts?: GmailPart[] | null;
}

export interface GmailMessage {
  id?: string | null;
  threadId?: string | null;
  historyId?: string | null;
  labelIds?: string[] | null;
  snippet?: string | null;
  internalDate?: string | null;
  sizeEstimate?: number | null;
  payload?: GmailPart | null;
}

/** Decodes base64url body data as UTF-8 text. */
export function decodeBase64Url(data: string): string {
  return Buffer.from(data, 'base64url').toString('utf8');
}

/** Returns the value of the first header with this name, compared case-insensitively. */
export function headerValue(headers: GmailHeader[] | null | undefined, name: string): string | null {
  const wanted = name.toLowerCase();
  for (const header of headers ?? []) {
    if (typeof header.name === 'string' && header.name.toLowerCase() === wanted) {
      return typeof header.value === 'string' ? header.value : null;
    }
  }
  return null;
}

const ENCODED_WORD = /=\?([^?\s]+)\?([bBqQ])\?([^?\s]*)\?=/g;

function charsetFor(label: string): BufferEncoding {
  const normalized = label.toLowerCase();
  return normalized === 'iso-8859-1' || normalized === 'latin1' ? 'latin1' : 'utf8';
}

/** Decodes RFC 2047 encoded words ("=?UTF-8?B?...?=") in a header value. */
export function decodeMimeWords(value: string): string {
  return value
    .replace(/(\?=)\s+(=\?)/g, '$1$2')
    .replace(ENCODED_WORD, (_match, charset: string, encoding: string, text: string) => {
      const bytes =
        encoding.toUpperCase() === 'B'
          ? Buffer.from(text, 'base64')
          : Buffer.from(
              text
                .replace(/_/g, ' ')
                .replace(/=([0-9A-Fa-f]{2})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16))),
              'latin1',
            );
      return bytes.toString(charsetFor(charset));
    });
}

function splitAddressList(value: string): string[] {
  const parts: string[] = [];
  let current = '';
  let inQuotes = false;
  let angleDepth = 0;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (ch === '\\' && inQuotes) {
      current += ch + (value[i + 1] ?? '');
      i += 1;
      continue;
    }
    if (ch === '"') inQuotes = !inQuotes;
    else if (!inQuotes && ch === '<') angleDepth += 1;
    else if (!inQuotes && ch === '>') angleDepth = Math.max(0, angleDepth - 1);
    if (ch === ',' && !inQuotes && angleDepth === 0) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current);
  return parts.map((part) => part.trim()).filter(Boolean);
}

function stripQuotes(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\(.)/g, '$1');
  }
  return trimmed;
}

/** Parses an address header ("Name <a@b>, c@d") into addresses; entries with no address are dropped. */
export function parseAddressList(value: string | null): EmailAddress[] {
  if (!value) return [];
  const addresses: EmailAddress[] = [];
  for (const part of splitAddressList(value)) {
    const angle = /^(.*)<\s*([^<>\s]+@[^<>\s]+)\s*>\s*$/.exec(part);
    if (angle) {
      const name = decodeMimeWords(stripQuotes(angle[1]));
      addresses.push({ name: name === '' ? null : name, email: angle[2] });
      continue;
    }
    const bare = /^<?\s*([^<>\s,;]+@[^<>\s,;]+)\s*>?$/.exec(part);
    if (bare) addresses.push({ name: null, email: bare[1] });
  }
  return addresses;
}

function toIso(value: string | null): string | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

interface Bodies {
  text: string | null;
  html: string | null;
}

function collectBodies(part: GmailPart, bodies: Bodies): void {
  if (part.parts && part.parts.length > 0) {
    for (const child of part.parts) collectBodies(child, bodies);
    return;
  }
  const data = part.body?.data;
  if (!data || part.filename) return; // attachments carry a filename
  const mimeType = (part.mimeType ?? '').toLowerCase();
  if (mimeType === 'text/plain' && bodies.text === null) bodies.text = decodeBase64Url(data);
  else if (mimeType === 'text/html' && bodies.html === null) bodies.html = decodeBase64Url(data);
}

/** body_plain / body_html from the parts by mimeType; a single-part message falls back to payload.body.data. */
export function extractBodies(payload: GmailPart | null | undefined): Bodies {
  const bodies: Bodies = { text: null, html: null };
  if (!payload) return bodies;
  if (payload.parts && payload.parts.length > 0) {
    collectBodies(payload, bodies);
    return bodies;
  }
  const data = payload.body?.data;
  if (data) {
    const mimeType = (payload.mimeType ?? 'text/plain').toLowerCase();
    if (mimeType === 'text/html') bodies.html = decodeBase64Url(data);
    else if (mimeType === 'text/plain') bodies.text = decodeBase64Url(data);
  }
  return bodies;
}

/** Converts a Gmail Message resource (format FULL) to the provider-neutral ProviderMessage. */
export function normalizeGmailMessage(message: GmailMessage): ProviderMessage {
  const { id, threadId, historyId, internalDate } = message;
  if (!id || !threadId || !historyId || !internalDate) {
    throw new ProviderError('upstream', 'message resource is missing id, threadId, historyId or internalDate');
  }
  const receivedMs = Number(internalDate);
  if (!Number.isFinite(receivedMs)) {
    throw new ProviderError('upstream', 'message resource has an invalid internalDate');
  }

  const headers = message.payload?.headers;
  const labels = message.labelIds ?? [];
  const bodies = extractBodies(message.payload);
  const from = parseAddressList(headerValue(headers, 'From'))[0] ?? null;
  const subject = headerValue(headers, 'Subject');

  return {
    id,
    threadId,
    syncCursor: historyId,
    from,
    to: parseAddressList(headerValue(headers, 'To')),
    cc: parseAddressList(headerValue(headers, 'Cc')),
    bcc: parseAddressList(headerValue(headers, 'Bcc')),
    subject: subject === null ? null : decodeMimeWords(subject),
    date: toIso(headerValue(headers, 'Date')),
    messageIdHeader: headerValue(headers, 'Message-ID'),
    inReplyTo: headerValue(headers, 'In-Reply-To'),
    text: bodies.text,
    html: bodies.html,
    snippet: message.snippet ?? '',
    labels,
    isRead: !labels.includes(UNREAD_LABEL),
    isStarred: labels.includes(STARRED_LABEL),
    receivedAt: new Date(receivedMs).toISOString(),
    sizeBytes: message.sizeEstimate ?? 0,
  };
}
