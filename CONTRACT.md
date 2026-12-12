# VibeMail Engine — CONTRACT

Status: draft v1.5 (amended to align with BUILD_SEQUENCE.md, .env.example and CLAUDE.md, and checked against the Gmail API reference: Bearer JWT auth, webhook at `/webhook/gmail`, session branch ownership, Pub/Sub webhook in scope, 50-message initial sync, Supabase as the database, `/api/v1` route prefix, Vercel functions, env var names, webhook verification token). Any change to sections 3–6 requires an amendment to this file in the same PR.

## 1. Purpose, scope, assumptions

The VibeMail Engine is a TypeScript backend deployed as Vercel serverless functions, with Postgres on Supabase. It connects a user's Gmail account via Google OAuth, keeps a stored copy of their messages, and lets a client list messages, send messages, and mark messages read.

**Stack:** TypeScript Vercel API functions (`api/**`), with logic in `src/`; Supabase Postgres (accessed through `@supabase/supabase-js` with the service-role key) with raw SQL migrations; Gmail API v1.

**Assumptions (not confirmed by the owner; change here first if wrong):**

- A1. After the OAuth callback the client authenticates with a JWT Bearer token (`Authorization: Bearer <jwt>`): HS256, signed with `JWT_SECRET`, claims `sub` (user id), `iat`, `exp` (7 days). Gmail tokens never leave the server. The callback hands the JWT to the frontend in the URL fragment of the redirect (`FRONTEND_URL/#token=<jwt>`), never in the query string. (Supersedes the earlier cookie-session assumption.)
- A2. The stored copy is synced from Gmail on OAuth callback (initial sync of the most recent 50 messages), on Pub/Sub push notification (§4.6), and on demand via the list endpoint when `synced_at` for the account is older than 60 seconds. All incremental syncs use `historyId`. **No polling:** the Engine never runs a loop or timer that repeatedly asks Gmail for new messages. Gmail is read only on these bounded, event-driven or safety-net paths: OAuth callback, Pub/Sub push, a client's list call (on demand), the webhook's expired-history fallback, and the once-daily job in §4.7 (watch renewal, plus the fallback sync for accounts with no sync in the last 24 hours). Push notifications can be delayed or dropped, which is why the daily fallback exists.
- A3. The "four core endpoints" are OAuth callback, message list, message send, and mark-as-read. Mark-as-read is specified as both single and batch, and a Pub/Sub webhook receiver, an OAuth start route, and a scheduled watch renewal route (§4.7) support them, so this contract defines **eight routes** in total (§4.1–§4.7). BUILD_SEQUENCE unit 6 ("all four endpoints") means the four core endpoints, with mark-as-read counted once.
- A4. OAuth scope is `https://www.googleapis.com/auth/gmail.modify` (covers read, send, label changes) plus `openid email`.
- A5. Access and refresh tokens are both encrypted at rest with AES-256-GCM (random 12-byte IV, 16-byte tag, stored as `v1:<iv>:<tag>:<ciphertext>` text, authenticated with the user's `google_id` and the token kind), key from `ENCRYPTION_KEY`.
- A6. Default page size is 25, max 100.
- A7. A once-daily job (§4.7) renews the Gmail watch of every account whose watch expires within 24 hours (or was never registered). Accounts flagged `reauth_required` are skipped. The same job also catches up every account with no sync in the last 24 hours with a `history.list` fallback sync (§4.7).

**Out of scope for v1:** attachments, drafts, non-Gmail providers (the provider abstraction in BUILD_SEQUENCE unit 1 exists, but only Gmail is implemented), message deletion, search beyond `label` and `unread`.

## 2. Acceptance criteria

The project is complete when **all** of the following are true.

- [ ] **AC1 — Tests.** Unit and integration tests pass in CI. The Gmail API is mocked. All eight routes are covered, and **every typed error code in §4 has at least one test that triggers it and asserts the HTTP status and `error.code`**.
- [ ] **AC2 — Live end-to-end.** Against a real Gmail test account, a recorded run shows: OAuth consent → callback → initial sync; list returns synced messages; send delivers a message (including one reply that lands in the existing Gmail thread); single and batch mark-read remove `UNREAD` in Gmail and update the stored row.
- [ ] **AC3 — Deployed.** The Engine is reachable on a Vercel deployment URL, with all migrations from the schema session applied to the Supabase database, and the live run in AC2 was performed against that deployment.
- [ ] **AC4 — Static checks.** `tsc --noEmit` and `eslint` exit 0 in CI with zero errors.
- [ ] **AC5 — Contract fidelity.** Request and response shapes in code match §4 exactly (validated by schema tests), and the SQL schema matches §5.
- [ ] **AC6 — Sequencing honored.** The merge order in §6 was followed (verifiable from PR history).
- [ ] **AC7 — Build sequence.** Each unit in BUILD_SEQUENCE.md met its "Verified when" condition in order, and unit 7 (integration tests) passes with no skipped tests against live Supabase.

## 3. Conventions

### 3.1 Authentication
All client endpoints except the OAuth callback require `Authorization: Bearer <jwt>` (A1). Missing, malformed, expired or badly signed → `UNAUTHENTICATED` (401). CORS: the client-facing routes answer `OPTIONS` preflights with `204` and send `Access-Control-Allow-Origin` for the origin of `FRONTEND_URL` (never `*`), allowing the `Authorization` and `Content-Type` headers; the webhook sends no CORS headers. Two exceptions in the same spirit as the callback: the OAuth start route (§4.1) cannot require a token because it begins login, and the Pub/Sub webhook (§4.6) is called by Google and uses its own verification token.

### 3.2 Error envelope
Every non-2xx JSON response has this body, and no other shape:

```ts
type ErrorResponse = {
  error: {
    code: ErrorCode;        // stable string, see 3.3
    message: string;        // human-readable, not for programmatic use
    details?: Record<string, unknown>;
  };
};
```

### 3.3 Error codes

| Code | HTTP | Meaning |
|---|---|---|
| `UNAUTHENTICATED` | 401 | Missing or invalid Bearer JWT |
| `VALIDATION_FAILED` | 400 | Request body/query failed schema validation; `details.fields` lists problems |
| `CURSOR_INVALID` | 400 | Pagination cursor malformed or from a different filter set |
| `NOT_FOUND` | 404 | Message does not exist for this user |
| `METHOD_NOT_ALLOWED` | 405 | The route does not accept this HTTP method; the `Allow` header lists the accepted ones |
| `OAUTH_STATE_MISMATCH` | 400 | `state` missing, expired, or not a valid signed state issued by the start route |
| `OAUTH_CODE_INVALID` | 400 | Google rejected the authorization `code` |
| `OAUTH_SCOPE_DENIED` | 403 | User did not grant `gmail.modify` |
| `OAUTH_NO_REFRESH_TOKEN` | 400 | Google returned no refresh token (user must re-consent) |
| `WEBHOOK_UNAUTHENTICATED` | 401 | Pub/Sub push request lacks the correct verification token |
| `GMAIL_TOKEN_REVOKED` | 401 | Refresh token invalid or revoked; client must restart OAuth |
| `GMAIL_RATE_LIMITED` | 429 | Gmail returned 429/403 rate-limit; `details.retryAfterSeconds` set when known |
| `GMAIL_UPSTREAM_ERROR` | 502 | Gmail returned 5xx or an unexpected error |
| `CONFIG_ERROR` | 500 | The server is missing or has invalid configuration (an unset environment variable, a malformed `ENCRYPTION_KEY`). The message never names the setting; the detail is logged |
| `INTERNAL_ERROR` | 500 | Unhandled failure (no internals leaked) |

### 3.4 Formats
- IDs are Gmail IDs (opaque strings). Timestamps in JSON are ISO 8601 UTC strings. Header addresses are parsed into `{ name: string | null, email: string }`.

### 3.5 Shared types

```ts
type Address = { name: string | null; email: string };

type Message = {
  id: string;                  // Gmail message id
  threadId: string;
  historyId: string;
  from: Address | null;
  to: Address[];
  cc: Address[];
  bcc: Address[];
  subject: string | null;
  date: string | null;         // from Date header, ISO 8601
  messageIdHeader: string | null;
  inReplyTo: string | null;
  text: string | null;
  html: string | null;
  snippet: string;
  labelIds: string[];
  isRead: boolean;
  internalDate: string;        // ISO 8601
  sizeEstimate: number;
};
```

## 4. Endpoint contracts

### 4.1 OAuth start (supporting route)
`GET /api/v1/auth/google/start` — 302-redirects to Google's consent URL, with `state` set to a short-lived (10 minute) JWT signed with `JWT_SECRET`, and with `access_type=offline`, `prompt=consent`, scope per A4. `GET /api/v1/auth/google` is an alias with identical behavior. Non-GET requests get `METHOD_NOT_ALLOWED`; a configuration failure gets `CONFIG_ERROR` (500); no other typed errors beyond `INTERNAL_ERROR`. (Included because the callback's `state` check depends on it.)

