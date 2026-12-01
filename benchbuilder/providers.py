"""Chat adapters with bounded responses and transport retries."""

import json
import os
import socket
import time
from dataclasses import dataclass
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from .costs import PRICE_KEYS

from .schema import identifier, number, obj, require, strict_json, string

PROVIDERS = ("openai", "openai-compatible", "anthropic", "replay")
DEFAULTS = {"openai": "https://api.openai.com/v1", "anthropic": "https://api.anthropic.com/v1"}
TRANSIENT = {408, 429, 500, 502, 503, 504}
ERROR_CODES = frozenset({
    "authentication_error", "context_length_exceeded", "insufficient_quota", "invalid_api_key",
    "invalid_request_error", "model_not_found", "not_found_error", "overloaded_error",
    "permission_error", "rate_limit_error", "rate_limit_exceeded", "unsupported_parameter", "unsupported_value",
})


class ProviderError(RuntimeError):
    pass


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


@dataclass
class Reply:
    text: str
    latency_ms: float
    input_tokens: int | None = None
    output_tokens: int | None = None
    attempts: int = 1
    finish_reason: str | None = None


def visible_ascii(text):
    return all(33 <= ord(char) <= 126 for char in text)


def safe_error_code(response):
    try:
        error = strict_json(response.read(16384)).get("error")
        for name in ("code", "type"):
            value = error.get(name)
            if isinstance(value, str) and value in ERROR_CODES:
                return f" ({value})"
    except (AttributeError, OSError, ValueError, RecursionError):
        pass
    return ""


def validate_model(config, path):
    obj(config, path, "id provider model base_url api_key api_key_env timeout_seconds retries max_tokens temperature responses " + " ".join(PRICE_KEYS), ["id", "provider"])
    identifier(config["id"], path + ".id")
    provider = config["provider"]
    require(provider in PROVIDERS, path, "unknown provider")
    if provider == "replay":
        obj(config, path, "id provider responses", ["id", "provider", "responses"])
        responses = config["responses"]
        require(isinstance(responses, dict) and 1 <= len(responses) <= 5000, path, "replay needs 1–5000 response entries")
        for prompt, answer in responses.items():
            string(prompt, path + ".responses key", 100000)
            require(isinstance(answer, str) and len(answer) <= 100000, path, "replay responses must be text up to 100000 characters")
        return
    require("responses" not in config, path, "responses is only for replay")
    string(config.get("model"), path + ".model", 160)
    if provider == "openai-compatible":
        require("base_url" in config, path, "openai-compatible requires a base URL")
    else:
        require("base_url" not in config, path, "use openai-compatible for custom Chat Completions endpoints")
    if "base_url" in config:
        base = config["base_url"]
        string(base, path + ".base_url", 2048)
        try:
            url = urlsplit(base)
            valid = (
                url.scheme in ("https", "http") and url.hostname and not url.username and not url.password
                and not url.query and not url.fragment and visible_ascii(base)
                and (url.port is None or url.port > 0)
            )
        except ValueError:
            valid = False
        require(valid, path + ".base_url", "expected an HTTP(S) base URL without embedded credentials or query parameters")
    require(not ("api_key" in config and "api_key_env" in config), path, "use either api_key or api_key_env")
    for key in ("api_key", "api_key_env"):
        if key in config:
            string(config[key], path + "." + key, 4096)
            require(visible_ascii(config[key]),
                    path + "." + key, "expected ASCII text without whitespace")
    if "timeout_seconds" in config:
        number(config["timeout_seconds"], path + ".timeout_seconds", 1, 300)
    if "retries" in config:
        number(config["retries"], path + ".retries", 0, 5, integer=True)
    if "max_tokens" in config:
        number(config["max_tokens"], path + ".max_tokens", 1, 128000, integer=True)
    if "temperature" in config:
        number(config["temperature"], path + ".temperature", 0, 1 if provider == "anthropic" else 2)
    for key in PRICE_KEYS:
        if key in config:
            number(config[key], path + "." + key, 0, 1_000_000)


