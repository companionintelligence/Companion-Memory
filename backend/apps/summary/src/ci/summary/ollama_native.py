"""
Chat requests to Ollama over its native API, with the context window named.

The agents run on pydantic-ai's OpenAI chat model. Ollama's OpenAI-compatible
`/v1/chat/completions` takes no `num_ctx`: every summary loaded the chat model at
the server's default window (4096 tokens on an 8 GB card). Chat asks for 32768 to
fit its tools. Ollama reloads a model to change its window but only once nothing
is running on it, so while summaries had work a chat turn waited for a reload that
never came.

`OllamaNativeTransport` sits under the OpenAI client. It sends the request the
client builds to `/api/chat` with `options.num_ctx` and hands the answer back in
the Chat Completions shape the client reads. The agents, their output modes, the
prompted fallback and the timeouts above it are unchanged. pydantic-ai's own
`OllamaModel` uses the OpenAI-compatible API, so it can't name the window either.

Only a non-streaming `POST .../chat/completions` is rewritten. Anything else the
client sends goes through as it was.
"""

from __future__ import annotations

import json
import time
import uuid
from typing import Any

import httpx
import structlog

from .config import ollama_native_base, resolve_chat_num_ctx

logger = structlog.get_logger()

# OpenAI request fields that are Ollama options under the same name.
_SAME_NAME_OPTIONS = (
    "temperature",
    "top_p",
    "seed",
    "presence_penalty",
    "frequency_penalty",
)


def _text(content: Any) -> str:
    """A message's text: the string itself, else its text parts joined."""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(
            str(part.get("text", ""))
            for part in content
            if isinstance(part, dict) and part.get("type") == "text"
        )
    return ""


def _images(content: Any) -> list[str]:
    """Base64 images from `image_url` parts that carry a data URL."""
    if not isinstance(content, list):
        return []
    images = []
    for part in content:
        if not isinstance(part, dict) or part.get("type") != "image_url":
            continue
        url = str((part.get("image_url") or {}).get("url", ""))
        if url.startswith("data:") and "," in url:
            images.append(url.split(",", 1)[1])
    return images


def _arguments(raw: Any) -> dict[str, Any]:
    """Tool-call arguments as the object Ollama wants; the OpenAI shape carries a JSON string."""
    if isinstance(raw, dict):
        return raw
    try:
        parsed = json.loads(raw) if isinstance(raw, str) and raw.strip() else {}
    except json.JSONDecodeError:
        return {}
    return parsed if isinstance(parsed, dict) else {}