### 4.2 OAuth callback
`GET /api/v1/auth/google/callback`

**Auth:** none (establishes the JWT).

**Request (query):**

```ts
type CallbackQuery = {
  code?: string;   // present on success
  state: string;
  error?: string;  // Google's error param, e.g. "access_denied"
};
```

**Behavior:** verify the signed `state` (signature and expiry); exchange `code`; confirm granted scopes include `gmail.modify`; upsert the user on `google_id` (Google's `sub`); store the encrypted access and refresh tokens (a missing refresh token never overwrites a stored one); run initial sync (A2); mint the JWT (A1); register the Gmail watch (§4.6).

**Success:** `302` redirect to `FRONTEND_URL/#token=<jwt>`. No JSON body, no cookie.

**Errors** (JSON `ErrorResponse`, no redirect):

| Code | HTTP | Trigger |
|---|---|---|
| `OAUTH_STATE_MISMATCH` | 400 | `state` missing/mismatched |
| `OAUTH_CODE_INVALID` | 400 | Token exchange rejected |
| `OAUTH_SCOPE_DENIED` | 403 | `error=access_denied` or `gmail.modify` not in granted scopes |
| `OAUTH_NO_REFRESH_TOKEN` | 400 | Token response lacks `refresh_token` and none stored for this user |
| `GMAIL_UPSTREAM_ERROR` | 502 | Google token or initial-sync call failed with 5xx |
| `INTERNAL_ERROR` | 500 | Unhandled |

### 4.3 Message list
`GET /api/v1/messages`

**Auth:** Bearer JWT.

**Request (query):**

```ts
type ListQuery = {
  limit?: number;     // 1..100, default 25
  cursor?: string;    // opaque, from previous nextCursor
  label?: string;     // Gmail label id, e.g. "INBOX"
  unread?: boolean;   // "true" | "false"
};
```

**Response `200`:**

```ts
type ListResponse = {
  messages: Message[];       // ordered by internalDate desc, then id desc
  nextCursor: string | null; // null when no more pages
};
```

The cursor encodes `(internalDate, id)` of the last item plus a hash of the active filters.

**Errors:**

| Code | HTTP | Trigger |
|---|---|---|
| `UNAUTHENTICATED` | 401 | Missing/invalid Bearer JWT |
| `VALIDATION_FAILED` | 400 | `limit` out of range, `unread` not boolean |
| `CURSOR_INVALID` | 400 | Cursor undecodable or filter hash mismatch |
| `GMAIL_TOKEN_REVOKED` | 401 | On-demand sync (A2) found the token revoked |
| `GMAIL_RATE_LIMITED` | 429 | On-demand sync rate-limited and no fresh stored copy is usable |
| `GMAIL_UPSTREAM_ERROR` | 502 | On-demand sync failed upstream |
| `INTERNAL_ERROR` | 500 | Unhandled |

If on-demand sync fails but a stored copy exists, the Engine serves the stored copy with `200` (stale reads are allowed); the error codes above apply only when no stored copy can satisfy the request.

### 4.4 Message send
`POST /api/v1/messages/send` — `Content-Type: application/json`

**Auth:** Bearer JWT.

**Request:**

```ts
type SendRequest = {
  to: string[];            // 1..50 email addresses
  cc?: string[];
  bcc?: string[];
  subject: string;         // 1..998 chars, no CR/LF
  text?: string;
  html?: string;           // at least one of text / html required
  threadId?: string;       // reply into an existing Gmail thread
  inReplyTo?: string;      // Message-ID header value of the parent; requires threadId
};
```

**Behavior:** build an RFC 5322 MIME message (multipart/alternative when both bodies given); when `inReplyTo` is set add `In-Reply-To` and `References`; call `users.messages.send` with base64url `raw` and optional `threadId`; fetch the sent message (`format=full`), store it, return it.

**Response `201`:** `{ message: Message }`

**Errors:**

| Code | HTTP | Trigger |
|---|---|---|
| `UNAUTHENTICATED` | 401 | Missing/invalid Bearer JWT |
| `VALIDATION_FAILED` | 400 | Empty `to`, invalid email, neither `text` nor `html`, header injection chars in `subject`, `inReplyTo` without `threadId` |
| `NOT_FOUND` | 404 | `threadId` not found in Gmail for this account |
| `GMAIL_TOKEN_REVOKED` | 401 | Token revoked |
| `GMAIL_RATE_LIMITED` | 429 | Gmail rate limit / daily sending quota |
| `GMAIL_UPSTREAM_ERROR` | 502 | Gmail 5xx or unexpected |
| `INTERNAL_ERROR` | 500 | Unhandled |

Send is **not** idempotent; clients must not blindly retry after `GMAIL_UPSTREAM_ERROR`. If Gmail accepts the message but reading it back fails, the response is `GMAIL_UPSTREAM_ERROR` with a message saying the message was already sent; nothing is stored then, and the next Pub/Sub delta (§4.6) stores it. Gmail answers 404, or 400 for a malformed id, when `threadId` is not in the mailbox; both are reported as `NOT_FOUND`.

### 4.5 Mark as read

#### 4.5.1 Single
`POST /api/v1/messages/:id/read` — no body.

**Behavior:** `users.messages.modify` with `removeLabelIds: ["UNREAD"]`; update stored `label_ids` and `is_read`. Idempotent: marking an already-read message succeeds.

**Response `200`:** `{ message: Message }`

**Errors:**

| Code | HTTP | Trigger |
|---|---|---|
| `UNAUTHENTICATED` | 401 | Missing/invalid Bearer JWT |
| `NOT_FOUND` | 404 | No stored message with this id for this user, or Gmail returns 404 |
| `GMAIL_TOKEN_REVOKED` | 401 | Token revoked |
| `GMAIL_RATE_LIMITED` | 429 | Gmail rate limit |
| `GMAIL_UPSTREAM_ERROR` | 502 | Gmail 5xx or unexpected |
| `INTERNAL_ERROR` | 500 | Unhandled |

#### 4.5.2 Batch
`POST /api/v1/messages/read`

**Request:**

```ts
type BatchReadRequest = { ids: string[] };   // 1..100 unique ids
```

**Behavior:** `users.messages.batchModify` with `removeLabelIds: ["UNREAD"]`; update stored rows for ids that exist. Ids not stored for this user are reported per-id, not failed globally. So is an id that is stored but no longer exists in Gmail (Gmail answers 404 for it): the Engine retries the remaining ids one at a time, marks the missing id `ok: false` with `NOT_FOUND`, and still returns `200`. (A single-id batch whose one message is gone in Gmail is also reported per-id, not as a request error.)

**Response `200`:**

```ts
type BatchReadResponse = {
  results: Array<
    | { id: string; ok: true }
    | { id: string; ok: false; error: { code: "NOT_FOUND"; message: string } }
  >;
};
```

**Errors (whole request):**

| Code | HTTP | Trigger |
|---|---|---|
| `UNAUTHENTICATED` | 401 | Missing/invalid Bearer JWT |
| `VALIDATION_FAILED` | 400 | `ids` empty, >100, duplicates, or non-strings |
| `GMAIL_TOKEN_REVOKED` | 401 | Token revoked |
| `GMAIL_RATE_LIMITED` | 429 | Gmail rate limit |
| `GMAIL_UPSTREAM_ERROR` | 502 | Gmail 5xx or unexpected (no stored rows are changed) |
| `INTERNAL_ERROR` | 500 | Unhandled |

If every id is unknown, or gone from Gmail, the response is still `200` with all results `ok: false`. The stored row of an id that Gmail no longer has is left untouched (the Engine does not delete on a read-state request).

#### 4.5.3 Mark as unread
The inverse of 4.5.1 and 4.5.2, with identical requests, responses and errors:

- `POST /api/v1/messages/:id/unread` — no body. `users.messages.modify` with `addLabelIds: ["UNREAD"]`; update stored `label_ids` and `is_read`. Response `200 { message: Message }`. Idempotent.
- `POST /api/v1/messages/unread` — body `{ ids: string[] }` (1..100 unique ids); `users.messages.batchModify` with `addLabelIds: ["UNREAD"]`. Response `200 { results: [...] }` exactly as 4.5.2, including per-id `NOT_FOUND` for ids that are unknown or gone from Gmail.

### 4.6 Pub/Sub webhook receiver
`POST /webhook/gmail` (outside `/api/v1`; implemented in `api/webhook/gmail.ts` with a `vercel.json` rewrite from `/webhook/gmail`)

**Auth:** not the Bearer JWT. The Pub/Sub push subscription's endpoint URL carries `?token=<GOOGLE_PUBSUB_VERIFICATION_TOKEN>`; the Engine compares it to `GOOGLE_PUBSUB_VERIFICATION_TOKEN` in constant time and rejects any mismatch or missing token.

**Prerequisites (one-time, outside the code):** the Pub/Sub topic named by `GOOGLE_PUBSUB_TOPIC` must already exist in the same Google Cloud project as the OAuth client, and `gmail-api-push@system.gserviceaccount.com` must be granted `publish` on it, otherwise `users.watch` fails. The push subscription's endpoint is `/webhook/gmail?token=<GOOGLE_PUBSUB_VERIFICATION_TOKEN>`.

**Setup:** on OAuth callback (§4.2) the Engine calls `users.watch` for the account with topic `GOOGLE_PUBSUB_TOPIC`, and stores the returned `historyId` and `expiration`. `expiration` is a string of epoch milliseconds, converted to `timestamptz` for `watch_expiry`. A watch expiring within 24 hours is also renewed opportunistically on the next sync for that account. (Gmail stops notifying a mailbox whose watch is not renewed at least every 7 days, and recommends renewing daily. Renewal and the fallback sync are handled by the daily job in §4.7.) A successful `watch` call immediately sends one notification to the topic, so the handler must treat a notification with no new changes as a normal no-op.

**Request (Pub/Sub push envelope):**

```ts
type PubSubPush = {
  message: {
    data: string;        // base64url of JSON: { emailAddress: string; historyId: string }
    messageId: string;
    publishTime: string;
  };
  subscription: string;
};
```

**Behavior:** decode `data`; find the account by `emailAddress`; call `users.history.list` with `startHistoryId` = the account's stored `history_id`, following `nextPageToken` until it is absent (up to 500 records per page); use the `messagesAdded`, `labelsAdded`, `labelsRemoved` and `messagesDeleted` fields (history records carry only `id` and `threadId`, so fetch each added or changed message with `format=full`) and upsert, apply label changes, and remove permanently deleted messages (a trashed message arrives as a `TRASH` label addition, not a deletion); set the account's `history_id` to the notification's `historyId`, or to the final page's `historyId` if that is larger (a cursor never moves backwards). A notification whose `historyId` is not newer than the stored `history_id` (a duplicate, an out-of-order one, or the notification the watch itself sends) is skipped without calling Gmail. An account with no stored `history_id` gets a fresh 50-message sync. **The acknowledgement comes first:** the handler verifies the token, answers `200` immediately, and does all of the above afterwards (on Vercel the function must be kept alive for it, e.g. with `waitUntil`). If Gmail answers 404 for the start history ID (history expired), fall back to a fresh 50-message sync. Processing is idempotent, since Pub/Sub delivers at least once. Gmail drops notifications above one per second per mailbox, so a later notification's `historyId` always covers earlier gaps; never rely on one notification per change.

**Response `200`:** no body (any 2xx acknowledges the Pub/Sub message), sent before any processing. An `emailAddress` with no matching account, or an envelope or decoded `data` that is malformed, is also acknowledged with `200` and logged: Pub/Sub redelivers every non-2xx response, so rejecting a message that can never succeed would make it retry repeatedly.

**Errors:**

| Code | HTTP | Trigger |
|---|---|---|
| `WEBHOOK_UNAUTHENTICATED` | 401 | Missing or incorrect verification token |
| `INTERNAL_ERROR` | 500 | The handler itself failed before it could acknowledge |

Because the acknowledgement precedes processing, a failure while fetching the delta (Gmail 429 or 5xx, revoked token, store error) is logged and **cannot** cause a Pub/Sub retry, and no `GMAIL_*` code is returned. A revoked token additionally sets `reauth_required`. Nothing is lost: `history_id` only advances after a successful sync, so the next notification (or the daily fallback sync, §4.7) covers the same delta.

### 4.7 Daily watch renewal job
`GET /api/cron/renew-watch` (outside `/api/v1`; implemented in `api/cron/renew-watch.ts`, triggered once per day at 06:00 UTC (`0 6 * * *`) by the `crons` entry in `vercel.json`, which is not client-facing). Vercel Cron issues `GET`; `POST` is accepted too so the job can be run by hand.

**Auth:** `Authorization: Bearer <CRON_SECRET>` (Vercel Cron sends it automatically when the `CRON_SECRET` environment variable is set), compared in constant time. Not the user JWT. If `CRON_SECRET` is unset every call is rejected.

**Behavior:** select accounts without `reauth_required` whose `watch_expiry` is null (the watch was never registered, e.g. it failed at sign-in) or earlier than now + 24 hours. For each, call `users.watch` with `GOOGLE_PUBSUB_TOPIC` and store the new `watch_expiry` from the response's `expiration`. The `historyId` in the watch response is ignored, and the stored `history_id` is not overwritten, so no changes are skipped. Gmail's watch response carries no resource id, so none is stored. A `GMAIL_TOKEN_REVOKED` result for one account sets `reauth_required = true` for it and processing continues with the next account. Any other per-account failure is logged and does not stop the run. Each account is handled once per run, and the watch pass never lists or fetches messages.

**Fallback sync (A7):** after the watch pass, select accounts without `reauth_required` whose `last_synced_at` is null or older than 24 hours. For each, apply the `history.list` delta since its stored `history_id` (the same incremental sync as §4.6: upsert new and changed messages, delete removed ones, never move the cursor backwards, update `last_synced_at`). An account with no `history_id` gets the 50-message initial sync, and an expired history cursor falls back to a fresh 50-message sync. This is one bounded `history.list` per stale account per day, never a loop. A `GMAIL_TOKEN_REVOKED` result sets `reauth_required = true` and counts toward `reauthRequired`; any other per-account failure is logged and counted in `staleFailed`; neither stops the run.

**Response `200`:**

```ts
type RenewWatchResponse = {
  accounts: number;       // accounts whose watch was due
  watchRenewed: number;
  reauthRequired: number; // accounts newly flagged this run (watch pass and fallback sync together)
  failed: number;         // other per-account failures
  staleAccounts: number;  // accounts with no sync in the last 24 hours (A7)
  staleSynced: number;    // of those, caught up successfully
  staleFailed: number;    // of those, failed for a reason other than a revoked token
};
```

**Errors:**

| Code | HTTP | Trigger |
|---|---|---|
| `UNAUTHENTICATED` | 401 | Missing or incorrect `CRON_SECRET` |
| `METHOD_NOT_ALLOWED` | 405 | Method other than `GET` or `POST` |
| `INTERNAL_ERROR` | 500 | Unhandled failure outside per-account processing |

## 5. Data model — stored message

Table `messages`. One row per Gmail message per user. Source paths refer to the Gmail API `users.messages.get` response with `format=full`.

| Column | Postgres type | Null | Source in Gmail response | Notes |
|---|---|---|---|---|
| `id` | `bigserial` PK | no | — (internal) | |
| `user_id` | `uuid` FK → `users.id` | no | — (internal) | Row ownership; all queries filter on it |
| `gmail_id` | `text` | no | `id` | `UNIQUE (user_id, gmail_id)` |
| `thread_id` | `text` | no | `threadId` | |
| `history_id` | `text` | no | `historyId` | Stored as text (uint64) |
| `from_name` | `text` | yes | `payload.headers[name="From"]` | Parsed display name |
| `from_address` | `text` | yes | `payload.headers[name="From"]` | Parsed address |
| `to_address` | `jsonb` | no | `payload.headers[name="To"]` | `Address[]`, default `[]` (JSON array, so multiple recipients keep their display names) |
| `cc` | `jsonb` | no | `payload.headers[name="Cc"]` | `Address[]`, default `[]` |
| `bcc` | `jsonb` | no | `payload.headers[name="Bcc"]` | `Address[]`; usually present only on sent mail |
| `subject` | `text` | yes | `payload.headers[name="Subject"]` | RFC 2047 decoded |
| `date_header` | `timestamptz` | yes | `payload.headers[name="Date"]` | Null if unparseable |
| `message_id_header` | `text` | yes | `payload.headers[name="Message-ID"]` (case-insensitive) | Includes angle brackets |
| `in_reply_to` | `text` | yes | `payload.headers[name="In-Reply-To"]` | |
| `body_plain` | `text` | yes | First `text/plain` part under `payload` (recursive through `parts[]`), `body.data` base64url-decoded as UTF-8 | |
| `body_html` | `text` | yes | First `text/html` part, decoded the same way | Stored raw; never rendered unsanitized by the Engine |
| `snippet` | `text` | no | `snippet` | Default `''` |
| `label_ids` | `text[]` | no | `labelIds` | Default `{}` |
| `is_read` | `boolean` | no | Derived: `NOT ('UNREAD' = ANY(labelIds))` | Must stay consistent with `label_ids` |
| `is_starred` | `boolean` | no | Derived: `'STARRED' = ANY(labelIds)` | Must stay consistent with `label_ids`; default `false` |
| `internal_date` | `timestamptz` | no | `internalDate` (ms since epoch string → `to_timestamp(ms/1000)`) | Sort key |
| `size_estimate` | `integer` | no | `sizeEstimate` | |
| `synced_at` | `timestamptz` | no | — (set to `now()` on upsert) | |

The initial sync upserts with conflict target `(user_id, gmail_id)` (Gmail ids are unique only within one mailbox, so `gmail_id` alone would let two users overwrite each other's rows). Header lookups are case-insensitive, and when a message has no `parts[]` the body comes from `payload.body.data` according to the payload's `mimeType`.

Required indexes: `UNIQUE (user_id, gmail_id)`; `(user_id, internal_date DESC, gmail_id DESC)` for list paging; partial `(user_id, internal_date DESC) WHERE NOT is_read` for the unread filter; GIN on `label_ids`.

Account state lives on the `users` table (columns defined by the schema session, constrained by this contract): `id uuid` PK, `google_id text` UNIQUE NOT NULL (Google's `sub`; the upsert conflict target), `email text`, `access_token_encrypted text`, `refresh_token_encrypted text` (both `v1:...` ciphertext, never plaintext, and `text` rather than `bytea` to avoid bytea transport quirks through supabase-js), `token_expiry timestamptz`, `history_id text`, `watch_expiry timestamptz`, `reauth_required boolean` NOT NULL default false (set when Gmail reports the refresh token revoked; cleared when the user completes OAuth again), `last_synced_at timestamptz`, `created_at`, `updated_at`. There is no separate accounts table. `watch_expiry` comes from the `watch` response's `expiration` (epoch milliseconds) and `history_id` from its `historyId`; Gmail returns no watch resource id, so none is stored.

API ↔ column mapping: `Message.id` = `gmail_id`; `from` = (`from_name`, `from_address`); `to` = `to_address`; `date` = `date_header`; `messageIdHeader` = `message_id_header`; `text`/`html` = `body_plain`/`body_html`; `isRead` = `is_read`; `isStarred` = `is_starred`; timestamps serialized as ISO 8601 UTC.

## 6. Two-session build and sequencing rule

**Session A — server logic** (branch `main`; owns `src/` and `api/`, including `src/db/` and `src/types/`). Route handlers, Gmail client wrapper, MIME builder, sync logic, validation, error mapping, and the full test suite (AC1, AC4). Tests run against a mocked Gmail client and an in-memory or fake store behind a repository interface; Session A does not require a real database.

**Session B — schema** (branch `schema`; owns `migrations/` and `types/` at the repo root, and never writes to `src/db/`). Raw SQL migrations in `migrations/` implementing §5 exactly (tables, constraints, indexes), plus any seed or rollback scripts, and database row types in `types/` generated from or matching those migrations. Session A defines its own types in `src/types/` and does not import from `types/` before B has merged.

**The rule: server logic ships and its tests pass before the schema is reviewed or merged.**

1. Session A opens its PR first. CI must be green: all tests (AC1) and `tsc` + `eslint` (AC4).
2. Session B may draft migrations in parallel, but its PR stays **draft, unreviewed, and unmerged** until Session A's PR is merged with tests passing.
3. Session B's schema is derived from §5. If implementing A reveals a needed change to the model, amend this contract in A's PR; B then follows the amended §5. B must not change §5 itself.
4. After B merges, run migrations against Supabase, deploy to Vercel, then perform the live end-to-end run (AC2, AC3).

Merge order: **A → B → migrate and deploy → live E2E.**

**Relationship to BUILD_SEQUENCE.md.** Units 1–6 are Session A work and are verified against mocks and the fake store (so "stored" in units 2 and 3 means stored in the repository interface's fake implementation until B merges). Unit 7 (integration tests against live Supabase) runs only after Session B has merged and its migrations are applied, as part of the live E2E step above.

## 7. Environment variables (required by the Engine)

These match `.env.example`; `.env` is local and git-ignored.

| Variable | Purpose |
|---|---|
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Google OAuth client |
| `GOOGLE_REDIRECT_URI` | OAuth callback URL (local: `http://localhost:3000/api/v1/auth/google/callback`) |
| `GOOGLE_PUBSUB_TOPIC` | Topic for `users.watch` (`projects/<id>/topics/<name>`) |
| `GOOGLE_PUBSUB_VERIFICATION_TOKEN` | Shared secret checked on webhook pushes (§4.6) |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | Database access; the service-role key bypasses row-level security, so every query must filter by `user_id` |
| `JWT_SECRET` | Signs the Bearer JWT and the OAuth `state` JWT (A1) |
| `ENCRYPTION_KEY` | Encrypts access and refresh tokens at rest (A5); base64 of exactly 32 random bytes (e.g. `openssl rand -base64 32`) |
| `FRONTEND_URL` | Post-login redirect target (local: `http://localhost:3001`) |
| `CRON_SECRET` | Bearer secret that authorizes the daily watch renewal job (§4.7); set it in Vercel so Vercel Cron sends it |
