import { randomBytes } from 'node:crypto';
import type { SendInput } from '../../types/provider';

const CRLF = '\r\n';

/** Wraps base64 at 76 characters per line (RFC 2045). */
function wrapBase64(buffer: Buffer): string {
  const encoded = buffer.toString('base64');
  return encoded.replace(/(.{76})/g, `$1${CRLF}`).replace(new RegExp(`${CRLF}$`), '');
}

/** Encodes a header value as RFC 2047 encoded words when it is not plain printable ASCII. */
export function encodeHeaderValue(value: string): string {
  if (/^[\x20-\x7e]*$/.test(value)) return value;
  const words: string[] = [];
  let current = '';
  // 45 bytes of UTF-8 encode to 60 base64 characters, which keeps each encoded word under the 75-character limit.
  for (const char of value) {
    if (Buffer.byteLength(current + char, 'utf8') > 45) {
      words.push(current);
      current = '';
    }
    current += char;
  }
  if (current) words.push(current);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, 'utf8').toString('base64')}?=`).join(`${CRLF} `);
}

function bodyPart(contentType: string, content: string): string {
  return [
    `Content-Type: ${contentType}; charset="UTF-8"`,
    'Content-Transfer-Encoding: base64',
    '',
    wrapBase64(Buffer.from(content, 'utf8')),
  ].join(CRLF);
}

/**
 * Builds an RFC 2822 / MIME message from the send input. Gmail fills in From, Date and Message-ID.
 * multipart/alternative when both text and html are given. The input must already be validated
 * (no CR/LF in any header value); this function does not re-check it.
 */
export function buildMimeMessage(input: SendInput): string {
  const headers: string[] = ['MIME-Version: 1.0', `To: ${input.to.join(', ')}`];
  if (input.cc && input.cc.length > 0) headers.push(`Cc: ${input.cc.join(', ')}`);
  if (input.bcc && input.bcc.length > 0) headers.push(`Bcc: ${input.bcc.join(', ')}`);
  headers.push(`Subject: ${encodeHeaderValue(input.subject)}`);
  if (input.inReplyTo) {
    headers.push(`In-Reply-To: ${input.inReplyTo}`, `References: ${input.inReplyTo}`);
  }

  const hasText = typeof input.text === 'string' && input.text !== '';
  const hasHtml = typeof input.html === 'string' && input.html !== '';
  if (hasText && hasHtml) {
    const boundary = `=_vibemail_${randomBytes(12).toString('hex')}`;
    headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
    return [
      headers.join(CRLF),
      '',
      `--${boundary}`,
      bodyPart('text/plain', input.text as string),
      `--${boundary}`,
      bodyPart('text/html', input.html as string),
      `--${boundary}--`,
      '',
    ].join(CRLF);
  }
  const single = hasHtml ? bodyPart('text/html', input.html as string) : bodyPart('text/plain', input.text ?? '');
  return `${headers.join(CRLF)}${CRLF}${single}${CRLF}`;
}

/** The base64url `raw` value that messages.send expects. */
export function buildRawMessage(input: SendInput): string {
  return Buffer.from(buildMimeMessage(input), 'utf8').toString('base64url');
}
