import type { MessageRow } from '../db/messages';
import type { EmailAddress, ProviderMessage } from '../types/provider';

/** The `Message` shape of CONTRACT.md §3.5. */
export interface ApiMessage {
  id: string;
  threadId: string;
  historyId: string;
  from: EmailAddress | null;
  to: EmailAddress[];
  cc: EmailAddress[];
  bcc: EmailAddress[];
  subject: string | null;
  date: string | null;
  messageIdHeader: string | null;
  inReplyTo: string | null;
  text: string | null;
  html: string | null;
  snippet: string;
  labelIds: string[];
  isRead: boolean;
  internalDate: string;
  sizeEstimate: number;
}

export function providerMessageToApi(m: ProviderMessage): ApiMessage {
  return {
    id: m.id,
    threadId: m.threadId,
    historyId: m.syncCursor,
    from: m.from,
    to: m.to,
    cc: m.cc,
    bcc: m.bcc,
    subject: m.subject,
    date: m.date,
    messageIdHeader: m.messageIdHeader,
    inReplyTo: m.inReplyTo,
    text: m.text,
    html: m.html,
    snippet: m.snippet,
    labelIds: m.labels,
    isRead: m.isRead,
    internalDate: m.receivedAt,
    sizeEstimate: m.sizeBytes,
  };
}

function iso(value: string | null): string | null {
  if (value === null) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

export function rowToApi(row: MessageRow): ApiMessage {
  return {
    id: row.gmail_id,
    threadId: row.thread_id,
    historyId: row.history_id,
    from: row.from_address === null ? null : { name: row.from_name, email: row.from_address },
    to: row.to_address as EmailAddress[],
    cc: row.cc as EmailAddress[],
    bcc: row.bcc as EmailAddress[],
    subject: row.subject,
    date: iso(row.date_header),
    messageIdHeader: row.message_id_header,
    inReplyTo: row.in_reply_to,
    text: row.body_plain,
    html: row.body_html,
    snippet: row.snippet,
    labelIds: row.label_ids,
    isRead: row.is_read,
    internalDate: iso(row.internal_date) as string,
    sizeEstimate: row.size_estimate,
  };
}
