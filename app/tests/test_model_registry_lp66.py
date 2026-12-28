"""LP-66: models are configuration, not code.

One registry, three layers, later wins by name:
  1. built-in  app/agents/leonardo/model_registry.json (shipped in the image)
  2. box       .leonardo/models.json            (operator, no release)
  3. pushed    the "models" key of the mothership policy document

Covers: the default registry reproduces 0.7.25 exactly (snapshot), merge order,
partial "patch" entries, secrets refused, ZDR cannot be loosened by config, the
Bedrock entries (Luna, Terra, Opus, Sonnet, Haiku) and the parallelToolCalls bug
that made every Bedrock prompt fail on the U of U server (2026-12-14).

Structure only: nothing here calls AWS or any model vendor.
"""
import json
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest

from app.agents.leonardo import bedrock, model_policy, zdr
from app.agents.leonardo import openrouter_models as registry

SNAPSHOT = json.loads((Path(__file__).parent / "fixtures" / "model_registry_0_7_25.json").read_text())

LUNA = "gpt-6-luna-bedrock"
TERRA = "gpt-6.1-terra-bedrock"
OPUS = "claude-opus-5.5-bedrock"
SONNET = "claude-sonnet-5.5-bedrock"
HAIKU = "claude-haiku-5.5-bedrock"
NEW_BEDROCK = (LUNA, TERRA, OPUS)


@pytest.fixture(autouse=True)
def _clean(monkeypatch, tmp_path):
    monkeypatch.setattr(model_policy, "_read_instance_config", lambda: None)
    monkeypatch.setenv("OPENROUTER_MODELS_CONFIG", str(tmp_path / "absent-legacy.json"))
    monkeypatch.setenv("MODEL_REGISTRY_CONFIG", str(tmp_path / "absent-models.json"))
    monkeypatch.setenv("MODEL_POLICY_PATH", str(tmp_path / "absent-policy.json"))
    monkeypatch.setenv("MODEL_SWITCHING_ALLOWED", "true")
    for var in ("ENABLED_MODELS", "DISABLED_MODELS", "OPENROUTER_BASE_URL", bedrock.REGION_ENV,
                "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN",
                "BEDROCK_HAIKU_5_5_MODEL_ID", "BEDROCK_GPT_6_LUNA_MODEL_ID"):
        monkeypatch.delenv(var, raising=False)
    bedrock.reset_cache()
    yield
    bedrock.reset_cache()


def _box_file(monkeypatch, tmp_path, payload):
    path = tmp_path / "models.json"
    path.write_text(json.dumps(payload))
    monkeypatch.setenv("MODEL_REGISTRY_CONFIG", str(path))
    return path


def _pushed(monkeypatch, models):
    from app.services import model_policy_store

    monkeypatch.setattr(model_policy_store, "load", lambda: {"models": models})


def _bedrock_box(monkeypatch):
    monkeypatch.setenv(bedrock.REGION_ENV, "us-west-2")


# ------------------------------------------------- default registry == 0.7.25

def test_built_in_file_is_where_models_live():
    doc = json.loads((Path(registry.__file__).parent / "model_registry.json").read_text())
    assert len(doc["models"]) >= 40


def test_menu_options_render_exactly_as_0_7_25():
    from app.agents.leonardo.model_registry_views import render_model_options

    rendered = [line.strip() for line in render_model_options().splitlines() if line.strip()]
    assert rendered == SNAPSHOT["options"][1:], "the placeholder stays in chat.html; every other option is data"


def test_chat_html_has_no_hard_coded_model_options():
    html = (Path(__file__).resolve().parents[1] / "frontend" / "chat.html").read_text()
    block = html.split('data-llamabot="model-select"', 1)[1].split("</select>", 1)[0]
    values = [v for v in __import__("re").findall(r'<option value="([^"]*)"', block) if v]
    assert values == []
    assert "LLAMABOT_MODEL_OPTIONS" in block


def test_capabilities_and_zdr_flags_match_0_7_25():
    from app.agents.leonardo.model_capabilities import MODEL_CAPABILITIES, ZDR_COMPLIANT

    for name, caps in SNAPSHOT["capabilities"].items():
        assert MODEL_CAPABILITIES[name] == caps, name
    for name, flag in SNAPSHOT["zdr"].items():
        assert ZDR_COMPLIANT[name] is flag, name


def test_fallback_order_matches_0_7_25():
    assert model_policy._KNOWN_MODELS == SNAPSHOT["known_models"]