def _native_messages(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    tool_names: dict[str, str] = {}
    native = []
    for message in messages:
        role = message.get("role")
        out: dict[str, Any] = {
            "role": "system" if role == "developer" else role,
            "content": _text(message.get("content")),
        }
        images = _images(message.get("content"))
        if images:
            out["images"] = images
        calls = message.get("tool_calls") or []
        if calls:
            out["tool_calls"] = []
            for call in calls:
                function = call.get("function") or {}
                name = str(function.get("name", ""))
                if call.get("id"):
                    tool_names[str(call["id"])] = name
                out["tool_calls"].append(
                    {
                        "function": {
                            "name": name,
                            "arguments": _arguments(function.get("arguments")),
                        }
                    }
                )
        if role == "tool" and message.get("tool_call_id") in tool_names:
            out["tool_name"] = tool_names[message["tool_call_id"]]
        native.append(out)
    return native


def _think(body: dict[str, Any]) -> bool | str | None:
    """
    Ollama's `think` for the request, read the way its OpenAI-compatible endpoint
    reads it: from `reasoning_effort` only. That endpoint drops
    `chat_template_kwargs`, so the agents' `enable_thinking: False` never reached
    Ollama and a model that thinks by default kept thinking. Leave it so: with
    `think: false`, nemotron-3-nano on Ollama 0.30.8 ignores the `format` schema
    and answers in prose, which fails every structured summary.
    """
    effort = body.get("reasoning_effort")
    if effort == "none":
        return False
    if effort in ("low", "medium", "high"):
        return str(effort)
    return None


def to_native_chat(body: dict[str, Any], num_ctx: int) -> dict[str, Any]:
    """An OpenAI Chat Completions request as an Ollama `/api/chat` request that names `num_ctx`."""
    options: dict[str, Any] = {"num_ctx": num_ctx}
    max_tokens = body.get("max_completion_tokens") or body.get("max_tokens")
    if max_tokens:
        options["num_predict"] = max_tokens
    for name in _SAME_NAME_OPTIONS:
        if body.get(name) is not None:
            options[name] = body[name]
    stop = body.get("stop")
    if stop:
        options["stop"] = [stop] if isinstance(stop, str) else list(stop)

    native: dict[str, Any] = {
        "model": body.get("model"),
        "messages": _native_messages(body.get("messages") or []),
        "stream": False,
        "options": options,
    }

    response_format = body.get("response_format") or {}
    if response_format.get("type") == "json_schema":
        native["format"] = (response_format.get("json_schema") or {}).get(
            "schema"
        ) or "json"
    elif response_format.get("type") == "json_object":
        native["format"] = "json"

    if body.get("tools"):
        native["tools"] = body["tools"]

    think = _think(body)
    if think is not None:
        native["think"] = think

    return native


def to_chat_completion(native: dict[str, Any]) -> dict[str, Any]:
    """An Ollama `/api/chat` answer in the Chat Completions shape the OpenAI client reads."""
    message = native.get("message") or {}
    tool_calls = [
        {
            "id": str(call.get("id") or f"call_{index}"),
            "type": "function",
            "function": {
                "name": str((call.get("function") or {}).get("name", "")),
                "arguments": json.dumps(
                    (call.get("function") or {}).get("arguments") or {}
                ),
            },
        }
        for index, call in enumerate(message.get("tool_calls") or [])
    ]
    reply: dict[str, Any] = {
        "role": "assistant",
        "content": message.get("content") or "",
    }
    if tool_calls:
        reply["tool_calls"] = tool_calls
    if message.get("thinking"):
        # Where Ollama's own OpenAI-compatible endpoint puts it.
        reply["reasoning"] = message["thinking"]

    if tool_calls:
        finish_reason = "tool_calls"
    elif native.get("done_reason") == "length":
        finish_reason = "length"
    else:
        finish_reason = "stop"

    prompt_tokens = int(native.get("prompt_eval_count") or 0)
    completion_tokens = int(native.get("eval_count") or 0)
    return {
        "id": f"chatcmpl-{uuid.uuid4().hex}",
        "object": "chat.completion",
        "created": int(time.time()),
        "model": native.get("model") or "",
        "choices": [
            {
                "index": 0,
                "message": reply,
                "finish_reason": finish_reason,
                "logprobs": None,
            }
        ],
        "usage": {
            "prompt_tokens": prompt_tokens,
            "completion_tokens": completion_tokens,
            "total_tokens": prompt_tokens + completion_tokens,
        },
    }


def _openai_error(response: httpx.Response) -> dict[str, Any]:
    """Ollama's `{"error": "..."}` in the shape the OpenAI client reads its message from."""
    try:
        detail = response.json().get("error")
    except (ValueError, AttributeError):
        detail = None
    message = (
        detail
        if isinstance(detail, str) and detail
        else response.text or response.reason_phrase
    )
    return {
        "error": {"message": message, "type": "api_error", "param": None, "code": None}
    }


class _EnvironmentTransport(httpx.AsyncBaseTransport):
    """
    The network under the native transport, routed as a plain `httpx.AsyncClient`
    routes it: through HTTP_PROXY, HTTPS_PROXY or ALL_PROXY unless NO_PROXY names
    the host. A client handed its own transport reads none of those variables, so
    an inner client that does picks the route for each request.
    """

    def __init__(self) -> None:
        self._client = httpx.AsyncClient()

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        return await self._client.send(request, stream=True)

    async def aclose(self) -> None:
        await self._client.aclose()


def _network_transport() -> httpx.AsyncBaseTransport:
    return _EnvironmentTransport()


class OllamaNativeTransport(httpx.AsyncBaseTransport):
    """Sends the OpenAI client's chat requests to Ollama's `/api/chat` with `num_ctx`; see the module doc."""

    def __init__(
        self,
        native_base: str,
        num_ctx: int,
        inner: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self.native_base = native_base.rstrip("/")
        self.num_ctx = num_ctx
        self._inner = inner or _network_transport()

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        if request.method != "POST" or not request.url.path.endswith(
            "/chat/completions"
        ):
            return await self._inner.handle_async_request(request)

        body = json.loads(await request.aread() or b"{}")
        if body.get("stream"):
            return await self._inner.handle_async_request(request)

        headers = {
            name: value
            for name, value in request.headers.items()
            if name.lower() not in ("host", "content-length", "content-type")
        }
        native_request = httpx.Request(
            "POST",
            f"{self.native_base}/api/chat",
            headers=headers,
            json=to_native_chat(body, self.num_ctx),
            # The timeouts the client set for this request.
            extensions=request.extensions,
        )
        response = await self._inner.handle_async_request(native_request)
        try:
            await response.aread()
        finally:
            await response.aclose()

        if response.is_error:
            payload = _openai_error(response)
        else:
            payload = to_chat_completion(response.json())
        return httpx.Response(response.status_code, json=payload, request=request)

    async def aclose(self) -> None:
        await self._inner.aclose()


def chat_http_client(timeout: float) -> httpx.AsyncClient:
    """
    The HTTP client for the agents' OpenAI provider: on Ollama, one that talks to
    its native API with the shared window; on any other backend, a plain one.
    """
    native_base = ollama_native_base()
    if native_base is None:
        return httpx.AsyncClient(timeout=timeout)

    num_ctx = resolve_chat_num_ctx()
    logger.info("ollama_native_chat", base=native_base, num_ctx=num_ctx)
    return httpx.AsyncClient(
        timeout=timeout, transport=OllamaNativeTransport(native_base, num_ctx)
    )


__all__ = [
    "OllamaNativeTransport",
    "chat_http_client",
    "to_chat_completion",
    "to_native_chat",
]
