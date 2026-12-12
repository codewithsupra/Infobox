import { createHash } from 'node:crypto';
import type { App } from '../app';
import { withMailbox } from '../app';
import type { ListFilter, ListPosition } from '../db/messages';
import type { UserRecord } from '../db/users';
import { ApiError } from '../http/envelope';
import { providerMessageToApi, rowToApi } from '../http/message';
import { queryValue, type Handler, type HttpRequest } from '../http/types';
import { withAuth } from '../middleware/auth';
import { ProviderError } from '../providers/errors';
import { sendMessage } from '../send';
import { runIncrementalSync, runInitialSync } from '../sync';
import type { SendInput } from '../types/provider';

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
/** A1/A2: the list endpoint re-syncs on demand when the stored copy is older than this. */
const STALE_AFTER_MS = 60_000;

async function requireUser(app: App, userId: string): Promise<UserRecord> {
  const user = await app.users.findUserById(userId);
  if (!user) throw new ApiError('UNAUTHENTICATED', 'A valid Bearer token is required.');
  return user;
}

// ---------------------------------------------------------------- list

interface ListQuery {
  limit: number;
  label?: string;
  unread?: boolean;
  cursor?: string;
}

function parseListQuery(req: HttpRequest): ListQuery {
  const fields: Record<string, string> = {};
  const query: ListQuery = { limit: DEFAULT_LIMIT };

  const limit = queryValue(req, 'limit');
  if (limit !== undefined) {
    const n = /^\d+$/.test(limit) ? Number(limit) : NaN;
    if (!(n >= 1 && n <= MAX_LIMIT)) fields.limit = `must be an integer from 1 to ${MAX_LIMIT}`;
    else query.limit = n;
  }
  const unread = queryValue(req, 'unread');
  if (unread !== undefined) {
    if (unread !== 'true' && unread !== 'false') fields.unread = 'must be "true" or "false"';
    else query.unread = unread === 'true';
  }
  const label = queryValue(req, 'label');
  if (label !== undefined) {
    if (label === '' || label.length > 100) fields.label = 'must be 1 to 100 characters';
    else query.label = label;
  }
  const cursor = queryValue(req, 'cursor');
  if (cursor !== undefined) query.cursor = cursor;

  if (Object.keys(fields).length > 0) {
    throw new ApiError('VALIDATION_FAILED', 'The query failed validation.', { fields });
  }
  return query;
}

function filterHash(query: ListQuery): string {
  return createHash('sha256').update(JSON.stringify([query.label ?? null, query.unread ?? null])).digest('hex').slice(0, 16);
}

export function encodeCursor(position: ListPosition, query: ListQuery): string {
  return Buffer.from(JSON.stringify({ d: position.internalDate, i: position.id, f: filterHash(query) }), 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string, query: ListQuery): ListPosition {
  const invalid = new ApiError('CURSOR_INVALID', 'The cursor is invalid or belongs to a different filter.');
  let parsed: { d?: unknown; i?: unknown; f?: unknown };
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as typeof parsed;
  } catch {
    throw invalid;
  }
  if (typeof parsed.d !== 'string' || typeof parsed.i !== 'string' || parsed.f !== filterHash(query)) throw invalid;
  if (Number.isNaN(Date.parse(parsed.d)) || !/^[A-Za-z0-9_-]+$/.test(parsed.i)) throw invalid;
  return { internalDate: new Date(parsed.d).toISOString(), id: parsed.i };
}

/**
 * On-demand sync (A2): when the stored copy is stale, apply the Gmail delta first. If that fails but a stored copy
 * exists, the stale copy is served; with no stored copy the failure is reported.
 */
async function refreshIfStale(app: App, user: UserRecord): Promise<void> {
  const last = user.lastSyncedAt ? Date.parse(user.lastSyncedAt) : NaN;
  if (!Number.isNaN(last) && app.now().getTime() - last <= STALE_AFTER_MS) return;
  try {
    await withMailbox(app, user, async (mailbox) => {
      const deps = { mailbox, messages: app.messages, users: app.users, now: app.now, fallbackLabel: 'INBOX' };
      const syncUser = { id: user.id, googleId: user.googleId };
      if (user.historyId) await runIncrementalSync(deps, syncUser, user.historyId);
      else await runInitialSync(deps, syncUser, { label: 'INBOX' });
    });
  } catch (err) {
    if (Number.isNaN(last)) throw err;
    app.log('on-demand sync failed; serving the stored copy', err instanceof Error ? err.message : err);
  }
}

/** GET /api/v1/messages */
export function listHandler(getApp: () => App): Handler {
  return withAuth(
    () => getApp().config.jwtSecret,
    async (req, { userId }) => {
      const app = getApp();
      const query = parseListQuery(req);
      const after = query.cursor ? decodeCursor(query.cursor, query) : undefined;
      const user = await requireUser(app, userId);

      await refreshIfStale(app, user);

      const filter: ListFilter = { limit: query.limit + 1, ...(after ? { after } : {}), ...(query.label ? { label: query.label } : {}), ...(query.unread !== undefined ? { unread: query.unread } : {}) };
      const rows = await app.messages.listMessages(user.id, filter);
      const page = rows.slice(0, query.limit);
      const last = page[page.length - 1];
      const nextCursor = rows.length > query.limit && last ? encodeCursor({ internalDate: new Date(last.internal_date).toISOString(), id: last.gmail_id }, query) : null;
      return { status: 200, body: { messages: page.map(rowToApi), nextCursor } };
    },
    () => getApp().now(),
  );
}

