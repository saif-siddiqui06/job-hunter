"""Provider-agnostic structured-JSON generation.

Every task (screenshot/text extraction, email drafting, follow-ups) describes its output as a
JSON Schema and calls `generate_json`. Providers are interchangeable and tried in order, so the
app is never tied to one model. Calls go over plain HTTPS with `requests`; no vendor SDKs are
required.

Configuration (environment only; never sent to the browser):
    AI_PROVIDER             auto (default) | gemini | openai | ollama | none
    AI_API_KEY              key for the provider named in AI_PROVIDER
    AI_MODEL                model for the provider named in AI_PROVIDER
    GEMINI_API_KEY          primary Gemini API key
    GEMINI_BACKUP_API_KEY   optional backup Gemini API key
    GEMINI_API_KEYS         optional comma/newline-separated list of Gemini API keys
    GEMINI_MODEL            primary Gemini model (default: gemini-3.5-flash-lite)
    GEMINI_FALLBACK_MODELS  comma-separated fallback models
    GEMINI_FALLBACK_MODEL   legacy single fallback model env var
    OPENAI_API_KEY, OPENAI_MODEL, OPENAI_BASE_URL
    OLLAMA_URL, OLLAMA_MODEL, OLLAMA_VISION_MODEL
"""
import base64
import hashlib
import json
import logging
import os
import re
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Optional

import requests

logger = logging.getLogger(__name__)

AUTO_ORDER = ("gemini", "ollama", "openai")  # free tier first, then local, then paid
DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite"
DEFAULT_GEMINI_FALLBACKS = ("gemini-3.1-flash-lite", "gemini-4-hydrogen")
PROBE_CACHE_SECONDS = 30
RESPONSE_CACHE_TTL_SECONDS = 900  # 15 min SHA-256 response cache (saves duplicate calls)
RESPONSE_CACHE_MAX_ENTRIES = 128

USER_MESSAGES = {
    "not_configured": "AI generation is not configured. Add GEMINI_API_KEY on the server.",
    "api_key_invalid": "Your Gemini API key was rejected or expired. Update GEMINI_API_KEY in the server .env and reload.",
    "quota_exceeded": "Gemini quota or rate limit was reached. Try again shortly or add a backup key in GEMINI_API_KEYS.",
    "model_unavailable": "The configured Gemini model could not be found. Check GEMINI_MODEL on the server.",
    "timeout": "The AI service took too long to respond. Try again in a moment.",
    "blocked": "The AI service refused to process this content.",
    "unavailable": "AI generation is temporarily unavailable.",
}

_status_lock = threading.Lock()
_last_outcome = {
    "status": "unknown",  # unknown | ok | error
    "code": None,
    "provider": None,
    "model": None,
    "message": None,
    "checkedAt": None,
}
_probe_cache = {"at": 0.0, "data": None}
_response_cache = OrderedDict()
_usage_stats = {
    "requests": 0,
    "cacheHits": 0,
    "promptTokens": 0,
    "outputTokens": 0,
    "totalTokens": 0,
    "estimatedTokensSaved": 0,
}


class AIUnavailable(Exception):
    """No provider could produce a valid response. The message is safe to show to users."""

    def __init__(self, message=None, code="unavailable", provider=None):
        self.code = code or "unavailable"
        self.provider = provider
        super().__init__(message or USER_MESSAGES.get(self.code, USER_MESSAGES["unavailable"]))


class ProviderError(Exception):
    def __init__(self, message, code="unavailable", status_code=None):
        super().__init__(message)
        self.code = code
        self.status_code = status_code


@dataclass
class StructuredRequest:
    system: str
    prompt: str
    schema: dict
    schema_name: str
    image: Optional[bytes] = None
    image_mime: Optional[str] = None
    max_output_tokens: int = 1200
    low_cost: bool = False
    cache: bool = True


def _utc_now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def _env(name, default=""):
    return (os.environ.get(name) or default).strip()


def _selected_provider():
    return _env("AI_PROVIDER", "auto").lower()


def _setting(provider, name, default=""):
    """Per-provider setting, falling back to the generic AI_* variable when that provider is selected."""
    value = _env(f"{provider.upper()}_{name}")
    if not value and _selected_provider() == provider:
        value = _env(f"AI_{name}")
    return value or default


def _split_csv(value):
    return [item.strip() for item in re.split(r"[,\n;]+", value or "") if item.strip()]


