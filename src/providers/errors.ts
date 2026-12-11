import type { ProviderErrorInfo, ProviderErrorKind } from '../types/provider';

/** The only error type providers throw. The API layer maps `kind` to contract error codes. */
export class ProviderError extends Error implements ProviderErrorInfo {
  readonly kind: ProviderErrorKind;
  readonly retryAfterSeconds?: number;
  /** The underlying error from the provider SDK, kept for logging only. */
  readonly cause?: unknown;

  constructor(
    kind: ProviderErrorKind,
    message: string,
    options: { retryAfterSeconds?: number; cause?: unknown } = {},
  ) {
    super(message);
    this.name = 'ProviderError';
    this.kind = kind;
    this.retryAfterSeconds = options.retryAfterSeconds;
    this.cause = options.cause;
  }
}
