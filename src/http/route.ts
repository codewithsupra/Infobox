import { getApp, type App } from '../app';
import { adapt, type NodeRequestLike, type NodeResponseLike } from './adapter';
import type { Handler } from './types';

function frontendOrigin(): string | undefined {
  try {
    return new URL(process.env.FRONTEND_URL ?? '').origin;
  } catch {
    return undefined;
  }
}

/** Builds a Vercel function for a client-facing route: method check, CORS for the frontend, error envelope. */
export function clientRoute(methods: string[], makeHandler: (getApp: () => App) => Handler): (req: NodeRequestLike, res: NodeResponseLike) => Promise<void> {
  return adapt(makeHandler(getApp), { methods, corsOrigin: frontendOrigin });
}

/** Builds a Vercel function for a server-to-server route (no CORS). */
export function serverRoute(methods: string[], makeHandler: (getApp: () => App) => Handler): (req: NodeRequestLike, res: NodeResponseLike) => Promise<void> {
  return adapt(makeHandler(getApp), { methods });
}