def _gemini_api_keys():
    """Returns deduplicated Gemini API keys in priority order."""
    keys = []
    for raw in (
        _split_csv(_env("GEMINI_API_KEYS")),
        [_setting("gemini", "API_KEY")],
        [_env("GEMINI_BACKUP_API_KEY")],
    ):
        for key in raw:
            if key and key not in keys:
                keys.append(key)
    return keys


def _gemini_models():
    """Returns deduplicated Gemini model chain in priority order."""
    primary = _setting("gemini", "MODEL", DEFAULT_GEMINI_MODEL)
    configured_fallbacks = _split_csv(_env("GEMINI_FALLBACK_MODELS"))
    legacy_fallback = _env("GEMINI_FALLBACK_MODEL")
    extras = configured_fallbacks or ([legacy_fallback] if legacy_fallback else list(DEFAULT_GEMINI_FALLBACKS))
    models = []
    for name in [primary, *extras]:
        clean = (name or "").strip().removeprefix("models/")
        if clean and clean not in models:
            models.append(clean)
    return models


def _redact(text, secrets=()):
    sanitized = str(text or "")
    for secret in secrets:
        if secret and len(secret) >= 6:
            sanitized = sanitized.replace(secret, "[REDACTED]")
    return sanitized


def _extract_error_detail(response):
    """Extracts a concise, safe summary from a provider error response."""
    try:
        payload = response.json()
        err = payload.get("error") if isinstance(payload, dict) else None
        if isinstance(err, dict):
            status = err.get("status") or ""
            message = err.get("message") or ""
            details = err.get("details") or []
            reason = next((d.get("reason") for d in details if isinstance(d, dict) and d.get("reason")), "")
            parts = [p for p in (reason, status, message) if p]
            if parts:
                return " | ".join(parts)[:300]
    except ValueError:
        pass
    return (response.text or "")[:300]


def _compact_prompt(text):
    """Collapses excess blank lines & trailing spaces to shave wasted input tokens without altering meaning."""
    if not text:
        return ""
    lines = [re.sub(r"[ \t]+", " ", line).strip() for line in text.replace("\r\n", "\n").splitlines()]
    return re.sub(r"\n{3,}", "\n\n", "\n".join(lines)).strip()


def _request_cache_key(request):
    h = hashlib.sha256()
    h.update(request.schema_name.encode("utf-8"))
    h.update(b"\0")
    h.update(_compact_prompt(request.system).encode("utf-8"))
    h.update(b"\0")
    h.update(_compact_prompt(request.prompt).encode("utf-8"))
    h.update(b"\0")
    h.update(b"low" if request.low_cost else b"std")
    if request.image:
        h.update(b"\0")
        h.update(hashlib.sha256(request.image).digest())
    return h.hexdigest()


def _cache_get(key):
    with _status_lock:
        entry = _response_cache.get(key)
        if not entry:
            return None
        ts, data, provider, est_tokens = entry
        if (time.monotonic() - ts) > RESPONSE_CACHE_TTL_SECONDS:
            _response_cache.pop(key, None)
            return None
        _response_cache.move_to_end(key)
        _usage_stats["cacheHits"] += 1
        _usage_stats["estimatedTokensSaved"] += est_tokens
        return data, provider


def _cache_put(key, data, provider, est_tokens):
    with _status_lock:
        _response_cache[key] = (time.monotonic(), data, provider, est_tokens)
        _response_cache.move_to_end(key)
        while len(_response_cache) > RESPONSE_CACHE_MAX_ENTRIES:
            _response_cache.popitem(last=False)


def _record_usage(prompt_tokens=0, output_tokens=0, total_tokens=0):
    with _status_lock:
        _usage_stats["requests"] += 1
        _usage_stats["promptTokens"] += int(prompt_tokens or 0)
        _usage_stats["outputTokens"] += int(output_tokens or 0)
        _usage_stats["totalTokens"] += int(total_tokens or (int(prompt_tokens or 0) + int(output_tokens or 0)))


