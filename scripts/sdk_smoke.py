"""Optional interoperability test using real SDKs and a temporary loopback service.

Run from the repo root with "uv run scripts/sdk_smoke.py".
The SDKs are optional dev dependencies. The worker simulates a Dot.
"""
# /// script
# requires-python = ">=3.11"
# dependencies = ["openai==3.68.0", "mcp==2.3.0", "httpx2>=2"]
# ///
import asyncio
import json
import os
import re
import subprocess
import tempfile
from pathlib import Path

import httpx2
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client
from openai import OpenAI

ROOT = Path(__file__).resolve().parents[1]
CLI = ["node", str(ROOT / "bin" / "dot2api.mjs")]


async def exercise(url, owner, worker):
    client = OpenAI(base_url=url + "/v1", api_key=owner, max_retries=0, timeout=15,
                    http_client=httpx2.Client(trust_env=False))
    try:
        assert [x.id for x in client.models.list()] == ["dot"]
        async with httpx2.AsyncClient(trust_env=False, headers={"Authorization": "Bearer " + worker}) as http:
            async with streamable_http_client(url + "/mcp", http_client=http) as streams:
                async with ClientSession(streams[0], streams[1], read_timeout_seconds=8) as session:
                    await session.initialize()
                    tools = await session.list_tools()
                    assert {x.name for x in tools.tools} == {"claim_job", "complete_job", "fail_job"}
                    print("MCP SDK discovery and tool listing passed")

                    async def answer_once(expected):
                        for _ in range(80):
                            result = await session.call_tool("claim_job", {})
                            item = json.loads(result.content[0].text)
                            if item.get("available"):
                                assert item["text"] == expected
                                reply = await session.call_tool("complete_job", {
                                    "job_id": item["job_id"], "claim_token": item["claim_token"],
                                    "text": "OK " + expected,
                                })
                                assert json.loads(reply.content[0].text)["accepted"]
                                return
                            await asyncio.sleep(0.025)
                        raise RuntimeError("No matching job")

                    for kind in ("chat", "responses"):
                        for stream in (False, True):
                            sample = f"{kind} stream={stream} · 你好"

                            def ask():
                                if kind == "chat":
                                    response = client.chat.completions.create(
                                        model="dot", messages=[{"role": "user", "content": sample}], stream=stream
                                    )
                                    if not stream:
                                        return response.choices[0].message.content
                                    return "".join(part.choices[0].delta.content or "" for part in response)
                                response = client.responses.create(model="dot", input=sample, stream=stream)
                                if not stream:
                                    return response.output_text
                                return "".join(part.delta for part in response
                                               if part.type == "response.output_text.delta")

                            output, _ = await asyncio.gather(asyncio.to_thread(ask), answer_once(sample))
                            assert output == "OK " + sample
                            print(f"OpenAI SDK {kind} stream={stream} passed")
    finally:
        client.close()


def main():
    with tempfile.TemporaryDirectory(prefix="dot2api-sdk-") as directory:
        env = {k: v for k, v in os.environ.items() if not k.startswith("DOT2API_")}
        env.update(DOT2API_MANUAL="1", DOT2API_HOME=directory, DOT2API_PORT="0")
        subprocess.run(CLI + ["init"], check=True, stdout=subprocess.DEVNULL, env=env)
        worker = subprocess.check_output(CLI + ["key", "mcp"], text=True, env=env).strip()
        owner = subprocess.check_output(CLI + ["key", "owner"], text=True, env=env).strip()
        proc = subprocess.Popen(CLI + ["serve"], stdout=subprocess.PIPE, text=True, encoding="utf-8", env=env)
        try:
            url = re.search(r"http://127\.0\.0\.1:\d+", proc.stdout.readline())
            if not url:
                raise RuntimeError("Temporary service did not start")
            asyncio.run(exercise(url[0], owner, worker))
        finally:
            proc.terminate()
            proc.wait(timeout=10)
            proc.stdout.close()


if __name__ == "__main__":
    main()
