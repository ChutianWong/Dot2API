# Verifying the v0.1.0 preview

The reference runs used simulated workers on loopback. They checked the gateway and client libraries without a live Dot or inference model.

## Core checks

From the repository root, run

```sh
node --test
node bin/dot2api.mjs demo
```

All **49 tests passed** on both Node.js 22.13.1 and 24.15.0. The [four-step demo](../src/demo.mjs) verifies a signed callback, checks that the event data contains only a job ID, completes an echo request and confirms that a member cannot submit personal jobs.

## SDK interoperability

The official OpenAI Python SDK (v3.68.0) and Node.js SDK (v7.59.0) both passed model listing and all four combinations of Chat Completions and Responses with streaming on and off. Each script checks the returned text and prints one pass line per combination.

- [Python smoke test](../scripts/sdk_smoke.py) — run `uv run scripts/sdk_smoke.py` from the repository root with Python 3.11 or newer. The MCP Python SDK 2.3.0 also passed initialization, tool listing, job claims and completion over Streamable HTTP.
- [Node.js smoke test](../scripts/sdk_smoke.mjs) — install `openai@7.59.0` in a scratch directory with `npm install --no-save openai@7.59.0`. From that directory, run `node "$REPO/scripts/sdk_smoke.mjs"` with `REPO` set to the checkout root. The script resolves the SDK from the working directory.

Installing SDK dependencies may require network access. The smoke tests use temporary credentials and a local gateway.

## Mixed load

Run the [loopback benchmark](../scripts/bench.mjs) from the repository root.

```sh
node scripts/bench.mjs 2000 96
```

The reference run verified **2,000 replies with 96 concurrent clients**. It alternated 1,000 personal jobs and 1,000 independent member text requests. The script checks each reply and confirms that only personal jobs entered SQLite.

The JSON summary reports `clients`, `requests`, `personalJobs`, `memberRequests`, `verified`, elapsed `ms`, `p50_ms` and `p95_ms`. Timings reflect in-memory SQLite, a simulated MCP worker and a stub text backend. They do not measure model throughput or predict deployment performance.

These checks do not verify live webhook delivery, account eligibility, usage limits or billing. Follow the [connection guide](setup.md) to check a real connector separately.
