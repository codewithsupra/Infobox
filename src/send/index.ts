import type { MessagesStore } from '../db/messages';
import type { AccountSession, ProviderMessage, SendInput } from '../types/provider';

export interface SendDeps {
  mailbox: Pick<AccountSession, 'sendMessage'>;
  messages: MessagesStore;
}

/** Input that fails validation; `details` names each offending field. Maps to VALIDATION_FAILED (400). */
export class SendValidationError extends Error {
  constructor(readonly details: Record<string, string>) {
    super('send request failed validation');
    this.name = 'SendValidationError';
  }
}

const MAX_RECIPIENTS = 50;
const MAX_SUBJECT = 998;
const EMAIL = /^[^\s@<>(),;:\\"[\]]+@[^\s@<>(),;:\\"[\]]+\.[^\s@<>(),;:\\"[\]]+$/;
const LINE_BREAK = /[\r\n]/;

function checkAddresses(field: string, values: string[] | undefined, required: boolean, errors: Record<string, string>): void {
  if (values === undefined) {
    if (required) errors[field] = 'at least one address is required';
    return;
  }
  if (!Array.isArray(values) || (required && values.length === 0)) {
    errors[field] = 'at least one address is required';
  } else if (values.length > MAX_RECIPIENTS) {
    errors[field] = `at most ${MAX_RECIPIENTS} addresses`;
  } else if (values.some((v) => typeof v !== 'string' || LINE_BREAK.test(v) || !EMAIL.test(v))) {
    errors[field] = 'contains an invalid email address';
  }
}

/** Validates a send request against CONTRACT.md §4.4. Throws SendValidationError listing every problem. */
export function validateSendInput(input: SendInput): void {
  const errors: Record<string, string> = {};
  checkAddresses('to', input.to, true, errors);
  checkAddresses('cc', input.cc, false, errors);
  checkAddresses('bcc', input.bcc, false, errors);

  if (typeof input.subject !== 'string' || input.subject.length < 1 || input.subject.length > MAX_SUBJECT) {
    errors.subject = `must be 1 to ${MAX_SUBJECT} characters`;
  } else if (LINE_BREAK.test(input.subject)) {
    errors.subject = 'must not contain line breaks';
  }

  const hasText = typeof input.text === 'string' && input.text !== '';
  const hasHtml = typeof input.html === 'string' && input.html !== '';
  if (!hasText && !hasHtml) errors.body = 'text or html is required';

  if (input.threadId !== undefined && (typeof input.threadId !== 'string' || input.threadId === '' || LINE_BREAK.test(input.threadId))) {
    errors.threadId = 'must be a non-empty string';
  }
  if (input.inReplyTo !== undefined) {
    if (typeof input.inReplyTo !== 'string' || input.inReplyTo === '' || LINE_BREAK.test(input.inReplyTo)) {
      errors.inReplyTo = 'must be a non-empty string without line breaks';
    } else if (!input.threadId) {
      errors.inReplyTo = 'requires threadId';
    }
  }

  if (Object.keys(errors).length > 0) throw new SendValidationError(errors);
}

/**
 * Validates, sends through the provider as the authenticated account, and upserts the sent message (as the
 * database row shape, including from_address and to_address) for that user. Returns the stored message.
 * Not idempotent: a failure after the provider accepted the message is reported, never retried here.
 */
export async function sendMessage(deps: SendDeps, user: { id: string }, input: SendInput): Promise<ProviderMessage> {
  validateSendInput(input);
  const sent = await deps.mailbox.sendMessage(input);
  await deps.messages.upsertMessages(user.id, [sent]);
  return sent;
}
