# VibeMail Engine — CONTRACT

Status: draft v1.3 (amended to align with BUILD_SEQUENCE.md, .env.example and CLAUDE.md: Bearer JWT auth, webhook at `/webhook/gmail`, session branch ownership, Pub/Sub webhook in scope, 50-message initial sync, Supabase as the database, `/api/v1` route prefix, Vercel functions, env var names, webhook verification token). Any change to sections 3–6 requires an amendment to this file in the same PR.

## 1. Purpose, scope, assumptions

The VibeMail Engine is a Next.js (TypeScript) backend, deployed on Vercel, with Postgres on Supabase. It connects a user's Gmail account via Google OAuth, keeps a stored copy of their messages, and lets a client list messages, send messages, and mark messages read.

**Stack:** TypeScript Vercel API functions (`api/**`), with logic in `src/`; Supabase Postgres (accessed through `@supabase/supabase-js` with the service-role key) with raw SQL migrations; Gmail API v1.

**Assumptions (not confirmed by the owner; change here first if wrong):**

- A1. After the OAuth callback the client authenticates with a JWT Bearer token (`Authorization: Bearer <jwt>`): HS256, signed with `JWT_SECRET`, claims `sub` (user id), `iat`, `exp` (7 days). Gmail tokens never leave the server. The callback hands the JWT to the frontend in the URL fragment of the redirect (`FRONTEND_URL/#token=<jwt>`), never in the query string. (Supersedes the earlier cookie-session assumption.)
- A2. The stored copy is synced from Gmail on OAuth callback (initial sync of the most recent 50 messages), on Pub/Sub push notification (§4.6), and on demand via the list endpoint when `synced_at` for the account is older than 60 seconds. All incremental syncs use `historyId`. **No polling:** the Engine never runs a timer, cron or loop that asks Gmail for new messages. Only the three request-triggered paths above may fetch from Gmail (the on-demand path fires only when a client calls list, and the webhook falls back to a fresh 50-message sync only when Gmail reports the history ID expired).
- A3. The "four core endpoints" are OAuth callback, message list, message send, and mark-as-read. Mark-as-read is specified as both single and batch, and a Pub/Sub webhook receiver and OAuth start route support them, so this contract defines **seven routes** in total (§4.1–§4.6). BUILD_SEQUENCE unit 6 ("all four endpoints") means the four core endpoints, with mark-as-read counted once.
- A4. OAuth scope is `https://www.googleapis.com/auth/gmail.modify` (covers read, send, label changes) plus `openid email`.
- A5. Refresh tokens are encrypted at rest (AES-256-GCM, key from `ENCRYPTION_KEY`).
- A6. Default page size is 25, max 100.

**Out of scope for v1:** attachments, drafts, non-Gmail providers (the provider abstraction in BUILD_SEQUENCE unit 1 exists, but only Gmail is implemented), message deletion, search beyond `label` and `unread`.

## 2. Acceptance criteria

The project is complete when **all** of the following are true.

- [ ] **AC1 — Tests.** Unit and integration tests pass in CI. The Gmail API is mocked. All seven routes are covered, and **every typed error code in §4 has at least one test that triggers it and asserts the HTTP status and `error.code`**.
- [ ] **AC2 — Live end-to-end.** Against a real Gmail test account, a recorded run shows: OAuth consent → callback → initial sync; list returns synced messages; send delivers a message (including one reply that lands in the existing Gmail thread); single and batch mark-read remove `UNREAD` in Gmail and update the stored row.
- [ ] **AC3 — Deployed.** The Engine is reachable on a Vercel deployment URL, with all migrations from the schema session applied to the Supabase database, and the live run in AC2 was performed against that deployment.
- [ ] **AC4 — Static checks.** `tsc --noEmit` and `eslint` exit 0 in CI with zero errors.
- [ ] **AC5 — Contract fidelity.** Request and response shapes in code match §4 exactly (validated by schema tests), and the SQL schema matches §5.
- [ ] **AC6 — Sequencing honored.** The merge order in §6 was followed (verifiable from PR history).
- [ ] **AC7 — Build sequence.** Each unit in BUILD_SEQUENCE.md met its "Verified when" condition in order, and unit 7 (integration tests) passes with no skipped tests against live Supabase.

