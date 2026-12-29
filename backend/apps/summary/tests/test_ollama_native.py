"""
Summaries reach Ollama on its native API and name the chat model's window.

Over Ollama's OpenAI-compatible API, which takes no `num_ctx`, every summary
loaded the chat model at the server's default window (4096 tokens on an 8 GB
card). Chat asks for 32768 to fit its tools. Ollama only reloads a model
once nothing is running on it, so chat waited while summaries had work. The
tests drive the real agents against a fake Ollama and read what it was sent.
"""

from __future__ import annotations

import asyncio
import json
import threading
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Any, ClassVar
from urllib.parse import urlsplit

import httpx
import pytest
from pydantic_ai.exceptions import ModelHTTPError

from ci.summary import config, llm_config, llm_endpoint_env
from ci.summary import summarizer as summarizer_module
from ci.summary.llm_config import run_agent_sync
from ci.summary.ollama_native import (
    OllamaNativeTransport,
    to_chat_completion,
    to_native_chat,
)

MODEL = "test-model"
HOURLY = {"summary_text": "A quiet hour of email.", "key_insights": ["inbox zero"]}
DOSSIER = {"summary": "Reads email in the morning."}


class _FakeOllama(BaseHTTPRequestHandler):
    """Ollama's two chat routes and its model list. Records every request it gets."""

    requests: ClassVar[list[tuple[str, str, dict[str, Any]]]] = []
    reply: ClassVar[dict[str, Any]] = HOURLY
    # Answers to give before `reply`, first one first.
    first_replies: ClassVar[list[dict[str, Any]]] = []
    native_error: ClassVar[tuple[int, str] | None] = None

    def _send(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        self.requests.append(("GET", self.path, {}))
        self._send(200, {"object": "list", "data": [{"id": MODEL}]})

    def do_POST(self) -> None:
        length = int(self.headers.get("Content-Length") or 0)
        body = json.loads(self.rfile.read(length) or b"{}")
        self.requests.append(("POST", self.path, body))
        answer = self.first_replies.pop(0) if self.first_replies else self.reply
        content = json.dumps(answer)
        if self.path == "/api/chat":
            if self.native_error is not None:
                status, message = self.native_error
                self._send(status, {"error": message})
                return
            self._send(
                200,
                {
                    "model": MODEL,
                    "message": {"role": "assistant", "content": content},
                    "done": True,
                    "done_reason": "stop",
                    "prompt_eval_count": 120,
                    "eval_count": 30,
                },
            )
        elif self.path == "/v1/chat/completions":
            self._send(
                200,
                {
                    "id": "chatcmpl-1",
                    "object": "chat.completion",
                    "created": 0,
                    "model": MODEL,
                    "choices": [
                        {
                            "index": 0,
                            "message": {"role": "assistant", "content": content},
                            "finish_reason": "stop",
                        }
                    ],
                    "usage": {
                        "prompt_tokens": 120,
                        "completion_tokens": 30,
                        "total_tokens": 150,
                    },
                },
            )
        else:
            self._send(404, {"error": "not found"})

    def log_message(self, *_: Any) -> None:
        pass


def _forget_the_agents() -> None:
    config.resolve_llm_model.cache_clear()
    llm_config.get_llm_config.cache_clear()
    summarizer_module.summarizer.dossier_agent = None


@pytest.fixture
def ollama(monkeypatch) -> Iterator[type[_FakeOllama]]:
    """The summary service pointed at a fake Ollama, as Memory Desktop points it at the real one."""
    _FakeOllama.requests = []
    _FakeOllama.reply = HOURLY
    _FakeOllama.first_replies = []
    _FakeOllama.native_error = None
    server = HTTPServer(("127.0.0.1", 0), _FakeOllama)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    port = server.server_port
    # The port Ollama listens on is what makes an endpoint Ollama (11434 in
    # production), so the fake's port stands in for it.
    monkeypatch.setenv("OLLAMA_HOST", f"http://127.0.0.1:{port}")
    monkeypatch.setattr(llm_endpoint_env, "_applied_backend", None)
    monkeypatch.delenv("CI_LLM_NUM_CTX", raising=False)
    monkeypatch.setattr(config.settings, "llm_api_base", f"http://127.0.0.1:{port}/v1")
    monkeypatch.setattr(config.settings, "llm_model", MODEL)
    monkeypatch.setattr(config.settings, "output_mode", "native")
    monkeypatch.setattr(config, "_resolved_output_mode", None)
    _forget_the_agents()
    try:
        yield _FakeOllama
    finally:
        _forget_the_agents()
        server.shutdown()
        thread.join()
        server.server_close()


def _chat_requests(fake: type[_FakeOllama]) -> list[tuple[str, dict[str, Any]]]:
    return [(path, body) for method, path, body in fake.requests if method == "POST"]


def test_a_summary_asks_ollama_for_the_chat_window_on_its_native_api(ollama):
    result = run_agent_sync(
        llm_config.get_llm_config(),
        "hourly",
        "Summarize this hour.",
        {"temperature": 0.3, "max_tokens": 500},
    )

    assert result.output.summary_text == HOURLY["summary_text"]
    [(path, body)] = _chat_requests(ollama)
    assert path == "/api/chat"
    assert body["model"] == MODEL
    assert body["stream"] is False
    # As over the OpenAI-compatible API, which drops `chat_template_kwargs`:
    # nemotron-3-nano ignores `format` with `think: false`.
    assert "think" not in body
    assert body["options"] == {"num_ctx": 32768, "num_predict": 500, "temperature": 0.3}
    # The structured-output schema rides as Ollama's `format`.
    assert set(body["format"]["properties"]) >= {"summary_text", "key_insights"}
    assert [message["role"] for message in body["messages"]] == ["system", "user"]
    assert body["messages"][1]["content"] == "Summarize this hour."


def test_the_dossier_agent_asks_for_the_same_window(ollama):
    ollama.reply = DOSSIER

    result = (
        summarizer_module.Summarizer()
        ._get_dossier_agent()
        .run_sync(
            "Build the dossier.",
            model_settings={"temperature": 0.2, "max_tokens": 1200},
        )
    )

    assert result.output.summary == DOSSIER["summary"]
    [(path, body)] = _chat_requests(ollama)
    assert path == "/api/chat"
    assert body["options"]["num_ctx"] == 32768


def test_ci_llm_num_ctx_names_the_window_when_it_is_set(ollama, monkeypatch):
    monkeypatch.setenv("CI_LLM_NUM_CTX", "16384")

    run_agent_sync(llm_config.get_llm_config(), "hourly", "Summarize this hour.", {})

    [(path, body)] = _chat_requests(ollama)
    assert path == "/api/chat"
    assert body["options"]["num_ctx"] == 16384


def test_another_backend_stays_on_its_openai_compatible_api(ollama, monkeypatch):
    # Ollama is somewhere else, so this endpoint is vLLM, Lemonade, llama.cpp or the Hub pool.
    monkeypatch.setenv("OLLAMA_HOST", "http://127.0.0.1:11434")

    run_agent_sync(llm_config.get_llm_config(), "hourly", "Summarize this hour.", {})

    [(path, body)] = _chat_requests(ollama)
    assert path == "/v1/chat/completions"
    assert "options" not in body
    assert "num_ctx" not in json.dumps(body)


@pytest.mark.parametrize("output_mode", ["native", "prompted"])
@pytest.mark.parametrize("backend", ["ollama", "openai-compatible"])
def test_a_retry_keeps_one_system_message_at_the_start(
    ollama, monkeypatch, backend, output_mode
):
    """
    Qwen's chat template refuses a system message later in the conversation, so the
    request fails with a 500. pydantic-ai 2.84 adds one when it asks again after an
    answer that doesn't fit the schema, which 2.53 didn't. Insights failed that way.
    """
    if backend == "openai-compatible":
        monkeypatch.setenv("OLLAMA_HOST", "http://127.0.0.1:11434")
    monkeypatch.setattr(config.settings, "output_mode", output_mode)
    ollama.first_replies = [{"not_a_summary": True}]

    result = run_agent_sync(
        llm_config.get_llm_config(), "hourly", "Summarize this hour.", {}
    )

    assert result.output.summary_text == HOURLY["summary_text"]
    first, retry = [body["messages"] for _, body in _chat_requests(ollama)]
    assert [message["role"] for message in first] == ["system", "user"]
    assert [message["role"] for message in retry] == [
        "system",
        "user",
        "assistant",
        "user",
    ]


def test_a_dossier_retry_keeps_one_system_message_at_the_start(ollama):
    ollama.reply = DOSSIER
    ollama.first_replies = [{"not_a_dossier": True}]

    result = summarizer_module.Summarizer()._get_dossier_agent().run_sync("Build it.")

    assert result.output.summary == DOSSIER["summary"]
    for _, body in _chat_requests(ollama):
        roles = [message["role"] for message in body["messages"]]
        assert roles[0] == "system"
        assert "system" not in roles[1:]


def test_an_ollama_error_reaches_the_agent_with_its_status_and_message(ollama):
    ollama.native_error = (404, f'model "{MODEL}" not found, try pulling it first')

    with pytest.raises(ModelHTTPError) as raised:
        run_agent_sync(
            llm_config.get_llm_config(), "hourly", "Summarize this hour.", {}
        )

    assert raised.value.status_code == 404
    assert "not found, try pulling it first" in str(raised.value)


class _FakeProxy(_FakeOllama):
    """An HTTP proxy in front of Ollama. It answers as Ollama and records the URL each request named."""

    requests: ClassVar[list[tuple[str, str, dict[str, Any]]]] = []
    proxied: ClassVar[list[str]] = []

    def do_POST(self) -> None:
        self.proxied.append(self.path)
        self.path = urlsplit(self.path).path
        super().do_POST()


@pytest.fixture
def proxy(ollama, monkeypatch) -> Iterator[type[_FakeProxy]]:
    """HTTP_PROXY names a proxy, as it does on a deployment that reaches Ollama through one."""
    _FakeProxy.requests = []
    _FakeProxy.proxied = []
    server = HTTPServer(("127.0.0.1", 0), _FakeProxy)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    for name in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"):
        monkeypatch.delenv(name, raising=False)
        monkeypatch.delenv(name.lower(), raising=False)
    monkeypatch.setenv("HTTP_PROXY", f"http://127.0.0.1:{server.server_port}")
    try:
        yield _FakeProxy
    finally:
        server.shutdown()
        thread.join()
        server.server_close()


def test_a_summary_reaches_ollama_through_the_proxy_the_environment_names(
    ollama, proxy
):
    run_agent_sync(llm_config.get_llm_config(), "hourly", "Summarize this hour.", {})

    base = config.settings.llm_api_base.removesuffix("/v1")
    assert proxy.proxied == [f"{base}/api/chat"]
    [(_, body)] = _chat_requests(proxy)
    assert body["options"]["num_ctx"] == 32768
    assert _chat_requests(ollama) == []


def test_no_proxy_keeps_a_summary_on_the_direct_route(ollama, proxy, monkeypatch):
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")

    run_agent_sync(llm_config.get_llm_config(), "hourly", "Summarize this hour.", {})

    assert proxy.proxied == []
    [(path, _)] = _chat_requests(ollama)
    assert path == "/api/chat"


# ── The conversion ─────────────────────────────────────────────────────────


def _transport_roundtrip(
    request_json: dict[str, Any], answer: httpx.Response, timeout: httpx.Timeout
) -> tuple[httpx.Request, httpx.Response]:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return answer

    async def send() -> httpx.Response:
        transport = OllamaNativeTransport(
            "http://ollama.test:11434", 32768, inner=httpx.MockTransport(handler)
        )
        async with httpx.AsyncClient(transport=transport, timeout=timeout) as client:
            return await client.post(
                "http://ollama.test:11434/v1/chat/completions", json=request_json
            )

    response = asyncio.run(send())
    return seen[0], response


def test_the_request_keeps_the_timeouts_the_client_set():
    sent, response = _transport_roundtrip(
        {"model": MODEL, "messages": [{"role": "user", "content": "hi"}]},
        httpx.Response(
            200, json={"model": MODEL, "message": {"content": "hello"}, "done": True}
        ),
        httpx.Timeout(180.0, connect=5.0),
    )

    assert str(sent.url) == "http://ollama.test:11434/api/chat"
    assert sent.extensions["timeout"] == {
        "connect": 5.0,
        "read": 180.0,
        "write": 180.0,
        "pool": 180.0,
    }
    assert response.json()["choices"][0]["message"]["content"] == "hello"


def test_a_streaming_request_goes_through_untouched():
    sent, _ = _transport_roundtrip(
        {"model": MODEL, "messages": [], "stream": True},
        httpx.Response(200, text="data: [DONE]\n\n"),
        httpx.Timeout(10.0),
    )

    assert sent.url.path == "/v1/chat/completions"


def test_tool_calls_and_their_results_map_both_ways():
    native = to_native_chat(
        {
            "model": MODEL,
            "messages": [
                {"role": "developer", "content": "Be brief."},
                {"role": "user", "content": [{"type": "text", "text": "Weather?"}]},
                {
                    "role": "assistant",
                    "content": None,
                    "tool_calls": [
                        {
                            "id": "call_7",
                            "type": "function",
                            "function": {
                                "name": "weather",
                                "arguments": '{"city": "Lahore"}',
                            },
                        }
                    ],
                },
                {"role": "tool", "tool_call_id": "call_7", "content": "31 C"},
            ],
            "response_format": {"type": "json_object"},
            "stop": "END",
            "reasoning_effort": "none",
        },
        8192,
    )

    assert native["messages"] == [
        {"role": "system", "content": "Be brief."},
        {"role": "user", "content": "Weather?"},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {"function": {"name": "weather", "arguments": {"city": "Lahore"}}}
            ],
        },
        {"role": "tool", "content": "31 C", "tool_name": "weather"},
    ]
    assert native["format"] == "json"
    assert native["options"] == {"num_ctx": 8192, "stop": ["END"]}
    assert native["think"] is False

    completion = to_chat_completion(
        {
            "model": MODEL,
            "message": {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {"function": {"name": "weather", "arguments": {"city": "Lahore"}}}
                ],
            },
            "done_reason": "stop",
            "prompt_eval_count": 40,
            "eval_count": 9,
        }
    )

    [choice] = completion["choices"]
    assert choice["finish_reason"] == "tool_calls"
    assert choice["message"]["tool_calls"] == [
        {
            "id": "call_0",
            "type": "function",
            "function": {"name": "weather", "arguments": '{"city": "Lahore"}'},
        }
    ]
    assert completion["usage"] == {
        "prompt_tokens": 40,
        "completion_tokens": 9,
        "total_tokens": 49,
    }


