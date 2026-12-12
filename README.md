# Dot2API

**Turn your ChatGPT Dot into an OpenAI-compatible API.** Send a request from your code and receive your Dot’s answer in the same call.

[Interactive demo](https://chutianwong.github.io/Dot2API/) · [简体中文](README.zh-CN.md) · [Connect your Dot](docs/setup.md) · [API](docs/api.md) · [Security](SECURITY.md)

[![Dot2API interactive demo showing a signed job notification en route to a personal Dot](docs/preview.png)](https://chutianwong.github.io/Dot2API/)

Dot2API is a small self-hosted bridge. It uses [MCP Events](https://developers.openai.com/plugins/build/mcp-events) to notify a Dot when work is waiting. The notification contains a job ID. Your Dot claims that job over MCP and returns a text answer. Your existing client receives a Chat Completions or Responses result.

The bridge never needs an OpenAI password, browser cookie, subscription token or API key. Real work still requires an eligible account, permission to use a custom MCP connector and a reachable HTTPS endpoint. Plan limits apply. This is an independent project.

## Try it in 30 seconds

Use **Node.js 22.13 or newer**. There are no runtime packages to install.

```sh
git clone https://github.com/ChutianWong/Dot2API.git
cd Dot2API
node bin/dot2api.mjs demo
```

The command runs a loopback server, verifies a signed callback, completes one request, tests member isolation and exits. A simulated Dot echoes the text. No external service receives the prompt.

## Two credentials, two destinations

| API client | Destination | What the bridge does |
| --- | --- | --- |
| Owner · `dot` | Your personal Dot | Persists a bounded queue in SQLite, encrypts job text and accepts one active claim at a time. |
| Member · `text` | A separate local inference server | Sends one text input. No Dot, tools, prior turns or owner credentials. Returns 503 if the provider is unavailable. |

Your Dot may have its own memories, Gmail connection, cloud browser and computer access. **Keep the owner key private.** Give members individual text keys only. A member key cannot submit Dot jobs or use the MCP endpoint. An independent local model has different capabilities from your Dot.

## Connect a real Dot

1. Run `node bin/dot2api.mjs init` once. It creates private state outside the checkout.
2. Follow the [connection guide](docs/setup.md) to expose just MCP and OAuth over HTTPS, approve the connector and subscribe to `job.ready`.
3. Start the configured gateway with `node bin/dot2api.mjs serve`. In another terminal, run `node bin/dot2api.mjs doctor` to check for a subscription.
4. Send one non-sensitive task with `node bin/dot2api.mjs ask "Suggest three short names for a garden."`

The [member guide](docs/setup.md#local-text-for-members) works independently. A local text server can run without connecting a Dot. The [browser demo](https://chutianwong.github.io/Dot2API/) illustrates both paths without collecting any credentials.

## Use the OpenAI SDK

Set `DOT2API_OWNER_KEY` in your local secret manager using the value from `node bin/dot2api.mjs key owner`. Your application talks to the local gateway.

```python
import os
import httpx2
from openai import OpenAI

client = OpenAI(
    api_key=os.environ["DOT2API_OWNER_KEY"],
    base_url="http://127.0.0.1:8787/v1",
    timeout=620,
    max_retries=0,
    http_client=httpx2.Client(trust_env=False),
)
reply = client.responses.create(
    model="dot",
    input="Suggest three short names for a garden.",
    store=False,
)
print(reply.output_text)
```

For long tasks, [submit a job](docs/api.md#asynchronous-jobs) and check it later. Retries with the same `Idempotency-Key` reuse the existing job within the retention window. A lost claim expires without automatically replaying a potentially consequential action.

## Compatibility and limits

- `/v1/chat/completions` and `/v1/responses` accept a single user text input. Both support JSON and SSE. SSE sends keep-alives followed by the completed text in one delta. No token-by-token generation is exposed.
- Files, caller-defined tools, system prompts, sampling knobs and conversation handles are rejected. The gateway does not select a particular underlying Dot model or force subagents.
- `store=false` does not erase the Dot's own context or eliminate temporary queue storage. Member prompts skip the job database. Review your local provider's own logging policy.
- **Experimental.** The offline suite exercises HTTP, both SDKs, OAuth and signed callbacks with simulated workers. An actual Dot, its permissions and webhook delivery must be checked in your own environment. The project makes no zero-usage or unlimited-quota claim.

## Verify the bridge

```sh
node --test
node scripts/bench.mjs 1000 32
```

The benchmark targets only an ephemeral local server. It validates every returned message and counts personal jobs separately from member requests. See [verification](docs/verification.md) for SDK tests, reference runs and what they establish.

[MIT](LICENSE) · [Contributing](CONTRIBUTING.md) · [Prior work and standards](docs/credits.md)