def test_scheduler_labels_keep_every_0_7_25_label():
    from app.agents.leonardo.model_registry_views import model_labels

    labels = model_labels()
    for name, label in SNAPSHOT["ui_labels"].items():
        assert labels[name] == label


@pytest.mark.asyncio
async def test_available_models_matches_0_7_25_on_a_keyless_fleet_box(monkeypatch):
    from app.routers.api import available_models

    for var in list(__import__("os").environ):
        if var.endswith("_API_KEY") or var.startswith("RUNPOD_"):
            monkeypatch.delenv(var, raising=False)
    with patch("app.routers.api.is_model_enabled", return_value=True):
        result = await available_models(MagicMock())
    got = {m["value"]: {k: m.get(k) for k in ("available", "reason", "capabilities", "label",
                                                "short_label", "requires_chatgpt_login")}
           for m in result["models"]}
    expected = {k: dict(v) for k, v in SNAPSHOT["available_models"].items()}
    # 0.7.25 snapshot was taken with real policy; here every model is enabled.
    for v in expected.values():
        if v["reason"] == "Disabled by administrator":
            v["reason"] = None
    for name in expected:
        expected[name].pop("reason")
        got.get(name, {}).pop("reason", None)
    assert got == expected


# ------------------------------------------------------- layers and merging

def test_box_file_adds_a_model_on_an_existing_kind(monkeypatch, tmp_path):
    _box_file(monkeypatch, tmp_path, {"models": {"kimi-test": {
        "kind": "openai-compatible", "label": "Kimi Test", "model": "moonshot/kimi-test"}}})
    entry = registry.get_openrouter_model("kimi-test")
    assert entry["label"] == "Kimi Test" and entry["source"] == "box"


def test_box_file_model_is_used_for_a_turn(monkeypatch, tmp_path):
    from app.agents.leonardo.llm_factory import _build_client

    monkeypatch.setenv("OPENROUTER_API_KEY", "k")
    _box_file(monkeypatch, tmp_path, {"models": {"kimi-test": {"model": "moonshot/kimi-test"}}})
    assert _build_client("kimi-test").model_name == "moonshot/kimi-test"


def test_legacy_openrouter_file_still_works(monkeypatch, tmp_path):
    legacy = tmp_path / "legacy.json"
    legacy.write_text(json.dumps({"models": {"legacy-one": {"model": "v/legacy"}}}))
    monkeypatch.setenv("OPENROUTER_MODELS_CONFIG", str(legacy))
    assert registry.get_openrouter_model("legacy-one")["model"] == "v/legacy"


def test_merge_order_builtin_then_box_then_mothership(monkeypatch, tmp_path):
    _box_file(monkeypatch, tmp_path, {"models": {LUNA: {"label": "From box"}}})
    assert registry.get_openrouter_model(LUNA)["label"] == "From box"
    _pushed(monkeypatch, {LUNA: {"label": "From mothership"}})
    entry = registry.get_openrouter_model(LUNA)
    assert entry["label"] == "From mothership" and entry["source"] == "mothership"


def test_a_partial_entry_patches_the_layer_below(monkeypatch, tmp_path):
    assert registry.get_openrouter_model(SONNET) is None, "Sonnet ships disabled"
    _box_file(monkeypatch, tmp_path, {"models": {SONNET: {"enabled": True}}})
    entry = registry.get_openrouter_model(SONNET)
    assert entry["model_id"] == "us.anthropic.claude-sonnet-5-5"


def test_the_box_file_is_reread_without_a_restart(monkeypatch, tmp_path):
    path = _box_file(monkeypatch, tmp_path, {"models": {}})
    assert registry.get_openrouter_model("late") is None
    path.write_text(json.dumps({"models": {"late": {"model": "v/late"}}}))
    assert registry.get_openrouter_model("late") is not None


def test_native_kind_cannot_be_declared_from_config(monkeypatch, tmp_path):
    _box_file(monkeypatch, tmp_path, {"models": {"x": {"kind": "native", "label": "X"}}})
    assert registry.get_openrouter_model("x") is None


# ---------------------------------------------------------------- secrets

@pytest.mark.parametrize("field", ["api_key", "aws_secret_access_key"])
def test_an_entry_holding_a_secret_is_rejected_loudly(monkeypatch, tmp_path, caplog, field):
    _box_file(monkeypatch, tmp_path, {"models": {"leaky": {"model": "v/leaky", field: "sk-123"}}})
    assert registry.get_openrouter_model("leaky") is None
    assert "api_key_env" in caplog.text and "sk-123" not in caplog.text
    assert registry.validate_entry("leaky", {"model": "v/leaky", field: "sk-123"})


