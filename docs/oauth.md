# Pair one ChatGPT Dot with Dot2API

The owner authorizes a client to use the Dot MCP tools and job events at
`/mcp`. The only scope is `mcp:dot`. All approved clients share the same
owner's queue. This is a private, single-owner deployment. Keep REST keys,
the manual MCP key and the local pairing code separate.

## Set up the connection

1. Use a dedicated public HTTPS origin such as `https://dot.example`.
   Forward `/mcp`, the discovery paths below and `/oauth/*` to the gateway.
   Restrict the backend to loopback or a trusted network. Preserve headers,
   cookies and request bodies. Disable logging of query strings, credentials,
   cookies, bodies and redirect locations. Keep the REST API private.
2. In ChatGPT's MCP server management page, use the public URL ending in
   `/mcp`, OAuth and dynamic client registration (DCR). Copy the **exact
   production redirect URI displayed for this connection** into the
   operator's `redirectUris` list. Check the scheme, host, path and trailing
   slash. Don't derive the URI from an incoming registration. The
   [OpenAI authentication guide](https://developers.openai.com/plugins/build/auth)
   describes stable and callback-specific URIs. This server advertises
   issuer identification. It supplies no default callback or localhost exception.
3. Set `DOT2API_PUBLIC_URL` to the origin and `DOT2API_REDIRECT_URIS` to
   the exact callback, or a comma-separated list. Restart the gateway.
   The public URL enables OAuth and requires a nonempty list. In a private
   terminal, `node bin/dot2api.mjs key pair` displays the local pairing code
   created by `node bin/dot2api.mjs init`. OpenAI does not issue this code.
4. Start the connection yourself. Check the server address, callback and
   permissions on the Dot2API consent page. Enter the pairing code **only
   on your own HTTPS origin** and choose **Allow access**. Never paste it
   into ChatGPT, a prompt, or an OAuth client configuration. Never enter
   a ChatGPT password, verification code, session cookie or OpenAI API key.
   Deny unexpected requests. A denial, wrong code or expired form requires
   starting the connection again. Use one consent tab at a time.

Public registration identifies a client by an opaque ID. It does not prove
that a caller is OpenAI. Only trust callback URIs you verified in ChatGPT.
Registration never fetches client-supplied URLs. This profile supports
public clients with token endpoint authentication method `none`. It has no
CIMD, OIDC, client secrets, user accounts or account-login integration.

## Embedding contract

```js
import { createOAuth } from './src/oauth.mjs'

// db is the gateway's open node:sqlite DatabaseSync, with foreign keys enabled.
const oauth = createOAuth({ db, publicUrl, pairingSecret: keys.pair, redirectUris })
```

Use one instance per gateway and one owner and issuer per database. Supply
a canonical HTTPS origin without a path, 1–16 distinct canonical HTTPS
callback strings and a random local secret of 32–256 printable non-space
ASCII characters. The gateway generates 32 random bytes for its pairing
code. An optional `now` function returns Unix milliseconds and defaults to
`Date.now`.

- Call `await oauth.handle(req, res)` before consuming the Node request
  body. It returns `true` after handling an OAuth route. A `false` result
  leaves the request and response untouched.
- Allow the consent handler to check its own POST origin. A browser can
  send `Origin: null` for a form under
  [the no-referrer policy](https://fetch.spec.whatwg.org/#append-a-request-origin-header).
  The handler checks a secure, HTTP-only, same-site cookie and a one-time
  nonce, rejects foreign origins and checks Fetch Metadata when present.
  Keep the gateway's origin checks in place for MCP and REST.
- On **each** `/mcp` request, pass just the bearer value to the synchronous
  `oauth.isAuthorized(token)`. On failure return HTTP 401 with
  `WWW-Authenticate` set to `oauth.challenge`. Never use this check on
  `/v1/*`. The module has no network client and never closes the database.

| Route | Contract |
| --- | --- |
| GET `/.well-known/oauth-protected-resource` and `/.well-known/oauth-protected-resource/mcp` | Both advertise the exact resource `<origin>/mcp`, issuer and scope. |
| GET `/.well-known/oauth-authorization-server` | Publishes DCR, authorization, token and revocation endpoints and S256 support. |
| POST `/oauth/register` | JSON with `redirect_uris`. Every entry must match the allowlist. Returns a reusable `client_id`. Request `authorization_code` and `refresh_token` for refresh support. Both are enabled when `grant_types` is omitted. |
| GET and POST `/oauth/authorize` | GET validates the client, registered callback, resource, scope and S256 challenge. The owner submits the form by POST. Redirects include `iss` and preserve supplied `state` on success and error. Unknown clients and invalid callbacks receive a local error. |
| POST `/oauth/token` | Form-encoded public-client exchange or refresh. Include `client_id`, `grant_type`, and the exact `resource` on both. Exchange uses `code` and `code_verifier`. A supplied `redirect_uri` must match exactly. Refresh uses the current `refresh_token`. |
| POST `/oauth/revoke` | Form-encoded `client_id` and current access or refresh `token`. Revokes the entire matching grant. Unknown tokens also return HTTP 200. |

This follows the [MCP resource binding rules](https://modelcontextprotocol.io/specification/latest/basic/authorization)
and accepts exchanges with or without the
[legacy token-request redirect parameter](https://datatracker.ietf.org/doc/html/draft-ietf-oauth-v2-1#section-10.2).
Omitted scope defaults to `mcp:dot`. No additional scope is accepted.

## Expiry and revocation

Consent forms last five minutes and authorization codes last one minute.
Access tokens last at most 15 minutes. A refresh replaces both tokens
immediately. A grant ends 30 days after its first exchange or after 4,096
rotations, whichever comes first. Serialize exchanges and refreshes.
Reusing a redeemed code with its valid proof or replaying an old refresh
token revokes the grant, including the newest tokens. Reconnect after a
lost or duplicated exchange. See [RFC 9700 on refresh rotation](https://www.rfc-editor.org/rfc/rfc9700.html#section-4.14.2).

For the bundled gateway, run `node bin/dot2api.mjs disconnect` locally
with the same state directory, public URL and redirect settings as the
running service. This revokes all OAuth grants and removes the gateway's
[event subscriptions](events.md). Static keys and the pairing code remain
unchanged. If the code leaks, rotate it and revoke all grants. Changing
the code alone leaves existing grants valid.

For embedded use, call `oauth.revokeAll()` to invalidate pending forms, codes and
token pairs synchronously. Registered client IDs remain available for new
consent. For an embedded POSIX service, one optional operator signal is
`process.on('SIGHUP', () => oauth.revokeAll())`. Install it only if the
service reserves that signal for revocation. The module installs no signal
handler and exposes no HTTP reset endpoint. On Windows call the method from
trusted local administration code. The embedding host manages manual keys
and event subscriptions separately.

The `dot_oauth_*` SQLite tables store SHA-256 digests of codes and tokens,
public client metadata, and temporary authorization state. Protect the
database, journals, backups and local key file. The router caps request
targets at 8 KiB and POST bodies at 16 KiB with a 15-second read deadline.
Per process, each minute allows 120 discovery requests, 12 registrations,
30 form loads, 12 decisions, 60 exchanges and 60 revocations, with a
360-request overall limit. Apply additional limits at the HTTPS proxy.
The database holds up to 512 registrations, 256 pending forms and 64
approved grants. Unused registrations can be evicted at capacity. Clients
idle for 90 days without a grant may need to register again.

Run `node --test test/oauth.test.mjs` for offline loopback checks with a
temporary database. Tests inspect redirect responses without following
them and do not verify a live ChatGPT connection or browser behavior.
