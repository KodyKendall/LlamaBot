"""
Single source of truth for per-model multimodal capabilities.

Both the websocket request handler (which decides what to attach to a *new*
outgoing message) and the rails-agent middleware (which scrubs unsupported
content out of *replayed history* before each LLM call) read from here, so the
capability table never drifts between the two.
"""

from app.agents.leonardo.openrouter_models import BUILTIN_MODELS as _BUILTIN

# Each model has different support for images, video, PDFs, etc. Since LP-66
# (0.7.26) the table is DATA: model_registry.json, one entry per model, with the
# reasons for each value in the entry's "notes" and in git history. A wrong True
# here turns into a provider 400 on upload, so set a capability from what was
# measured, never from a model card alone.
MODEL_CAPABILITIES = {
    name: {key: bool(entry["capabilities"][key]) for key in ("images", "video", "pdf")}
    for name, entry in _BUILTIN.items()
}


# Zero-data-retention verdict per BUILT-IN model: LlamaBot's own layer of ZDR,
# independent of the mothership's allowed_models (see app.agents.leonardo.zdr).
# A ZDR box may use a model only if BOTH say yes. Every model above has an
# explicit "zdr" in the registry file (test_zdr_mode enforces it), so a new model
# is never compliant by omission. Flip one to true only with the vendor's
# retention terms in hand, and add its model_evals.json record (AILM-06).
ZDR_COMPLIANT = {name: entry["zdr"] is True for name, entry in _BUILTIN.items()}


def get_model_capabilities(model_name: str) -> dict:
    """Get capabilities for a model, defaulting to Gemini if unknown (most permissive).

    NOTE: the permissive default is deliberate (see test_unknown_model_defaults_
    permissive) — the frontend image auto-switch depends on unknown models
    reporting vision-capable so it never spuriously moves an image off a model.
    The trade-off: during a frontend/backend version skew (the dropdown offers a
    model name the running backend hasn't loaded), this default reports
    images:True while get_llm's unknown-model branch falls back to text-only
    DeepSeek — so an attached image reaches a text-only model and 400s with
    ``unknown variant image_url, expected text``. Keep every real model listed
    explicitly above so only genuine skew/typos ever hit this default.
    """
    # Config-kind entries first: a box file or a push may change (or shadow)
    # a built-in entry's capabilities, and the merged entry is the one that
    # gets built.
    from app.agents.leonardo.openrouter_models import get_openrouter_model

    entry = get_openrouter_model(model_name)
    if entry is not None:
        return dict(entry["capabilities"])
    if model_name in MODEL_CAPABILITIES:
        return MODEL_CAPABILITIES[model_name]
    return {'images': True, 'video': True, 'pdf': True}


def get_file_category(mime_type: str) -> str:
    """Categorize a mime type into content category."""
    if mime_type.startswith('image/'):
        return 'images'
    elif mime_type.startswith('video/'):
        return 'video'
    elif mime_type == 'application/pdf':
        return 'pdf'
    return 'unknown'
