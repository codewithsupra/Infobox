import { randomBytes } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { ApiError } from '../http/envelope';
import type { Handler, HttpRequest, HttpResponse } from '../http/types';

const SESSION_SECONDS = 7 * 24 * 60 * 60;
const STATE_SECONDS = 10 * 60;

function secondsSince1970(now: Date): number {
  return Math.floor(now.getTime() / 1000);
}

/** The session JWT (A1): HS256, `sub` = users.id, 7 days. */
export function signSessionToken(userId: string, secret: string, now: Date = new Date()): string {
  const iat = secondsSince1970(now);
  return jwt.sign({ sub: userId, iat, exp: iat + SESSION_SECONDS }, secret, { algorithm: 'HS256' });
}

/** Extracts and verifies the Bearer token; every failure is UNAUTHENTICATED with the same message. */
export function authenticate(req: HttpRequest, secret: string, now: Date = new Date()): { userId: string } {
  const unauthenticated = new ApiError('UNAUTHENTICATED', 'A valid Bearer token is required.');
  const header = req.headers.authorization;
  const value = Array.isArray(header) ? header[0] : header;
  const match = value ? /^Bearer\s+(\S+)$/i.exec(value) : null;
  if (!match) throw unauthenticated;
  try {
    const payload = jwt.verify(match[1], secret, { algorithms: ['HS256'], clockTimestamp: secondsSince1970(now) });
    if (typeof payload === 'string' || typeof payload.sub !== 'string' || payload.sub === '') throw unauthenticated;
    return { userId: payload.sub };
  } catch {
    throw unauthenticated;
  }
}

export type AuthedHandler = (req: HttpRequest, ctx: { userId: string }) => Promise<HttpResponse>;

/** JWT middleware: runs the handler only for a valid Bearer token. */
export function withAuth(secret: () => string, handler: AuthedHandler, now: () => Date = () => new Date()): Handler {
  return async (req) => handler(req, authenticate(req, secret(), now()));
}

/** The short-lived signed `state` for the OAuth round trip (10 minutes, purpose-tagged so it is not a session token). */
export function signOAuthState(secret: string, now: Date = new Date()): string {
  const iat = secondsSince1970(now);
  return jwt.sign({ purpose: 'oauth_state', nonce: randomBytes(12).toString('hex'), iat, exp: iat + STATE_SECONDS }, secret, {
    algorithm: 'HS256',
  });
}

export function verifyOAuthState(state: string | undefined, secret: string, now: Date = new Date()): void {
  const mismatch = new ApiError('OAUTH_STATE_MISMATCH', 'The sign-in state is missing, expired or invalid.');
  if (!state) throw mismatch;
  try {
    const payload = jwt.verify(state, secret, { algorithms: ['HS256'], clockTimestamp: secondsSince1970(now) });
    if (typeof payload === 'string' || payload.purpose !== 'oauth_state') throw mismatch;
  } catch {
    throw mismatch;
  }
}
