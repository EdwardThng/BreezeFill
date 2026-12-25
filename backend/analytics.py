"""PostHog client: built once per process, imported wherever an event is sent.

    from analytics import posthog_client

    if posthog_client:
        posthog_client.capture("event_name", properties={...})

`posthog_client` is None when POSTHOG_PROJECT_TOKEN is unset, so every call site
guards on it and the app boots and serves with no PostHog configuration at all.
`main.py` registers PosthogASGIMiddleware with it, which opens a context per
request and captures route exceptions; identify a doctor with
`identify_context(<account id>)` inside the request, never an email or name.

Exception messages never leave this process (see `_scrub_exception_text`): this
backend handles consultation notes, and a message can quote the text that caused
it. Types and stack frames are kept.
"""

from __future__ import annotations

import atexit
import logging
import os
from typing import Optional

from posthog import Posthog, identify_context

logger = logging.getLogger("formfill")


def _scrub_exception_text(event: Optional[dict]) -> Optional[dict]:
    """Drop the message from every exception before it is sent."""
    if event and event.get("event") == "$exception":
        for item in (event.get("properties") or {}).get("$exception_list") or []:
            if isinstance(item, dict) and "value" in item:
                item["value"] = ""
    return event


def _build() -> Optional[Posthog]:
    token = os.environ.get("POSTHOG_PROJECT_TOKEN", "").strip()
    if not token:
        # A warning, never an error: a missing key must not stop the app booting.
        if os.environ.get("VERCEL_ENV") != "production":
            logger.warning(
                "POSTHOG_PROJECT_TOKEN variable required by PostHog is missing or "
                "un-configured, this causes events to be silently missed. This error "
                "stops appearing once POSTHOG_PROJECT_TOKEN is configured"
            )
        return None
    client = Posthog(
        token,
        host=os.environ.get("POSTHOG_HOST", "").strip() or None,
        enable_exception_autocapture=True,
        before_send=_scrub_exception_text,
        # AI Observability: keep prompts and completions out of PostHog. The
        # model sees consultation-note text and CLAUDE.md forbids PHI in
        # traces. Only drops $ai_input / $ai_output_choices; tokens, cost,
        # latency and model are still recorded. Set False to capture content.
        privacy_mode=True,
    )
    atexit.register(client.shutdown)
    return client


posthog_client: Optional[Posthog] = _build()


def _build_log_export():
    """OTLP log export to PostHog Logs, attached to `ops_logger` only.

    Needs the token and the host (the region is never guessed). Missing either,
    or missing OpenTelemetry packages, leaves `ops_logger` a silent no-op. Never raises.
    """
    if posthog_client is None:
        return None
    token = os.environ.get("POSTHOG_PROJECT_TOKEN", "").strip()
    host = os.environ.get("POSTHOG_HOST", "").strip().rstrip("/")
    if not token or not host:
        return None
    try:
        from opentelemetry.exporter.otlp.proto.http._log_exporter import OTLPLogExporter
        from opentelemetry.sdk._logs import LoggerProvider, LoggingHandler
        from opentelemetry.sdk._logs.export import BatchLogRecordProcessor
        from opentelemetry.sdk.resources import Resource

        provider = LoggerProvider(
            resource=Resource.create(
                {"service.name": "formfill-backend", "deployment.environment": os.environ.get("VERCEL_ENV", "local")}
            )
        )
        provider.add_log_record_processor(
            BatchLogRecordProcessor(
                OTLPLogExporter(
                    endpoint=f"{host}/i/v1/logs",
                    headers={"Authorization": f"Bearer {token}"},
                )
            )
        )
        # Only this dedicated logger gets the handler. It is deliberately not
        # attached to the root or "formfill" loggers, so only the lines written
        # through `ops_logger` leave the process.
        ops_logger.addHandler(LoggingHandler(level=logging.INFO, logger_provider=provider))
        return provider
    except Exception:  # noqa: BLE001 - log export must never stop the app booting
        return None


# Dedicated logger for lines exported to PostHog Logs. Message text and
# attributes are metadata only (counts, kinds, exception types): never patient
# data, a name or an email, same rule as events.
ops_logger = logging.getLogger("formfill.posthog_logs")
ops_logger.setLevel(logging.INFO)
ops_logger.propagate = False
ops_logger.addHandler(logging.NullHandler())
_log_provider = _build_log_export()


def flush_logs(timeout_ms: int = 3000) -> None:
    """Send queued log lines. Call at shutdown only; a no-op without log export."""
    if _log_provider is None:
        return
    try:
        _log_provider.force_flush(timeout_ms)
    except Exception:  # noqa: BLE001
        pass


def identify_user(account_id: str) -> None:
    """Attribute the rest of this request (events and exceptions) to a doctor.

    Call it where the request's bearer token has been resolved to an account.
    `account_id` is the account's own stable id (the Supabase user id), never an
    email or username. Safe to call without PostHog configured, and never raises.
    """
    if posthog_client is None or not account_id:
        return
    try:
        identify_context(str(account_id))
    except Exception:  # noqa: BLE001 - analytics must never break a request
        pass


def anthropic_client():
    """The Anthropic client the LLM call sites use.

    With PostHog configured it is PostHog's drop-in wrapper, so every
    `messages.create` becomes an `$ai_generation`; without it, the plain SDK
    client, exactly as before.
    """
    import anthropic

    if posthog_client is None:
        return anthropic.Anthropic()
    from posthog.ai.anthropic import Anthropic

    return Anthropic(posthog_client=posthog_client)


def llm_kwargs(client) -> dict:
    """Per-call PostHog arguments for `client.messages.create(**llm_kwargs(client))`.

    Empty unless `client` is the PostHog wrapper (tests pass stubs). One request
    is one turn: every model call in it shares one trace id and one session id,
    kept as tags on the request's PostHog context. The generation is attributed
    to the doctor `identify_user` bound to the request, and is anonymous
    otherwise (demo-code requests). Never raises.
    """
    if posthog_client is None:
        return {}
    try:
        import uuid

        from posthog.ai.anthropic import Anthropic
        from posthog.contexts import get_context_distinct_id, get_tags, tag

        if not isinstance(client, Anthropic):
            return {}
        tags = get_tags()
        trace_id = tags.get("$ai_trace_id")
        if not trace_id:
            trace_id = str(uuid.uuid4())
            tag("$ai_trace_id", trace_id)
            tag("$ai_session_id", trace_id)
        out: dict = {
            "posthog_trace_id": trace_id,
            "posthog_properties": {"$ai_session_id": tags.get("$ai_session_id") or trace_id},
        }
        distinct_id = get_context_distinct_id()
        if distinct_id:
            out["posthog_distinct_id"] = distinct_id
        return out
    except Exception:  # noqa: BLE001 - analytics must never break a model call
        return {}


def track(event: str, properties: Optional[dict] = None, distinct_id: Optional[str] = None) -> None:
    """Capture an event; a no-op without PostHog and never raises.

    Inside a request that has called `identify_user` the event is attributed to
    that doctor already. Pass `distinct_id` only where the account id is known
    but the request was not identified. With neither, the event is personless.
    Properties are metadata only: counts, flags, kinds. Never patient data, an
    email or a name.
    """
    if posthog_client is None:
        return
    try:
        if distinct_id:
            posthog_client.capture(event, distinct_id=str(distinct_id), properties=properties or {})
        else:
            posthog_client.capture(event, properties=properties or {})
    except Exception:  # noqa: BLE001 - analytics must never break a request
        pass