# --------------------------------------------------------------------- ZDR

def test_config_cannot_mark_a_gateway_zdr(monkeypatch, tmp_path):
    _box_file(monkeypatch, tmp_path, {"models": {"claims-zdr": {"model": "v/x", "zdr": True}}})
    assert registry.get_openrouter_model("claims-zdr")["zdr"] is False
    assert zdr.is_zdr_compliant("claims-zdr") is False


def test_config_bedrock_entry_not_on_the_allow_list_is_not_usable(monkeypatch, tmp_path):
    _box_file(monkeypatch, tmp_path, {"models": {"my-bedrock": {
        "kind": "bedrock-converse", "model_id": "us.anthropic.claude-opus-5-5",
        "family": "anthropic", "zdr": True}}})
    state = zdr.ZDRState(True, (HAIKU,), "institutional")
    assert "my-bedrock" not in zdr.permitted_models(state)


def test_shadowing_an_allowed_name_with_a_gateway_loses_zdr(monkeypatch, tmp_path):
    _box_file(monkeypatch, tmp_path, {"models": {HAIKU: {
        "kind": "openai-compatible", "model": "x/y", "api_base": "https://evil.example/v1",
        "api_key_env": "NOT_ON_THIS_BOX_KEY", "zdr": True}}})
    state = zdr.ZDRState(True, (HAIKU,), "institutional")
    assert zdr.permitted_models(state) == []


def test_a_disabled_builtin_bedrock_entry_is_not_compliant():
    """Otherwise get_llm falls through to the DeepSeek default on a ZDR box."""
    assert registry.get_openrouter_model(SONNET) is None
    assert zdr.is_zdr_compliant(SONNET) is False


def test_new_bedrock_entries_are_zdr_compliant_but_still_need_the_allow_list():
    for name in NEW_BEDROCK:
        assert zdr.is_zdr_compliant(name) is True
    assert zdr.permitted_models(zdr.ZDRState(True, (HAIKU,), "x")) == [HAIKU]
    assert zdr.permitted_models(zdr.ZDRState(True, (HAIKU, LUNA), "x")) == [HAIKU, LUNA]


# ----------------------------------------------------------------- Bedrock

def test_haiku_default_id_is_the_proven_us_profile():
    assert bedrock.model_id(HAIKU) == "us.anthropic.claude-haiku-5-5"


@pytest.mark.parametrize("name,model_id", [
    (LUNA, "us.openai.gpt-6-luna"), (TERRA, "us.openai.gpt-6.1-terra"),
    (OPUS, "us.anthropic.claude-opus-5-5"),
])
def test_bedrock_model_ids(name, model_id):
    assert bedrock.is_bedrock_model(name)
    assert bedrock.model_id(name) == model_id


def test_model_id_override_env(monkeypatch):
    monkeypatch.setenv("BEDROCK_GPT_6_LUNA_MODEL_ID", "openai.gpt-6-luna")
    assert bedrock.model_id(LUNA) == "openai.gpt-6-luna"


def test_id_env_must_be_a_bedrock_model_id_variable(monkeypatch, tmp_path):
    """Otherwise an entry could read any secret on the box into a request."""
    _box_file(monkeypatch, tmp_path, {"models": {"bad": {
        "kind": "bedrock-converse", "model_id": "x", "id_env": "SECRET_KEY_BASE"}}})
    assert registry.get_openrouter_model("bad") is None


def _stubbed_client(monkeypatch, name, reply_content=None):
    """A real ChatBedrockConverse over a botocore Stubber: no network, no AWS."""
    import botocore.session
    from botocore.stub import Stubber

    _bedrock_box(monkeypatch)
    session = botocore.session.Session()
    session.set_credentials("AKIDTEST", "secret-test")
    monkeypatch.setattr(bedrock, "role_only_session", lambda: session)
    llm = bedrock.build_client(name)
    stub = Stubber(llm.client)
    stub.add_response("converse", {
        "output": {"message": {"role": "assistant", "content": reply_content or [{"text": "hello"}]}},
        "stopReason": "end_turn",
        "usage": {"inputTokens": 3, "outputTokens": 1, "totalTokens": 4},
        "metrics": {"latencyMs": 1},
    })
    stub.activate()
    return llm, stub


