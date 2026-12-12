# HTTP API

Use an appropriate bearer key in the `Authorization` header for every route except `GET /healthz` and the OAuth flow. The REST base URL defaults to `http://127.0.0.1:8787/v1`. Use JSON and UTF-8. Query parameters are rejected. The service has no endpoint for listing all jobs, returning app credentials or provisioning users.

## Single-turn text

| Route | Request body |
| --- | --- |
| `POST /v1/chat/completions` | `{"model":"dot","messages":[{"role":"user","content":"Hello"}]}` |
| `POST /v1/responses` | `{"model":"dot","input":"Hello"}` |
| `GET /v1/models` | The model alias available to this key. |
| `GET /v1/status` | Model and readiness. The owner also sees queue depth, connector status and any proposed callback hostname. |

Use model `text` for a member credential. Requests to either model can include `stream: true` or `store: false`. Input may contain a single user message with one text part, using `text` for Chat Completions or `input_text` for Responses. Text is limited to 65,536 UTF-8 bytes and the request body to 128 KiB. An answer must be nonempty text of at most 65,536 bytes.

There is no multi-turn session API. Output IDs are format-compatible identifiers and cannot start another turn. No usage values are invented. The Dot provider may account for the task, retain its own notes or ask the owner to approve a step. See [OpenAI's Dot overview](https://learn.chatgpt.com/docs/dots).

Example for a member with their own `DOT2API_MEMBER_KEY` in a private environment.

```python
import os
import httpx2
from openai import OpenAI

client = OpenAI(api_key=os.environ["DOT2API_MEMBER_KEY"],
                base_url="http://127.0.0.1:8787/v1", max_retries=0,
                http_client=httpx2.Client(trust_env=False))
result = client.chat.completions.create(
    model="text",
    messages=[{"role": "user", "content": "Suggest a title for a garden journal."}],
)
print(result.choices[0].message.content)
```

SSE begins with a comment and sends periodic keep-alives. Once the worker finishes, one content delta carries the full answer. Chat Completions ends with `[DONE]`. Responses finishes with `response.completed`. Check error events even after HTTP 200. Configure client and proxy timeouts to accommodate a full task.

## Asynchronous jobs

Owner key only. `POST /v1/jobs` accepts `{"input":"one text task"}`. A new job returns 202 and its `Location`. `GET /v1/jobs/{id}` returns the state and, on completion, the text. `DELETE /v1/jobs/{id}` cancels a queued or claimed job. A cancelled job rejects late results. Cancellation cannot recall data already read or reverse a remote action.

```sh
curl -fsS http://127.0.0.1:8787/v1/jobs \
  -H "Authorization: Bearer $DOT2API_OWNER_KEY" \
  -H "Idempotency-Key: garden-001" \
  -H "Content-Type: application/json" \
  --data '{"input":"Suggest three short names for a garden."}'
```

A job can be `queued`, `claimed`, `completed`, `failed`, `cancelled` or `expired`. Time fields on the jobs endpoint are Unix milliseconds. The worker claims one job at a time. A stale event cannot claim another job when `job_id` is supplied. A claim cannot be retrieved again if the worker loses its reply.

For an owner POST, send an `Idempotency-Key` of up to 128 ASCII letters, digits, periods, colons, underscores or hyphens. Matching retries share the same job. Reusing the key with different text returns 409. Replays of `POST /v1/jobs` return 200. Dedupe ends when the record expires. Unkeyed synchronous calls attempt cancellation on disconnect. Keyed calls remain retrievable. An asynchronous job is independent of the client connection. Member calls are stateless and have no idempotency cache.

## Errors

| HTTP status | Meaning |
| --- | --- |
| 400, 413, 415 | Unsupported input or setting, excessive size or wrong content type. |
| 401, 403 | Missing or invalid credential, wrong scope or model. |
| 404, 409 | Unknown resource, conflicting state or conflicting idempotency key. |
| 429 | Rate, queue, retained job or concurrency limit. |
| 502, 503, 504 | Unusable result, no configured provider, or deadline exceeded. |

## Server configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `DOT2API_HOME` | `~/.config/dot2api` | Private keys and local SQLite data. |
| `DOT2API_PORT` | `8787` | Loopback listener. Port 0 selects a test port. |
| `DOT2API_PUBLIC_URL` | unset | Public HTTPS origin enabling OAuth. |
| `DOT2API_REDIRECT_URIS` | unset | Comma-separated exact OAuth redirects. |
| `DOT2API_CALLBACK_HOSTS` | empty | Comma-separated exact webhook hostnames. Empty denies all. |
| `DOT2API_TIMEOUT_SECONDS` | 600 | Owner job lifetime including queue time, from 5 to 3600. |
| `DOT2API_RETENTION_SECONDS` | 900 | Retention after the job ends, from 10 to 86400. |
| `DOT2API_CAPACITY` | 64 | Maximum outstanding owner jobs, from 1 to 512. The store caps total retained jobs at 2048. |
| `DOT2API_RPM` | 60 | Submission limit per REST key per minute. Reads have a separate limit. |
| `DOT2API_MANUAL` | off | Set to 1 only when using a trusted worker that claims jobs without event delivery. |
| `DOT2API_TEXT_ENDPOINT` | unset | Local text endpoint. See [setup](setup.md#local-text-for-members). |
| `DOT2API_TEXT_MODEL` | unset | Model at the local text provider. |
| `DOT2API_TEXT_CONCURRENCY` | 4 | Maximum concurrent member model requests. |

## Worker contract

Only the manual worker credential or an authorized OAuth bearer can access `POST /mcp`. The server offers stateless Streamable HTTP and 2026-07-28 discovery. Its tool methods are `claim_job({job_id?})`, `complete_job({job_id,claim_token,text})` and `fail_job({job_id,claim_token})`. Only the head of the queue may be claimed. Repeat an identical completion if the acknowledgement was lost. See [events](events.md) and [OAuth](oauth.md).
