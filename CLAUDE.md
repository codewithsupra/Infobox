# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this project is

A data liberation sync engine. It extracts a user's Gmail data through OAuth2 into Supabase and exposes it through a REST API at `/api/v1`, deployed as Vercel serverless functions.

## Stack

- Node 22 (Vercel no longer accepts Node 20 for new deployments)
- TypeScript, strict mode
- `googleapis` (Gmail API and the OAuth2 client)
- Supabase JS client (`@supabase/supabase-js`)
- Jest with supertest
- Vercel

TypeScript is pinned to 6.x: TypeScript 7 breaks `ts-jest` and `ts-node` (peer-dependency conflict). Do not upgrade it, and do not use `--force` or `--legacy-peer-deps` to get around it. `tsconfig.json` has no `rootDir` on purpose, because it includes both `src/` and `api/`.

## State of the repo

Units 1 (provider interface, `src/types/provider.ts`), 2 (Gmail OAuth layer, `src/providers/gmail/`, `src/db/`) 3 (initial sync, `src/sync/`, Gmail reader and normaliser) 4 (Pub/Sub webhook receiver, `src/webhook/gmail.ts`, Gmail history reader) 5 (send layer, `src/send/index.ts`, MIME builder) 6 (Vercel entry points: `api/`, route logic in `src/routes/`, JWT in `src/middleware/auth.ts`, envelope in `src/http/envelope.ts`) and the watch renewal cron (`src/cron/renewWatch.ts`, `api/cron/renew-watch.ts`) are built; later units are not. The spec files are the source of truth, so read them before writing code:

- `CONTRACT.md`: acceptance criteria, the route contracts (request, response, typed errors), the stored-message data model with each field's Gmail source, env vars, and the two-session sequencing rule. Any change to its sections 3–6 must amend the file in the same PR.
- `BUILD_SEQUENCE.md`: seven units built strictly in order, each with a "Verified when" condition that must hold before starting the next.

## Commands

- `npm test`: the unit project, then the integration project, each in its own in-band Jest process (together in one process they exhaust the default heap). `npm run test:unit` runs `tests/unit/**/*.test.ts` (fakes, no network). `npm run test:integration` runs `tests/integration/**/*.int.test.ts` against a **live** Supabase (SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY from `.env` or the environment); Supabase is never mocked there, only Gmail/Google. The integration project's global setup fails the whole run (never skips) when the database is unreachable or its tables do not match CONTRACT.md §5. Every row a run creates is tagged and deleted afterwards.
- Local database for the integration suite: `eval "$(npm run -s stack:up)"` starts Postgres + PostgREST in Docker from `tests/integration/local-stack/schema.sql` (a throwaway copy of §5; the schema session's `migrations/` remain the source of truth) and exports the two variables; `npm run stack:down` removes it. Single file: `npx jest tests/unit/gmail-auth.test.ts`; single test: `npx jest -t "<name>"`.
- `npm run lint`: ESLint (typescript-eslint; `no-explicit-any` is an error).
- `npm run typecheck`: `tsc --noEmit`. `npm run build`: `tsc` (emits to the gitignored `dist/`).
- `.env` is local and git-ignored. `.env.example` is the committed template, and CONTRACT.md §7 documents each variable.
- After each build unit run `/verify-unit`, then commit and push.

## The two-session architecture

| Session | Branch | Owns |
|---|---|---|
| Server logic | `main` | `src/` and `api/` |
| Schema | `schema` | `migrations/` and `types/` |

**Sequencing rule:** the schema session cannot be merged until the server logic tests pass. Merge order is server logic, then schema, then migrate and deploy, then live end-to-end. Units 1–6 of `BUILD_SEQUENCE.md` are verified against mocks and a fake store behind a repository interface. Unit 7 (integration tests against live Supabase) runs only after the schema has merged.

## Architecture (as specified in CONTRACT.md)

Vercel API functions live in `api/`, with logic in `src/`. Supabase is accessed with the service-role key, which bypasses row-level security, so every query must filter by `user_id`.

Gmail is the only provider implemented, but it sits behind a provider interface (`src/providers/`, build unit 1). List reads come from the stored copy, which is synced from Gmail on OAuth callback (50 messages), on Pub/Sub push (delta via `users.history.list`), and on demand when the account's `synced_at` is over 60 seconds old.

## Never do

- Never use `any` as a TypeScript type.
- Never poll the Gmail API for new messages. Use Pub/Sub push webhooks. The only scheduled Gmail calls allowed are the once-daily watch renewal job in CONTRACT.md §4.7 (a fallback sync for accounts with no recent sync is planned for it), because Pub/Sub notifications can be delayed or dropped.
- Never store OAuth tokens in plaintext.
- Never make Gmail API calls without the `googleapis` OAuth2 client, which handles token refresh automatically.
- Never write to `src/db/` from the schema session.
- Never merge the schema session before `npm test` exits 0.
- Never hardcode credentials.

## Coding conventions

- All errors use the CONTRACT.md error envelope: `{ error: { code, message, details? } }`, with stable codes from the §3.3 table. Every code used in an endpoint must be listed there, and each needs a test.
- Cursor-based pagination on all list endpoints.
- `/api/v1` is the base path on all client endpoints.
- JWT Bearer token authentication on all endpoints except the OAuth callback.
- The Pub/Sub webhook endpoint lives at `/webhook/gmail`, not under `/api/v1`.
