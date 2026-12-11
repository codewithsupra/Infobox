import { ProviderError } from '../errors';

interface GaxiosLikeError {
  message?: string;
  code?: string | number;
  status?: number;
  response?: {
    status?: number;
    data?: { error?: string | { message?: string } };
    headers?: Record<string, string | undefined>;
  };
}

function errorCode(err: GaxiosLikeError): string | undefined {
  const data = err.response?.data?.error;
  return typeof data === 'string' ? data : undefined;
}

/** True when Google reports the grant (code or refresh token) is no longer valid. */
export function isInvalidGrant(err: unknown): boolean {
  const e = err as GaxiosLikeError;
  return errorCode(e) === 'invalid_grant' || (typeof e?.message === 'string' && e.message.includes('invalid_grant'));
}

/** Converts any googleapis / network failure into a ProviderError. ProviderErrors pass through. */
export function mapGoogleError(err: unknown): ProviderError {
  if (err instanceof ProviderError) {
    return err;
  }
  const e = (err ?? {}) as GaxiosLikeError;
  const message = typeof e.message === 'string' ? e.message : 'Unexpected provider error';
  const status = e.response?.status ?? e.status ?? (typeof e.code === 'number' ? e.code : undefined);

  if (isInvalidGrant(err) || status === 401) {
    return new ProviderError('token_revoked', message, { cause: err });
  }
  if (status === 429) {
    const retry = Number(e.response?.headers?.['retry-after']);
    return new ProviderError('rate_limited', message, {
      cause: err,
      retryAfterSeconds: Number.isFinite(retry) && retry > 0 ? retry : undefined,
    });
  }
  if (status === 404) {
    return new ProviderError('not_found', message, { cause: err });
  }
  if (status === 400) {
    return new ProviderError('invalid_request', message, { cause: err });
  }
  return new ProviderError('upstream', message, { cause: err });
}