class Model:
    def __init__(self, config, *, base_id=None, variant=None):
        self.config = config
        self.base_id = base_id
        self.variant = variant
        self.provider = config["provider"]
        default_env = {"openai": "OPENAI_API_KEY", "anthropic": "ANTHROPIC_API_KEY"}.get(self.provider)
        env_name = config.get("api_key_env", default_env)
        self.key = config.get("api_key") or (os.environ.get(env_name) if env_name else None)
        requires_key = "api_key_env" in config or self.provider in DEFAULTS
        if requires_key and not self.key:
            raise ProviderError(f"{config['id']}: missing provider credential")
        if self.key and not visible_ascii(self.key):
            raise ProviderError(f"{config['id']}: invalid provider credential format")

    def metadata(self):
        return {key: self.config[key] for key in ("id", "provider", "model", "max_tokens", "temperature", "timeout_seconds", "retries", *PRICE_KEYS) if key in self.config}

    def chat(self, messages, cancelled):
        if cancelled.is_set():
            raise InterruptedError
        started = time.monotonic()
        if self.provider == "replay":
            try:
                answer = self.config["responses"][messages[-1]["content"]]
            except KeyError:
                raise ProviderError("Replay fixture has no entry for this prompt") from None
            return Reply(answer, (time.monotonic() - started) * 1000, finish_reason="stop")

        base = self.config.get("base_url", DEFAULTS.get(self.provider))
        body = {"model": self.config["model"], "messages": messages}
        headers = {"Content-Type": "application/json", "Accept": "application/json"}
        if "temperature" in self.config:
            body["temperature"] = self.config["temperature"]
        if self.provider == "anthropic":
            endpoint = "/messages"
            body["messages"] = [message for message in messages if message["role"] != "system"]
            system = [message["content"] for message in messages if message["role"] == "system"]
            if system:
                body["system"] = "\n\n".join(system)
            body["max_tokens"] = self.config.get("max_tokens", 1024)
            headers.update({"x-api-key": self.key, "anthropic-version": "2023-06-01"})
        else:
            endpoint = "/chat/completions"
            if self.key:
                headers["Authorization"] = "Bearer " + self.key
            if "max_tokens" in self.config:
                key = "max_completion_tokens" if self.provider == "openai" else "max_tokens"
                body[key] = self.config["max_tokens"]
        request = Request(base.rstrip("/") + endpoint, json.dumps(body).encode(), headers)
        retries = self.config.get("retries", 2)
        opener = build_opener(NoRedirect())
        for attempt in range(1, retries + 2):
            if cancelled.is_set():
                raise InterruptedError
            delay = min(8, 0.5 * 2 ** (attempt - 1))
            try:
                with opener.open(request, timeout=self.config.get("timeout_seconds", 45)) as response:
                    payload = response.read(4 * 1024 * 1024 + 1)
                if len(payload) > 4 * 1024 * 1024:
                    raise ProviderError("Provider response exceeded 4 MiB")
                break
            except HTTPError as exc:
                status = exc.code
                retry_after = exc.headers.get("Retry-After", "")
                terminal = status not in TRANSIENT or attempt > retries
                with exc:
                    detail = safe_error_code(exc) if terminal else ""
                if retry_after.isascii() and retry_after.isdecimal() and len(retry_after) <= 5:
                    delay = max(delay, min(60, int(retry_after)))
                if terminal:
                    raise ProviderError(f"Provider returned HTTP {status}{detail}") from None
            except (URLError, OSError, socket.timeout):
                if attempt > retries:
                    raise ProviderError("Provider connection failed or timed out") from None
            if cancelled.wait(delay):
                raise InterruptedError

        try:
            output = strict_json(payload)
            usage = output.get("usage") or {}
            if self.provider == "anthropic":
                reply_text = "\n".join(block["text"] for block in output["content"] if block["type"] == "text")
                input_count, output_count = usage.get("input_tokens"), usage.get("output_tokens")
                reason = output.get("stop_reason")
            else:
                choice = output["choices"][0]
                message = choice["message"]
                reply_text = message.get("content")
                if reply_text is None:
                    reply_text = message.get("refusal")
                input_count, output_count = usage.get("prompt_tokens"), usage.get("completion_tokens")
                reason = choice.get("finish_reason")
            if not isinstance(reply_text, str):
                raise TypeError
        except (ValueError, TypeError, KeyError, IndexError, AttributeError, RecursionError):
            raise ProviderError("Provider returned an invalid or unsupported text response") from None
        return Reply(
            reply_text, (time.monotonic() - started) * 1000,
            input_count if type(input_count) is int and 0 <= input_count <= 1e12 else None,
            output_count if type(output_count) is int and 0 <= output_count <= 1e12 else None,
            attempt, reason if isinstance(reason, str) else None,
        )