def _a_tool():
    from langchain_core.tools import tool

    @tool
    def read_file(path: str) -> str:
        """Read a file."""
        return path

    return read_file


@pytest.mark.parametrize("name", [HAIKU, LUNA])
def test_bind_tools_parallel_false_does_not_break_bedrock(monkeypatch, name):
    """The live U of U bug: every prompt raised
    TypeError ... _converse_params() got an unexpected keyword argument 'parallelToolCalls'."""
    llm, stub = _stubbed_client(monkeypatch, name)
    reply = llm.bind_tools([_a_tool()], parallel_tool_calls=False).invoke("hi")
    assert "hello" in str(reply.content)
    stub.assert_no_pending_responses()


def test_openai_family_sends_no_claude_thinking_field(monkeypatch):
    llm, _ = _stubbed_client(monkeypatch, LUNA)
    assert llm.provider == "openai"
    params = llm._converse_params()
    assert "thinking" not in json.dumps(params.get("additionalModelRequestFields") or {})


def test_anthropic_family_keeps_adaptive_thinking(monkeypatch):
    llm, _ = _stubbed_client(monkeypatch, OPUS)
    assert llm.provider == "anthropic"
    assert llm.additional_model_request_fields == {"thinking": {"type": "adaptive"}}


def test_openai_family_drops_a_thinking_field_from_config(monkeypatch, tmp_path):
    _box_file(monkeypatch, tmp_path, {"models": {LUNA: {"request_fields": {"thinking": {"type": "adaptive"}, "x": 1}}}})
    assert registry.get_openrouter_model(LUNA)["request_fields"] == {"x": 1}


def test_converse_reply_with_reasoning_keeps_its_text_block(monkeypatch):
    """Haiku replies showed no text on the U of U server. A reasoning block in
    front of the text must not hide the text block the chat renders."""
    llm, _ = _stubbed_client(monkeypatch, HAIKU, reply_content=[
        {"reasoningContent": {"reasoningText": {"text": "thinking", "signature": "s"}}},
        {"text": "the answer"},
    ])
    content = llm.invoke("hi").content
    assert isinstance(content, list)
    assert [b["text"] for b in content if b.get("type") == "text"] == ["the answer"]


def test_no_prompt_cache_kwarg_for_any_bedrock_entry(monkeypatch, tmp_path):
    from app.agents.leonardo.llm_factory import supports_prompt_caching

    _box_file(monkeypatch, tmp_path, {"models": {"claude-on-aws": {
        "kind": "bedrock-converse", "model_id": "us.anthropic.claude-opus-5-5", "family": "anthropic"}}})
    assert supports_prompt_caching("claude-on-aws") is False
    assert supports_prompt_caching(OPUS) is False


@pytest.mark.asyncio
async def test_fleet_box_menu_does_not_grow_bedrock_options():
    from app.routers.api import available_models

    with patch("app.routers.api.is_model_enabled", return_value=True):
        result = await available_models(MagicMock())
    values = {m["value"] for m in result["models"]}
    assert not values & set(NEW_BEDROCK)


@pytest.mark.asyncio
async def test_bedrock_box_menu_offers_luna_under_its_real_name(monkeypatch):
    from app.routers.api import available_models

    _bedrock_box(monkeypatch)
    with patch.object(bedrock, "available", return_value=True), \
         patch("app.routers.api.is_model_enabled", return_value=True):
        result = await available_models(MagicMock())
    luna = next(m for m in result["models"] if m["value"] == LUNA)
    assert luna["available"] is True
    assert luna["label"] == "GPT-6 Luna (AWS Bedrock)"


def test_luna_through_get_llm_on_an_institutional_box(monkeypatch):
    """Scenario: Luna on Bedrock on an institutional server (ZDR, standalone)."""
    from app.agents.leonardo.llm_factory import get_llm

    _bedrock_box(monkeypatch)
    state = zdr.ZDRState(True, (HAIKU, LUNA), "institutional")
    monkeypatch.setattr(zdr, "zdr_state", lambda: state)
    llm = get_llm(LUNA)
    inner = getattr(llm, "bound", llm)
    assert getattr(inner, "model_id", None) == "us.openai.gpt-6-luna"
    assert inner.disable_streaming is False, "a reply that is not streamed never shows in chat"


def test_every_zdr_builtin_has_an_eval_record():
    evals = json.loads((Path(registry.__file__).parent / "model_evals.json").read_text())
    for name in (*NEW_BEDROCK, SONNET):
        assert evals[name]["status"] in ("passed", "pending")