## 3. Conventions

### 3.1 Authentication
All client endpoints except the OAuth callback require `Authorization: Bearer <jwt>` (A1). Missing, malformed, expired or badly signed → `UNAUTHENTICATED` (401). Two exceptions in the same spirit as the callback: the OAuth start route (§4.1) cannot require a token because it begins login, and the Pub/Sub webhook (§4.6) is called by Google and uses its own verification token.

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
| `OAUTH_STATE_MISMATCH` | 400 | `state` missing, expired, or not a valid signed state issued by the start route |
| `OAUTH_CODE_INVALID` | 400 | Google rejected the authorization `code` |
| `OAUTH_SCOPE_DENIED` | 403 | User did not grant `gmail.modify` |
| `OAUTH_NO_REFRESH_TOKEN` | 400 | Google returned no refresh token (user must re-consent) |
| `WEBHOOK_UNAUTHENTICATED` | 401 | Pub/Sub push request lacks the correct verification token |
| `WEBHOOK_PAYLOAD_INVALID` | 400 | Pub/Sub envelope or its decoded `data` is malformed |
| `GMAIL_TOKEN_REVOKED` | 401 | Refresh token invalid or revoked; client must restart OAuth |
| `GMAIL_RATE_LIMITED` | 429 | Gmail returned 429/403 rate-limit; `details.retryAfterSeconds` set when known |
| `GMAIL_UPSTREAM_ERROR` | 502 | Gmail returned 5xx or an unexpected error |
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
`GET /api/v1/auth/google/start` — 302-redirects to Google's consent URL, with `state` set to a short-lived (10 minute) JWT signed with `JWT_SECRET`, and with `access_type=offline`, `prompt=consent`, scope per A4. No typed errors beyond `INTERNAL_ERROR`. (Included because the callback's `state` check depends on it.)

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

**Behavior:** verify the signed `state` (signature and expiry); exchange `code`; confirm granted scopes include `gmail.modify`; upsert user by Google `sub`; store encrypted refresh token; run initial sync (A2); mint the JWT (A1); register the Gmail watch (§4.6).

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

Send is **not** idempotent; clients must not blindly retry after `GMAIL_UPSTREAM_ERROR`.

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

**Behavior:** `users.messages.batchModify` with `removeLabelIds: ["UNREAD"]`; update stored rows for ids that exist. Ids not stored for this user are reported per-id, not failed globally.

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

If every id is unknown, the response is still `200` with all results `ok: false`.

### 4.6 Pub/Sub webhook receiver
`POST /webhook/gmail` (outside `/api/v1`; implemented in `api/webhook/gmail.ts` with a `vercel.json` rewrite from `/webhook/gmail`)

**Auth:** not the Bearer JWT. The Pub/Sub push subscription's endpoint URL carries `?token=<GOOGLE_PUBSUB_VERIFICATION_TOKEN>`; the Engine compares it to `GOOGLE_PUBSUB_VERIFICATION_TOKEN` in constant time and rejects any mismatch or missing token.

**Setup:** on OAuth callback (§4.2) the Engine calls `users.watch` for the account with topic `GOOGLE_PUBSUB_TOPIC`, and stores the returned `historyId` and `expiration`. A watch expiring within 24 hours is renewed on the next sync for that account.

**Request (Pub/Sub push envelope):**

```ts
type PubSubPush = {
  message: {
    data: string;        // base64 of JSON: { emailAddress: string; historyId: string }
    messageId: string;
    publishTime: string;
  };
  subscription: string;
};
```