def _estimate_tokens(request):
    chars = len(request.system or "") + len(request.prompt or "") + (258 if request.image else 0)
    return max(120, chars // 4 + 120)


def _classify_gemini_error(status_code, detail):
    upper = (detail or "").upper()
    if status_code in (401, 403) or any(
        token in upper
        for token in ("API_KEY_INVALID", "API KEY NOT VALID", "API KEY EXPIRED", "API_KEY_EXPIRED", "UNAUTHENTICATED", "PERMISSION_DENIED")
    ):
        return "api_key_invalid"
    if status_code == 429 or "RESOURCE_EXHAUSTED" in upper or "QUOTA" in upper or "RATE LIMIT" in upper:
        return "quota_exceeded"
    if status_code == 404 or "NOT_FOUND" in upper or "IS NOT FOUND" in upper:
        return "model_unavailable"
    if status_code == 400 and any(
        token in upper
        for token in ("SCHEMA", "PROPERTYORDERING", "GENERATIONCONFIG", "RESPONSE_SCHEMA", "ADDITIONALPROPERTIES", "RESPONSEMIMETYPE", "THINKING")
    ):
        return "schema_error"
    if status_code in (500, 502, 503, 504):
        return "server_error"
    return "unavailable"


def _parse_json(text, provider):
    if not text:
        raise ProviderError(f"{provider} returned an empty response", code="invalid_response")
    text = text.strip()
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*", "", text, flags=re.IGNORECASE)
        text = re.sub(r"\s*```$", "", text)
    if not text.startswith("{"):
        start = text.find("{")
        end = text.rfind("}")
        if start != -1 and end > start:
            text = text[start : end + 1]
    try:
        data = json.loads(text)
    except ValueError as exc:
        raise ProviderError(f"{provider} returned invalid JSON", code="invalid_response") from exc
    if not isinstance(data, dict):
        raise ProviderError(f"{provider} returned JSON that is not an object", code="invalid_response")
    return data


def _post(url, provider, secrets=(), **kwargs):
    try:
        response = requests.post(url, **kwargs)
    except requests.Timeout as exc:
        raise ProviderError(f"{provider} request timed out", code="timeout") from exc
    except requests.RequestException as exc:
        raise ProviderError(f"{provider} request failed: {exc.__class__.__name__}", code="network_error") from exc
    if response.status_code >= 400:
        detail = _redact(_extract_error_detail(response), secrets)
        code = _classify_gemini_error(response.status_code, detail) if provider == "Gemini" else (
            "quota_exceeded" if response.status_code == 429 else
            "api_key_invalid" if response.status_code in (401, 403) else
            "model_unavailable" if response.status_code == 404 else
            "server_error" if response.status_code >= 500 else "unavailable"
        )
        raise ProviderError(f"{provider} HTTP {response.status_code}: {detail}", code=code, status_code=response.status_code)
    try:
        return response.json()
    except ValueError as exc:
        raise ProviderError(f"{provider} returned a non-JSON body", code="invalid_response") from exc


def to_gemini_schema(schema):
    """JSON Schema subset -> Gemini's OpenAPI-style responseSchema (uppercase types, `nullable`)."""
    result = {}
    schema_type = schema.get("type")
    if isinstance(schema_type, list):
        non_null = [t for t in schema_type if t != "null"]
        schema_type = non_null[0] if non_null else "string"
        result["nullable"] = True
    if schema_type:
        result["type"] = schema_type.upper()
    for key in ("description", "enum"):
        if key in schema:
            result[key] = schema[key]
    if "properties" in schema:
        result["properties"] = {name: to_gemini_schema(sub) for name, sub in schema["properties"].items()}
        result["required"] = list(schema.get("required", []))
        result["propertyOrdering"] = list(schema["properties"])
    if "items" in schema:
        result["items"] = to_gemini_schema(schema["items"])
    return result


def _record_outcome(status, code=None, provider=None, model=None, message=None):
    with _status_lock:
        _last_outcome.update({
            "status": status,
            "code": code,
            "provider": provider,
            "model": model,
            "message": message,
            "checkedAt": _utc_now(),
        })


class Provider:
    name = ""
    supports_vision = True
    last_model = None

    def is_configured(self):
        raise NotImplementedError

    def can_handle(self, request):
        return self.is_configured() and (request.image is None or self.supports_vision)

    def generate_json(self, request):
        raise NotImplementedError


class GeminiProvider(Provider):
    name = "gemini"
    base_url = "https://generativelanguage.googleapis.com/v1beta/models"

    def is_configured(self):
        return bool(_gemini_api_keys())

    def _call(self, model, request, api_key, use_schema=True):
        parts = []
        if request.image is not None:
            parts.append({"inlineData": {"mimeType": request.image_mime, "data": base64.b64encode(request.image).decode("ascii")}})
        parts.append({"text": _compact_prompt(request.prompt)})

        system_text = _compact_prompt(request.system)
        # Tight output token cap avoids paying for runaway generation or unused 8,192-token floor.
        token_cap = max(256, min(int(request.max_output_tokens or 1200), 4096))
        gen_config = {
            "responseMimeType": "application/json",
            "temperature": 0.25 if request.low_cost else 0.3,
            "maxOutputTokens": token_cap,
        }
        if use_schema:
            gen_config["responseSchema"] = to_gemini_schema(request.schema)
            if request.low_cost:
                # Minimize thinking overhead on simple structured tasks (retried without it on HTTP 400).
                gen_config["thinkingConfig"] = {"thinkingBudget": 0}
        else:
            system_text = (
                f"{system_text}\n\n"
                f"Return ONLY valid JSON matching:\n{json.dumps(request.schema, separators=(',', ':'))}"
            )

        body = {
            "systemInstruction": {"parts": [{"text": system_text}]},
            "contents": [{"role": "user", "parts": parts}],
            "generationConfig": gen_config,
        }
        payload = _post(
            f"{self.base_url}/{model}:generateContent",
            "Gemini",
            secrets=(api_key,),
            headers={"x-goog-api-key": api_key},
            json=body,
            timeout=(5, 60),
        )
        usage = payload.get("usageMetadata") or {}
        if usage:
            _record_usage(
                usage.get("promptTokenCount", 0),
                usage.get("candidatesTokenCount", 0),
                usage.get("totalTokenCount", 0),
            )
        candidates = payload.get("candidates") or []
        if not candidates:
            reason = (payload.get("promptFeedback") or {}).get("blockReason", "no candidates")
            code = "blocked" if reason and reason != "no candidates" else "invalid_response"
            raise ProviderError(f"Gemini returned no answer ({reason})", code=code)

        candidate = candidates[0]
        finish_reason = candidate.get("finishReason") or ""
        if finish_reason in ("SAFETY", "PROHIBITED_CONTENT", "RECITATION"):
            raise ProviderError(f"Gemini blocked the response ({finish_reason})", code="blocked")
        parts = (candidate.get("content") or {}).get("parts") or []
        text = "".join(part.get("text", "") for part in parts if not part.get("thought"))
        if finish_reason == "MAX_TOKENS" and not text.strip():
            raise ProviderError("Gemini hit MAX_TOKENS with empty output", code="invalid_response")
        return _parse_json(text, "Gemini")

    def generate_json(self, request):
        keys = _gemini_api_keys()
        models = _gemini_models()
        if not keys:
            raise ProviderError("Gemini API key is not configured", code="not_configured")

        last_error = None
        for key_index, api_key in enumerate(keys, start=1):
            key_rejected = False
            for model in models:
                try:
                    data = self._call(model, request, api_key, use_schema=True)
                    self.last_model = model
                    return data
                except ProviderError as exc:
                    last_error = exc
                    if exc.code == "blocked":
                        raise
                    if exc.code == "api_key_invalid":
                        logger.warning("Gemini key #%d rejected on %s (%s)", key_index, model, exc)
                        key_rejected = True
                        break
                    if exc.code == "schema_error":
                        logger.info("Gemini %s rejected responseSchema; retrying in plain JSON mode", model)
                        try:
                            data = self._call(model, request, api_key, use_schema=False)
                            self.last_model = model
                            return data
                        except ProviderError as retry_exc:
                            last_error = retry_exc
                            if retry_exc.code == "blocked":
                                raise
                            if retry_exc.code == "api_key_invalid":
                                key_rejected = True
                                break
                            continue
                    if exc.code in ("quota_exceeded", "model_unavailable", "server_error", "timeout", "network_error", "invalid_response"):
                        logger.info("Gemini %s failed (%s), trying next fallback", model, exc.code)
                        if exc.code == "server_error":
                            time.sleep(0.25)
                        continue
                    raise
            if key_rejected and key_index < len(keys):
                logger.info("Rotating from Gemini key #%d to backup key #%d", key_index, key_index + 1)
                continue
        raise last_error or ProviderError("Gemini failed", code="unavailable")

    def probe_keys(self):
        """Zero-token health check against the Gemini models metadata endpoint."""
        keys = _gemini_api_keys()
        models = _gemini_models()
        if not keys:
            return {"status": "not_configured", "code": "not_configured", "message": USER_MESSAGES["not_configured"], "keysChecked": 0, "workingKeys": 0, "activeModel": None}

        working_keys = 0
        active_model = None
        last_code = "unavailable"
        last_detail = ""
        for key_index, api_key in enumerate(keys, start=1):
            key_ok = False
            for model in models:
                try:
                    response = requests.get(
                        f"{self.base_url}/{model}",
                        headers={"x-goog-api-key": api_key},
                        timeout=(5, 10),
                    )
                except requests.Timeout:
                    last_code = "timeout"
                    last_detail = "Connection to Gemini timed out."
                    break
                except requests.RequestException as exc:
                    last_code = "network_error"
                    last_detail = f"Network error: {exc.__class__.__name__}"
                    break

                if response.status_code < 400:
                    key_ok = True
                    active_model = active_model or model
                    break

                detail = _redact(_extract_error_detail(response), (api_key,))
                code = _classify_gemini_error(response.status_code, detail)
                last_code = code
                last_detail = f"HTTP {response.status_code}"
                if code == "api_key_invalid":
                    logger.warning("Gemini probe key #%d invalid: %s", key_index, detail)
                    break
                if code == "model_unavailable":
                    continue
                if code == "quota_exceeded":
                    break
            if key_ok:
                working_keys += 1

        if working_keys > 0:
            _record_outcome("ok", code=None, provider="gemini", model=active_model, message=None)
            return {
                "status": "ok",
                "code": None,
                "message": f"Gemini is ready ({active_model})." + (f" {working_keys}/{len(keys)} keys working." if len(keys) > 1 else ""),
                "keysChecked": len(keys),
                "workingKeys": working_keys,
                "activeModel": active_model,
            }

        message = USER_MESSAGES.get(last_code, USER_MESSAGES["unavailable"])
        _record_outcome("error", code=last_code, provider="gemini", model=None, message=message)
        return {
            "status": "error",
            "code": last_code,
            "message": message,
            "detail": last_detail,
            "keysChecked": len(keys),
            "workingKeys": 0,
            "activeModel": None,
        }


class OpenAIProvider(Provider):
    name = "openai"

    def is_configured(self):
        return bool(_setting("openai", "API_KEY"))

    def generate_json(self, request):
        content = [{"type": "text", "text": request.prompt}]
        if request.image is not None:
            data_url = f"data:{request.image_mime};base64,{base64.b64encode(request.image).decode('ascii')}"
            content.append({"type": "image_url", "image_url": {"url": data_url, "detail": "high"}})
        model = _setting("openai", "MODEL", "gpt-5-mini")
        body = {
            "model": model,
            "messages": [{"role": "system", "content": request.system}, {"role": "user", "content": content}],
            "response_format": {
                "type": "json_schema",
                "json_schema": {"name": request.schema_name, "strict": True, "schema": request.schema},
            },
            "max_completion_tokens": max(request.max_output_tokens, 6000),
        }
        api_key = _setting("openai", "API_KEY")
        base_url = _env("OPENAI_BASE_URL", "https://api.openai.com/v1").rstrip("/")
        payload = _post(
            f"{base_url}/chat/completions",
            "OpenAI",
            secrets=(api_key,),
            headers={"Authorization": f"Bearer {api_key}"},
            json=body,
            timeout=(5, 90),
        )
        message = ((payload.get("choices") or [{}])[0]).get("message") or {}
        if message.get("refusal"):
            raise ProviderError("OpenAI refused the request", code="blocked")
        self.last_model = model
        return _parse_json(message.get("content"), "OpenAI")


class OllamaProvider(Provider):
    """Local models. Text-only unless OLLAMA_VISION_MODEL (e.g. llama3.2-vision) is set."""

    name = "ollama"

    @property
    def supports_vision(self):
        return bool(_env("OLLAMA_VISION_MODEL"))

    def is_configured(self):
        # Opt-in: probing a local server that isn't running costs ~2 s per request on Windows.
        return bool(_env("OLLAMA_URL") or _env("OLLAMA_MODEL") or _env("OLLAMA_VISION_MODEL") or _selected_provider() == "ollama")

    def _base_url(self):
        url = _env("OLLAMA_URL", "http://localhost:11434").rstrip("/")
        for suffix in ("/api/generate", "/api/chat"):
            if url.endswith(suffix):
                url = url[: -len(suffix)]
        return url

    def generate_json(self, request):
        user_message = {"role": "user", "content": request.prompt}
        model = _setting("ollama", "MODEL", "llama3.1")
        if request.image is not None:
            user_message["images"] = [base64.b64encode(request.image).decode("ascii")]
            model = _env("OLLAMA_VISION_MODEL")
        payload = _post(
            f"{self._base_url()}/api/chat",
            "Ollama",
            json={
                "model": model,
                "messages": [{"role": "system", "content": request.system}, user_message],
                "format": request.schema,
                "stream": False,
                "options": {"temperature": 0.3},
            },
            timeout=(2, 120),
        )
        self.last_model = model
        return _parse_json((payload.get("message") or {}).get("content"), "Ollama")


PROVIDERS = {provider.name: provider for provider in (GeminiProvider(), OpenAIProvider(), OllamaProvider())}


def provider_chain():
    selected = _selected_provider()
    if selected == "none":
        return []
    if selected in PROVIDERS:
        return [PROVIDERS[selected]]
    return [PROVIDERS[name] for name in AUTO_ORDER]


def is_available(require_vision=False):
    return any(p.is_configured() and (p.supports_vision or not require_vision) for p in provider_chain())


def _user_message_for(code):
    return USER_MESSAGES.get(code, USER_MESSAGES["unavailable"])


def generate_json(request):
    """Returns (data, provider_name). Checks SHA-256 response cache first to save API tokens."""
    cache_key = _request_cache_key(request) if request.cache else None
    if cache_key:
        hit = _cache_get(cache_key)
        if hit is not None:
            return hit

    candidates = [provider for provider in provider_chain() if provider.can_handle(request)]
    if not candidates:
        message = _user_message_for("not_configured")
        _record_outcome("error", code="not_configured", message=message)
        raise AIUnavailable(message, code="not_configured")

    last_error = None
    last_provider = None
    for provider in candidates:
        try:
            data = provider.generate_json(request)
            _record_outcome("ok", code=None, provider=provider.name, model=provider.last_model, message=None)
            if cache_key:
                _cache_put(cache_key, data, provider.name, _estimate_tokens(request))
            return data, provider.name
        except ProviderError as exc:
            last_error = exc
            last_provider = provider.name
            logger.warning("AI provider %s failed [%s]: %s", provider.name, exc.code, exc)

    code = last_error.code if last_error and last_error.code in USER_MESSAGES else "unavailable"
    message = _user_message_for(code)
    _record_outcome("error", code=code, provider=last_provider, message=message)
    raise AIUnavailable(message, code=code, provider=last_provider)


def get_status(probe=False, force_probe=False):
    """Returns safe AI configuration and health info (never exposes API keys)."""
    chain = provider_chain()
    configured = [p.name for p in chain if p.is_configured()]
    gemini = PROVIDERS["gemini"]
    with _status_lock:
        last = dict(_last_outcome)
        usage = dict(_usage_stats)

    result = {
        "configured": bool(configured),
        "providers": configured,
        "selected": _selected_provider(),
        "geminiKeyCount": len(_gemini_api_keys()),
        "geminiModels": _gemini_models(),
        "status": "not_configured" if not configured else last["status"],
        "code": "not_configured" if not configured else last["code"],
        "message": USER_MESSAGES["not_configured"] if not configured else last["message"],
        "activeModel": last["model"],
        "checkedAt": last["checkedAt"],
        "tokenUsage": usage,
    }

    if probe and gemini in chain:
        now = time.monotonic()
        cached = _probe_cache["data"]
        if not force_probe and cached and (now - _probe_cache["at"]) < PROBE_CACHE_SECONDS:
            probe_info = cached
        else:
            probe_info = gemini.probe_keys()
            _probe_cache["at"] = now
            _probe_cache["data"] = probe_info
        result.update({
            "status": probe_info["status"],
            "code": probe_info["code"],
            "message": probe_info["message"],
            "activeModel": probe_info.get("activeModel"),
            "keysChecked": probe_info.get("keysChecked", 0),
            "workingKeys": probe_info.get("workingKeys", 0),
            "checkedAt": _utc_now(),
        })
    elif configured and result["status"] == "unknown":
        result["status"] = "configured"
        result["message"] = f"Ready ({configured[0]})."

    return result
