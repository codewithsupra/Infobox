# VibeMail Glass: Behavioural Spec

Backend source of truth: `CONTRACT.md` v1.5. Every field, error code and endpoint below is named exactly as it appears there. Where the backend offers no endpoint for a feature, the spec says so instead of inventing one.

## Session and authentication (applies to every view)

- Every request except the OAuth callback sends `Authorization: Bearer <jwt>`.
- After a successful login the backend redirects to `FRONTEND_URL/#token=<jwt>`. On load, the frontend reads the token from the URL fragment, stores it, and immediately removes the fragment from the address bar. The token never appears in a query string.
- With no stored token, the frontend redirects the browser to `GET /api/v1/auth/google/start`.

## 1. Inbox

Endpoints: `GET /api/v1/messages` (§4.3), `POST /api/v1/messages/:id/read`, `POST /api/v1/messages/read`, `POST /api/v1/messages/:id/unread`, `POST /api/v1/messages/unread` (§4.5).

### Default state
- A list of `Message` rows, newest first (`internalDate` descending, which is the order the server returns). Inbox and any filtered view use the same row shape.
- Each row shows: `from.name`, falling back to `from.email`, falling back to "Unknown sender" when `from` is null; `subject`, falling back to "(no subject)" when null; `snippet`; a timestamp from `internalDate`.
- Unread rows (`isRead` is `false`) get the filled accent dot and slightly more opaque glass. Read rows have no dot.
- A star icon is shown filled when `labelIds` contains `STARRED`. It is a read-only indicator: the backend has no endpoint that adds or removes a star, so the icon is not a button.
- The first request is `GET /api/v1/messages?limit=25`. More rows load by scroll using `nextCursor`; when `nextCursor` is `null` there are no more pages and no further requests are made.

### Label filter bar
- Four fixed chips always render in this order: **All**, **Unread**, **Starred**, **Trash**. Custom Gmail labels found in the loaded messages' `labelIds` appear after them.
- All sends no `label` and no `unread`. Unread sends `unread=true`. Starred sends `label=STARRED`. Trash sends `label=TRASH`. A custom label chip sends `label=<that label id>`.
- Filtering is done by the server through the `label` and `unread` query parameters, not by hiding rows on the client.
- Changing the active chip discards the current `cursor` and starts again from the first page. A `cursor` is only valid for the filter set that produced it.

### User actions
- Open a message: shows Message detail (section 2). If `isRead` is `false`, the frontend calls `POST /api/v1/messages/:id/read`.
- Mark read or unread from the row: `POST /api/v1/messages/:id/read` or `POST /api/v1/messages/:id/unread` (no body). Both are idempotent.
- Select several rows and mark them read or unread: `POST /api/v1/messages/read` or `POST /api/v1/messages/unread` with `{ ids }`, 1 to 100 unique ids. The frontend caps a selection at 100 and never sends duplicates.
- Reply, from a row or from detail: opens Compose in reply mode (section 3).
- Updates are optimistic: the dot and `isRead` change at once and roll back if the request fails.
- `isRead` and `labelIds` are updated from the `message` returned by the server. The frontend never edits `labelIds` itself.

### Loading state
- First load: 8 skeleton rows in the glass style.
- Next page: a single small spinner row at the bottom; existing rows stay visible.
- Chip change: existing rows dim and a skeleton replaces them once the new request starts.

### Error states
| Code | Treatment |
|---|---|
| `UNAUTHENTICATED` | Redirect to `GET /api/v1/auth/google/start`. |
| `GMAIL_TOKEN_REVOKED` | Redirect to `GET /api/v1/auth/google/start`, since the user must restart OAuth. |
| `GMAIL_RATE_LIMITED` | Inline banner above the list. If `details.retryAfterSeconds` is present, the banner counts down and offers Retry when it ends. |
| `GMAIL_UPSTREAM_ERROR` | Inline banner with a Retry button. Existing rows stay visible. |
| `CURSOR_INVALID` | Silent recovery: drop the cursor, reload the first page, no message shown. |
| `INTERNAL_ERROR`, `CONFIG_ERROR` | Inline banner, generic wording, no technical detail. |
| `METHOD_NOT_ALLOWED` | Treated as a client bug: generic banner. Never expected in normal use. |
| `VALIDATION_FAILED` | Prevented by the client (limit is always within 1 to 100, `unread` is only sent as `true`). If it still occurs, generic banner. |
| `NOT_FOUND` (single mark read/unread) | Silent indicator: the row fades out and the list refetches. |
| per-id `NOT_FOUND` (batch result with `ok: false`) | Partial-success toast, "N messages could not be updated". Rows with `ok: true` keep their new state; the failed ids roll back. |

A response of `200` can be served from the stored copy when Gmail is briefly unavailable. The frontend does not distinguish this case.

### Empty state
When `messages` is an empty array and `nextCursor` is `null`:
- All: "Nothing here yet. Your mail will appear after the first sync."
- Unread: "You're all caught up."
- Starred and Trash: "No messages in this label."
- Custom label: "No messages with this label."

### Mobile and keyboard
- Chips scroll horizontally in a single row; the active chip stays in view.
- Row actions appear on swipe (mark read or unread). Multi-select starts with a long press.
- Keyboard: Up and Down move focus between rows, Enter opens the focused message, `r` replies.

## 2. Message detail

