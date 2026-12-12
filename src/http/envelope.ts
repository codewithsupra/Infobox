import { ConfigError } from '../config';
import { ProviderError, SENT_BUT_UNREADABLE } from '../providers/errors';
import { NoRefreshTokenError } from '../providers/gmail/auth';
import { SendValidationError } from '../send';

/** Stable error codes (CONTRACT.md §3.3). */
export const ERROR_STATUS = {
  UNAUTHENTICATED: 401,
  VALIDATION_FAILED: 400,
  CURSOR_INVALID: 400,
  NOT_FOUND: 404,
  METHOD_NOT_ALLOWED: 405,
  OAUTH_STATE_MISMATCH: 400,
  OAUTH_CODE_INVALID: 400,
  OAUTH_SCOPE_DENIED: 403,
  OAUTH_NO_REFRESH_TOKEN: 400,
  WEBHOOK_UNAUTHENTICATED: 401,
  GMAIL_TOKEN_REVOKED: 401,
  GMAIL_RATE_LIMITED: 429,
  GMAIL_UPSTREAM_ERROR: 502,
  CONFIG_ERROR: 500,
  INTERNAL_ERROR: 500,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;

/** { error: { code, message, details? } }: the only shape a non-2xx JSON response may have. */
export interface ErrorEnvelope {
  error: { code: ErrorCode; message: string; details?: Record<string, unknown> };
}

export class ApiError extends Error {
  readonly status: number;
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = ERROR_STATUS[code];
  }

  toEnvelope(): ErrorEnvelope {
    return { error: { code: this.code, message: this.message, ...(this.details ? { details: this.details } : {}) } };
  }
}

/** Converts anything thrown into an ApiError. Unknown failures become INTERNAL_ERROR with no internals leaked. */
export function toApiError(err: unknown, log: (message: string, detail?: unknown) => void = console.error): ApiError {
  if (err instanceof ApiError) return err;
  if (err instanceof ConfigError) {
    log('server configuration error', err.message);
    return new ApiError('CONFIG_ERROR', 'The server is misconfigured. Contact the administrator.');
  }
  if (err instanceof SendValidationError) {
    return new ApiError('VALIDATION_FAILED', 'The request failed validation.', { fields: err.details });
  }
  if (err instanceof NoRefreshTokenError) {
    return new ApiError('OAUTH_NO_REFRESH_TOKEN', 'Google issued no refresh token; sign in again and grant access.');
  }
  if (err instanceof ProviderError) {
    switch (err.kind) {
      case 'token_revoked':
        return new ApiError('GMAIL_TOKEN_REVOKED', 'Gmail access was revoked; sign in again.');
      case 'rate_limited':
        return new ApiError(
          'GMAIL_RATE_LIMITED',
          'Gmail is rate limiting this account; try again later.',
          err.retryAfterSeconds ? { retryAfterSeconds: err.retryAfterSeconds } : undefined,
        );
      case 'not_found':
        return new ApiError('NOT_FOUND', 'The requested item was not found.');
      case 'auth_code_invalid':
        return new ApiError('OAUTH_CODE_INVALID', 'Google rejected the authorization code.');
      case 'scope_denied':
        return new ApiError('OAUTH_SCOPE_DENIED', 'Mailbox access was not granted.');
      default:
        if (err.message.includes(SENT_BUT_UNREADABLE)) {
          return new ApiError('GMAIL_UPSTREAM_ERROR', 'The message was sent, but it could not be read back. Do not retry the send.');
        }
        log('upstream provider error', err);
        return new ApiError('GMAIL_UPSTREAM_ERROR', 'Gmail returned an error; try again later.');
    }
  }
  log('unhandled error', err);
  return new ApiError('INTERNAL_ERROR', 'An unexpected error occurred.');
}