def test_a_reply_cut_off_at_the_output_cap_says_so():
    completion = to_chat_completion(
        {"message": {"content": '{"summ'}, "done_reason": "length"}
    )

    assert completion["choices"][0]["finish_reason"] == "length"


# ── Which endpoint is Ollama and which window ──────────────────────────────


def test_ollama_is_recognised_by_its_port_as_the_api_does(monkeypatch):
    monkeypatch.delenv("OLLAMA_HOST", raising=False)
    monkeypatch.setattr(llm_endpoint_env, "_applied_backend", None)

    assert (
        config.ollama_native_base("http://host.docker.internal:11434/v1")
        == "http://host.docker.internal:11434"
    )
    assert config.ollama_native_base("http://ci-hub:5002/api/inference/pool") is None
    assert config.ollama_native_base("http://host.docker.internal:13305/api/v1") is None
    assert config.ollama_native_base("https://api.example.com/v1") is None

    monkeypatch.setenv("OLLAMA_HOST", "ollama.lan:11500")
    assert (
        config.ollama_native_base("http://ollama.lan:11500/v1")
        == "http://ollama.lan:11500"
    )

    # A URL that names no port is on its scheme's, as the API's portFromUrl reads it.
    monkeypatch.setenv("OLLAMA_HOST", "https://ollama.example")
    assert (
        config.ollama_native_base("https://ollama.example/v1")
        == "https://ollama.example"
    )
    assert config.ollama_native_base("http://ollama.example/v1") is None