// ---------------------------------------------------------------- send

const SEND_FIELDS = ['to', 'cc', 'bcc', 'subject', 'text', 'html', 'threadId', 'inReplyTo'] as const;

/** POST /api/v1/messages/send */
export function sendHandler(getApp: () => App): Handler {
  return withAuth(
    () => getApp().config.jwtSecret,
    async (req, { userId }) => {
      const app = getApp();
      if (typeof req.body !== 'object' || req.body === null || Array.isArray(req.body)) {
        throw new ApiError('VALIDATION_FAILED', 'The request body must be a JSON object.', { fields: { body: 'must be a JSON object' } });
      }
      const input: Record<string, unknown> = {};
      for (const key of SEND_FIELDS) {
        const value = (req.body as Record<string, unknown>)[key];
        if (value !== undefined) input[key] = value;
      }
      const user = await requireUser(app, userId);
      const sent = await withMailbox(app, user, (mailbox) =>
        sendMessage({ mailbox, messages: app.messages }, { id: user.id }, input as unknown as SendInput),
      );
      return { status: 201, body: { message: providerMessageToApi(sent) } };
    },
    () => getApp().now(),
  );
}

// ---------------------------------------------------------------- mark as read

/** POST /api/v1/messages/:id/read (read = true) and /unread (read = false). */
function setReadStateHandler(read: boolean): (getApp: () => App) => Handler {
  return (getApp) => {
  return withAuth(
    () => getApp().config.jwtSecret,
    async (req, { userId }) => {
      const app = getApp();
      const id = queryValue(req, 'id');
      if (!id) throw new ApiError('VALIDATION_FAILED', 'The message id is missing.', { fields: { id: 'is required' } });

      const user = await requireUser(app, userId);
      const stored = await app.messages.getMessageRow(user.id, id);
      if (!stored) throw new ApiError('NOT_FOUND', 'No message with this id was found.');

      const [result] = await withMailbox(app, user, (mailbox) => mailbox.setReadState([id], read));
      if (!result) throw new ProviderError('upstream', 'Gmail returned no result for the message');
      const updated = await app.messages.updateLabels(user.id, id, result.labels);
      if (!updated) throw new ApiError('NOT_FOUND', 'No message with this id was found.');
      return { status: 200, body: { message: rowToApi(updated) } };
    },
    () => getApp().now(),
  );
  };
}

export const readHandler = setReadStateHandler(true);
export const unreadHandler = setReadStateHandler(false);

// ---------------------------------------------------------------- batch mark as read

const MAX_BATCH = 100;

type BatchResult = { id: string; ok: true } | { id: string; ok: false; error: { code: 'NOT_FOUND'; message: string } };

/** POST /api/v1/messages/read and /unread: ids 1..100, unique strings. Unknown ids are reported per id, not failed globally. */
function batchSetReadStateHandler(read: boolean): (getApp: () => App) => Handler {
  return (getApp) => {
  return withAuth(
    () => getApp().config.jwtSecret,
    async (req, { userId }) => {
      const app = getApp();
      const ids = (req.body as { ids?: unknown } | null | undefined)?.ids;
      const problem =
        !Array.isArray(ids) || ids.length === 0
          ? 'must be a non-empty array'
          : ids.length > MAX_BATCH
            ? `must have at most ${MAX_BATCH} ids`
            : ids.some((id) => typeof id !== 'string' || id === '')
              ? 'must contain only non-empty strings'
              : new Set(ids).size !== ids.length
                ? 'must not contain duplicates'
                : null;
      if (problem) throw new ApiError('VALIDATION_FAILED', 'The request failed validation.', { fields: { ids: problem } });
      const wanted = ids as string[];

      const user = await requireUser(app, userId);
      const known: string[] = [];
      for (const id of wanted) if (await app.messages.getMessageRow(user.id, id)) known.push(id);

      const updated = new Set<string>();
      if (known.length > 0) {
        const states = await withMailbox(app, user, async (mailbox) => {
          try {
            return await mailbox.setReadState(known, read);
          } catch (err) {
            // Gmail 404s the whole call when a stored message has since been deleted there. Retry one id at a time
            // (the change is idempotent) so only the missing ids are reported not found.
            if (!(err instanceof ProviderError && err.kind === 'not_found')) throw err;
            const each = [];
            for (const id of known) {
              try {
                each.push(...(await mailbox.setReadState([id], read)));
              } catch (one) {
                if (!(one instanceof ProviderError && one.kind === 'not_found')) throw one;
              }
            }
            return each;
          }
        });
        for (const state of states) {
          if (await app.messages.updateLabels(user.id, state.id, state.labels)) updated.add(state.id);
        }
      }
      const results: BatchResult[] = wanted.map((id) =>
        updated.has(id) ? { id, ok: true } : { id, ok: false, error: { code: 'NOT_FOUND', message: 'No message with this id was found.' } },
      );
      return { status: 200, body: { results } };
    },
    () => getApp().now(),
  );
  };
}

export const batchReadHandler = batchSetReadStateHandler(true);
export const batchUnreadHandler = batchSetReadStateHandler(false);
