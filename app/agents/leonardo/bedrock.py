"""AWS Bedrock provider (LP-29 0.7.20; registry-driven since LP-66 0.7.26).

For institutional boxes whose inference must stay inside their own AWS account
(first: University of Utah, us-west-2).

**Which models: the registry, not this file.** Every entry of kind
``bedrock-converse`` (built in: Claude Haiku/Opus/Sonnet 5.5, GPT-6 Luna, GPT-6.1
Terra; see model_registry.json) is built here from its data: ``model_id`` (or the
``id_env`` override), ``family`` (the Converse provider) and ``request_fields``.
A new Bedrock model is a registry entry, not a code change. (The 0.7.20 note
that Luna "does not exist on Bedrock" was wrong: it is listed and ACTIVE in
us-west-2, verified from our account 2026-11-12 and 2026-12-14.)

**Credentials: the instance role, nothing else.** Every credential source except
the ECS task role and the EC2 instance profile is removed from the botocore
session, so static ``AWS_ACCESS_KEY_ID`` / shared config files / SSO are never
used even if present, and IMDSv2 is forced. A box that has static keys in its env
is reported unavailable, loudly, so a misconfiguration is noticed rather than
quietly ignored.

**Opt-in per box.** Bedrock is offered only when ``BEDROCK_REGION`` is set. Every
other box (the whole Hetzner fleet) answers "unavailable" without touching boto3
or the metadata endpoint, so it costs nothing at startup or per request.

**Model ids.** Not verifiable from the dev box (no AWS access there). Each
entry's default is the id proven or listed in our account; its ``id_env``
(e.g. ``BEDROCK_HAIKU_5_5_MODEL_ID``) overrides it per box. See
docs/dev/bedrock_provider.md and docs/dev/model_registry.md.

**No parallel_tool_calls.** Converse has no such switch, and langchain-aws 1.7.3
turns ``bind_tools(..., parallel_tool_calls=False)`` into a ``parallelToolCalls``
kwarg that ``_converse_params`` rejects — every Bedrock prompt failed on the
U of U server (2026-12-14). :class:`BedrockConverseChat` drops it.

boto3 / langchain-aws are imported lazily: a box without them still boots.
"""

import logging
import os
import threading
import time

logger = logging.getLogger(__name__)

REGION_ENV = "BEDROCK_REGION"

#: The only botocore credential providers kept: ECS task role, EC2 instance role.
ROLE_PROVIDERS = ("container-role", "iam-role")
_STATIC_KEY_VARS = ("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN")

_CACHE_SECONDS = 300
_cache_lock = threading.Lock()
_cached = None  # (checked_at, bool)


def _entry(model_name: str):
    from app.agents.leonardo.openrouter_models import KIND_BEDROCK, get_openrouter_model

    entry = get_openrouter_model(model_name)
    if entry is None or entry.get("kind") != KIND_BEDROCK:
        return None
    return entry


def is_bedrock_model(model_name: str) -> bool:
    return _entry(model_name) is not None


def region() -> str:
    return (os.getenv(REGION_ENV) or "").strip()


def model_id(model_name: str) -> str:
    entry = _entry(model_name)
    if entry is None:
        raise KeyError(model_name)
    override = (os.getenv(entry["id_env"]) or "").strip() if entry.get("id_env") else ""
    return override or entry["model_id"]


def static_keys_present() -> bool:
    return any((os.getenv(v) or "").strip() for v in _STATIC_KEY_VARS)


def role_only_session():
    """A botocore session that can only get credentials from the instance role."""
    import botocore.session

    session = botocore.session.Session()
    resolver = session.get_component("credential_provider")
    for provider in list(resolver.providers):
        if provider.METHOD not in ROLE_PROVIDERS:
            resolver.remove(provider.METHOD)
    session.set_config_variable("ec2_metadata_v1_disabled", True)  # IMDSv2 only
    # Off AWS the metadata endpoint never answers; don't make anyone wait long.
    session.set_config_variable("metadata_service_timeout", 1)
    session.set_config_variable("metadata_service_num_attempts", 1)
    return session


def _role_credentials():
    return role_only_session().get_credentials()


def available() -> bool:
    """True when this box opted in AND can get instance-role credentials. Never raises."""
    global _cached
    if not region():
        return False
    if static_keys_present():
        logger.error(
            "Bedrock: static AWS keys are set in the environment; they are not "
            "allowed. Remove them and use the instance role. Bedrock is disabled."
        )
        return False
    with _cache_lock:
        now = time.monotonic()
        if _cached and now - _cached[0] < _CACHE_SECONDS:
            return _cached[1]
        try:
            ok = _role_credentials() is not None
        except Exception as e:  # noqa: BLE001 - missing boto3, IMDS down, anything
            logger.warning("Bedrock unavailable: %s", e)
            ok = False
        if not ok:
            logger.warning("Bedrock unavailable: no instance-role credentials on this box.")
        _cached = (now, ok)
        return ok


def reset_cache() -> None:
    global _cached
    with _cache_lock:
        _cached = None


def build_client(model_name: str):
    """ChatBedrockConverse for ``model_name``. Call via llm_factory.get_llm, never directly.

    Construction never contacts AWS; a box that cannot authenticate fails on the
    first call, into the normal resilience path, like any provider with a bad key.
    """
    import boto3
    from botocore.config import Config

    entry = _entry(model_name)
    if entry is None:
        raise KeyError(f"{model_name!r} is not a Bedrock registry entry")
    region_name = region() or "us-west-2"
    runtime = boto3.Session(
        botocore_session=role_only_session(), region_name=region_name,
    ).client(
        "bedrock-runtime",
        config=Config(
            read_timeout=180, connect_timeout=10,
            # Retries belong to the agent middleware, as for every other provider.
            retries={"total_max_attempts": 1, "mode": "standard"},
        ),
    )
    return _converse_class()(
        client=runtime,
        model_id=model_id(model_name),
        provider=entry["family"],
        region_name=region_name,
        max_tokens=16384,
        additional_model_request_fields=entry["request_fields"] or None,
        # langchain-aws turns streaming off for models it does not know. The reply then
        # arrives in one piece that the chat never draws.
        disable_streaming=False,
    )


_CONVERSE_CLASS = None


def _converse_class():
    """ChatBedrockConverse minus the ``parallel_tool_calls`` argument it chokes on.

    Built lazily so a box without langchain-aws still imports this module.
    """
    global _CONVERSE_CLASS
    if _CONVERSE_CLASS is None:
        from langchain_aws import ChatBedrockConverse

        class BedrockConverseChat(ChatBedrockConverse):
            def bind_tools(self, tools, *args, **kwargs):
                kwargs.pop("parallel_tool_calls", None)
                return super().bind_tools(tools, *args, **kwargs)

            def _converse_params(self, *args, **kwargs):
                kwargs.pop("parallelToolCalls", None)
                kwargs.pop("parallel_tool_calls", None)
                return super()._converse_params(*args, **kwargs)

        _CONVERSE_CLASS = BedrockConverseChat
    return _CONVERSE_CLASS