No endpoint fetches a single message or a whole thread, so detail shows the `Message` already loaded by the Inbox. The thread is not displayed as a conversation. `threadId` is kept only so replies land in the right Gmail thread.

### Default state
- Header: `from` (name and email), `to`, `cc` and `bcc` when present, `subject`, and the date from `date`, falling back to `internalDate`.
- Body: if `html` is not null it is rendered inside a sandbox after sanitising, since the backend stores it raw. Otherwise `text` is shown as plain text. If both are null, the `snippet` is shown.
- Actions: Reply, Mark unread (`POST /api/v1/messages/:id/unread`), Close.

### Loading state
No loading state for the message itself. Opening a message is immediate. The automatic mark-as-read runs in the background with only a silent update of the dot.

### Error states
| Code | Treatment |
|---|---|
| `UNAUTHENTICATED`, `GMAIL_TOKEN_REVOKED` | Redirect to `GET /api/v1/auth/google/start`. |
| `GMAIL_RATE_LIMITED`, `GMAIL_UPSTREAM_ERROR` | Silent indicator: the dot stays as it was and a small "not synced" mark appears; the message stays readable. |
| `NOT_FOUND` | Inline banner "This message is no longer available" with a Back action; the Inbox refetches. |
| `INTERNAL_ERROR`, `CONFIG_ERROR` | Silent indicator as above. |

### Mobile and keyboard
- Full-screen sheet on mobile; Escape or a back swipe closes it.
- `r` replies, `u` marks unread and returns to the list.

## 3. Compose drawer

Endpoint: `POST /api/v1/messages/send` (§4.4). There are no drafts: nothing is saved server-side, and closing the drawer discards the content after a confirmation if any field is filled.

### Named modes
- **Default mode.** Empty fields: `to`, `cc`, `bcc`, `subject`, body. `cc` and `bcc` are collapsed behind "Cc/Bcc" links. No `threadId` or `inReplyTo` is sent.
- **Reply mode.** Opened from a message. `to` is prefilled with that message's `from.email`. `subject` is prefilled with `subject` prefixed by "Re: " unless it already starts with "Re: ". The request carries `threadId` from the message's `threadId`, and `inReplyTo` from its `messageIdHeader`. `inReplyTo` is sent only together with `threadId`; if `messageIdHeader` is null, only `threadId` is sent. A line above the fields shows who and what is being replied to.

### Fields and client-side validation
- `to`: 1 to 50 email addresses. `cc` and `bcc`: optional addresses. Each entry must be a valid address.
- `subject`: 1 to 998 characters, no line breaks (CR or LF are stripped when pasted).
- Body: `text` or `html` must be present. The editor sends `text` always, and also `html` when formatting is used.
- Send is disabled until all rules pass, so `VALIDATION_FAILED` should not appear in normal use. If it does, `details.fields` maps each problem to the matching field with a field-level message.

### User actions
- Send, Cancel/close, expand Cc/Bcc.
- Send is not idempotent: the button locks as soon as it is pressed, and nothing is ever retried automatically.
- On success (`201`, body `{ message: Message }`): the drawer closes, a toast says "Sent", and the sent message is prepended to the Inbox list if the active chip would include it.

### Loading state
The Send button shows a spinner and all fields become read-only until the response arrives.

### Error states
| Code | Treatment |
|---|---|
| `VALIDATION_FAILED` | Field-level errors from `details.fields`; drawer stays open and content is kept. |
| `NOT_FOUND` | Field-level notice on the reply banner: "The conversation could not be found." Offers to send as a new message (clears `threadId` and `inReplyTo`). |
| `UNAUTHENTICATED`, `GMAIL_TOKEN_REVOKED` | Content is kept in memory, then redirect to `GET /api/v1/auth/google/start`. |
| `GMAIL_RATE_LIMITED` | Inline banner in the drawer; Send re-enabled after `details.retryAfterSeconds` when present. |
| `GMAIL_UPSTREAM_ERROR` | Inline banner that says the message may already have been sent. No automatic retry and no Retry button; the user must check their sent mail or choose to send again. |
| `INTERNAL_ERROR`, `CONFIG_ERROR` | Inline banner, generic wording; content kept. |

### Mobile and keyboard
- The drawer is a bottom sheet. While the on-screen keyboard is open its maximum height is 58% of the viewport; the body field scrolls inside it and the Send button stays pinned and visible.
- Focus starts in `to` for default mode and in the body for reply mode.
- Ctrl or Cmd plus Enter sends. Escape asks for confirmation if any field has content.
- Tab order: `to`, Cc/Bcc links, `subject`, body, Send.

## 4. Not provided by the backend (v1.5)
Search, fetching a thread or a single message, drafts, and adding or removing a star have no endpoints. The designs for them are out of scope until `CONTRACT.md` adds them.

## Visual Direction
The interface is glassmorphism on a deep navy background (`#050810`, elevated `#0a0f1e`), set in JetBrains Mono, with frosted panels whose backdrop blur sits between 20px and 40px and whose fill is white at 8% to 12% opacity so the navy shows through clearly. Higher elevation means stronger blur: unread rows, the active chip and the compose drawer sit on the upper steps of that range, and every panel has a one-pixel white edge at 15% to 20% opacity and a soft drop shadow to separate layers. Accent colour is reserved for the unread dot, the active chip and the Send button, and text stays at a contrast that remains readable on the most transparent glass. The full token set is in `VIBEMAIL_DESIGN.md`, which is authoritative if the two ever differ.