def test_an_endpoint_saved_in_settings_is_what_it_was_saved_as(monkeypatch):
    monkeypatch.delenv("OLLAMA_HOST", raising=False)

    monkeypatch.setattr(llm_endpoint_env, "_applied_backend", "ollama")
    assert config.ollama_native_base("http://host.docker.internal:11500/v1") == (
        "http://host.docker.internal:11500"
    )

    monkeypatch.setattr(llm_endpoint_env, "_applied_backend", "openai_compatible")
    assert config.ollama_native_base("http://host.docker.internal:11434/v1") is None


@pytest.mark.parametrize("raw", [None, "", "auto", "-1", "0", "65536.5", "8k"])
def test_a_window_that_is_not_a_positive_whole_number_is_absent(raw, monkeypatch):
    assert config.parse_num_ctx(raw) is None
    if raw is None:
        monkeypatch.delenv("CI_LLM_NUM_CTX", raising=False)
    else:
        monkeypatch.setenv("CI_LLM_NUM_CTX", raw)
    assert config.resolve_chat_num_ctx() == config.CHAT_CONTEXT_TOKENS == 32768


def test_a_configured_window_wins(monkeypatch):
    monkeypatch.setenv("CI_LLM_NUM_CTX", " 8192 ")

    assert config.resolve_chat_num_ctx() == 8192
