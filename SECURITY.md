# Security

Dot2API v0.1.0 is a single-owner preview. Anyone who can submit personal jobs can send instructions to a Dot that may have access to private context and connected apps. Keep the owner key private. Never route untrusted submissions to the personal queue.

## Limit access

- Keep `/v1/*` private. Publish only the connector and OAuth routes in the [reverse proxy example](examples/Caddyfile). Verify exact redirect URIs and webhook hosts before allowing them.
- Treat the manual MCP key and authorized connectors as trusted workers. They can read claimed prompts and submit answers. Enter the pairing code only on your own consent page.
- Issue each member a separate `text` key. Member prompts bypass the personal queue. Check the [local text provider's settings](docs/setup.md#local-text-for-members) for logging, forwarding and tool access.

## Protect stored data

The local operator file holds the owner key, manual MCP key, pairing code and queue encryption key. SQLite stores encrypted personal prompts and answers, SHA-256 hashes of member keys and OAuth authorization codes and tokens, and **plaintext webhook URLs and signing secrets**. Protect the entire state directory, journals and backups. Keep credentials, prompts, callback URLs and signatures out of logs.

## Replace exposed credentials

- For a member, run `node bin/dot2api.mjs member revoke LABEL` and issue a replacement with `node bin/dot2api.mjs member add LABEL`.
- For a connector or webhook, cancel the trigger and disconnect the connector. Run `node bin/dot2api.mjs disconnect` with the original state and public settings. This revokes all OAuth grants and removes subscriptions. Static keys and the pairing code remain valid.
- For an exposed operator file, static key or pairing code, stop the gateway and revoke configured connectors as above. Set `DOT2API_HOME` to a new private directory, run `node bin/dot2api.mjs init`, and [reconnect with fresh credentials](docs/setup.md). Reissue member keys. The new state starts with an empty queue. Keep the old state offline and protected.

## Report a vulnerability

Use [GitHub private vulnerability reporting](https://github.com/ChutianWong/Dot2API/security/advisories/new) if available. Otherwise, request a private contact in a public issue without disclosing details. Share the affected version, impact and a minimal reproduction with synthetic data privately. Never attach credentials, databases or real prompts.
