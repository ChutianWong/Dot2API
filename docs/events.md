# Job notifications over MCP Events

Dot2API exposes one webhook event, `job.ready`. It tells an authenticated
listener which job it can try to claim. The event carries no prompt, answer,
claim token or account identifier. A duplicate or late notification can refer
to a job that is no longer available. Check the result of `claim_job`.

The authenticated MCP endpoint implements the
[OpenAI MCP Events lifecycle](https://developers.openai.com/plugins/build/mcp-events).
For example, the following is an event body after subscription verification.

```json
{
  "eventId": "evt_example",
  "name": "job.ready",
  "timestamp": "2026-01-01T00:00:00.000Z",
  "data": { "job_id": "job_0123456789abcdefghijklmn" },
  "cursor": null
}
```

## Embedding

```js
import { createEvents } from './src/events.mjs'

// db is the application's already-open node:sqlite DatabaseSync.
const events = createEvents({ db, callbackHosts: ['receiver.example.com'] })
```

Replace the example with the exact DNS names approved by the operator.
The default empty list disables callbacks. Use a stable, authenticated
principal string for every operation. Never use a bearer token as a principal.

| Method | Behavior |
| --- | --- |
| `list()` | Returns `{ events: [...] }` with one definition. Subscription arguments are omitted or `{}`. |
| `await subscribe(principal, params)` | Accepts `name: "job.ready"`, `delivery: { mode: "webhook", url, secret }`, optional `ttlMs` and an omitted or null cursor. Returns `{ id, refreshBefore, cursor: null, truncated: false }`. |
| `unsubscribe(principal, params)` | Accepts the original name, arguments and webhook delivery without its secret, or `{ id }` or `{ subscriptionId }`. Returns `{}` even when no owned subscription matches. |
| `activeCount(principal)` | Counts unexpired subscriptions on currently permitted hosts. |
| `publish(principal, jobId)` | Synchronously persists notifications for that principal's active subscriptions. Returns the number newly queued. |
| `await flush()` | Processes up to 32 due attempts with at most four concurrent requests and prunes expired records. Call periodically and await outstanding work before closing the database. |

The helper starts no scheduler and never closes the database. Publication can
participate in the caller's synchronous SQLite transaction. Commit before calling
asynchronous methods. The host owns authentication and must unsubscribe revoked
listeners. An HTTP request already sent cannot be recalled.

## Delivery policy

- Subscription IDs depend on the principal, normalized callback URL, event
  and empty arguments. A refresh updates that subscription. A positive integer
  `ttlMs` grants up to 24 hours. Omitted or null lifetimes grant 24 hours.
  The limits are 16 active subscriptions per principal and 1,024 total.
- The secret is `whsec_` followed by standard base64 for 24–64 key bytes.
  A signed, random verification challenge needs a matching JSON echo and a
  2xx response. Verification is cached for five minutes for the same owner
  and URL. Rotation includes both current and previous signatures for five
  minutes. Invalid inputs return JSON-RPC code `-32602`, capacity errors
  `-32000` and verification failures `-32015` with a safe reason.
- Only HTTPS on port 443 is accepted. No wildcard, user information,
  fragment, IP literal or redirect is allowed. Each new connection checks
  every resolved address, pins one public address, and retains the original
  TLS hostname. Requests have a ten-second deadline. Event bodies are limited
  to 256 KiB and buffered responses to 8 KiB.
- The SQLite outbox leases work for 30 seconds. Network failures, HTTP 408,
  429 and 5xx retry after 5, 10, 20 and 40 seconds, with five attempts total.
  A 410 retires the subscription. Other permanent failures, including 413,
  end that delivery. Acknowledgment is any 2xx response.
- Repeated publication of the same job is deduplicated per subscription for
  24 hours. A new listener can receive a fresh publication of the queue head.
  Retries reuse the exact event body and ID with a new signing timestamp.
  A crash after remote acceptance can cause duplicates. Deduplicate by
  event ID. There is no cursor replay.

Protect the database, journals and backups as credentials. The `ev_` tables
store callback URLs and signing secrets in plaintext. Keep request bodies,
callback URLs and signatures out of logs.

## Offline testing

Run `node --test test/events.test.mjs`. Tests may pass `now` (a function
returning Unix milliseconds, default `Date.now`) and an async
`transport(url, { headers, body, signal })` returning `{ status, body }` with
a raw response string. An injected transport replaces DNS and TLS enforcement.
Use the built-in transport in production.