**Behavior:** decode `data`; find the account by `emailAddress`; call `users.history.list` with `startHistoryId` = the account's stored `history_id`; fetch (`format=full`) and upsert added/changed messages, apply label changes, remove deleted messages; set the account's `history_id` to the response's `historyId`. If Gmail answers 404 for the start history ID (history expired), fall back to a fresh 50-message sync. Processing is idempotent, since Pub/Sub delivers at least once.

**Response `204`:** no body. An `emailAddress` with no matching account is acknowledged with `204` (nothing to do, and a retry would not help).

**Errors:**

| Code | HTTP | Trigger |
|---|---|---|
| `WEBHOOK_UNAUTHENTICATED` | 401 | Missing or incorrect verification token |
| `WEBHOOK_PAYLOAD_INVALID` | 400 | Envelope or decoded `data` malformed |
| `GMAIL_TOKEN_REVOKED` | 401 | Token revoked while fetching the delta |
| `GMAIL_RATE_LIMITED` | 429 | Gmail rate limit (Pub/Sub will retry) |
| `GMAIL_UPSTREAM_ERROR` | 502 | Gmail 5xx or unexpected (Pub/Sub will retry) |
| `INTERNAL_ERROR` | 500 | Unhandled |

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
| `from_email` | `text` | yes | `payload.headers[name="From"]` | Parsed address |
| `to` | `jsonb` | no | `payload.headers[name="To"]` | `Address[]`, default `[]` |
| `cc` | `jsonb` | no | `payload.headers[name="Cc"]` | `Address[]`, default `[]` |
| `bcc` | `jsonb` | no | `payload.headers[name="Bcc"]` | `Address[]`; usually present only on sent mail |
| `subject` | `text` | yes | `payload.headers[name="Subject"]` | RFC 2047 decoded |
| `date_header` | `timestamptz` | yes | `payload.headers[name="Date"]` | Null if unparseable |
| `message_id_header` | `text` | yes | `payload.headers[name="Message-ID"]` (case-insensitive) | Includes angle brackets |
| `in_reply_to` | `text` | yes | `payload.headers[name="In-Reply-To"]` | |
| `body_text` | `text` | yes | First `text/plain` part under `payload` (recursive through `parts[]`), `body.data` base64url-decoded as UTF-8 | |
| `body_html` | `text` | yes | First `text/html` part, decoded the same way | Stored raw; never rendered unsanitized by the Engine |
| `snippet` | `text` | no | `snippet` | Default `''` |
| `label_ids` | `text[]` | no | `labelIds` | Default `{}` |
| `is_read` | `boolean` | no | Derived: `NOT ('UNREAD' = ANY(labelIds))` | Must stay consistent with `label_ids` |
| `internal_date` | `timestamptz` | no | `internalDate` (ms since epoch string → `to_timestamp(ms/1000)`) | Sort key |
| `size_estimate` | `integer` | no | `sizeEstimate` | |
| `synced_at` | `timestamptz` | no | — (set to `now()` on upsert) | |

Required indexes: `UNIQUE (user_id, gmail_id)`; `(user_id, internal_date DESC, gmail_id DESC)` for list paging; partial `(user_id, internal_date DESC) WHERE NOT is_read` for the unread filter; GIN on `label_ids`.

Supporting tables (columns defined by the schema session, constrained by this contract): `users` (`id uuid`, `google_sub text UNIQUE`, `email text`, `created_at`), `gmail_accounts` or equivalent holding `refresh_token_encrypted bytea`, `history_id`, `last_synced_at`, `watch_expiration timestamptz`.

API ↔ column mapping: `Message.id` = `gmail_id`; `from` = (`from_name`, `from_email`); `date` = `date_header`; `messageIdHeader` = `message_id_header`; `text`/`html` = `body_text`/`body_html`; `isRead` = `is_read`; timestamps serialized as ISO 8601 UTC.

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
| `ENCRYPTION_KEY` | Encrypts refresh tokens at rest (A5) |
| `FRONTEND_URL` | Post-login redirect target (local: `http://localhost:3001`) |
