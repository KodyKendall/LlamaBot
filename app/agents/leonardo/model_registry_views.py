"""Read-only views of the model registry for the menu, labels and key checks (LP-66).

The registry itself (layers, validation, ZDR rule) lives in
:mod:`app.agents.leonardo.openrouter_models`; this module turns it into the shapes
the routers and the chat page need, so none of them keeps its own model list.
"""
from __future__ import annotations

import html

from app.agents.leonardo.openrouter_models import (
    BUILTIN_MODELS,
    KIND_BEDROCK,
    NATIVE_KINDS,
    openrouter_models,
)


def native_key_envs() -> dict:
    """``{name: (ENV, ...)}`` for built-in native models that need a key.

    Models with no ``api_key_env`` are not reported by /api/available-models
    (old ids kept only for saved chats). ChatGPT-plan models are resolved per
    user, not by env, so they are left out here too.
    """
    out = {}
    for name, entry in BUILTIN_MODELS.items():
        if entry.get("kind") != "native":
            continue
        envs = entry.get("api_key_env")
        if envs:
            out[name] = tuple(envs)
    return out


def offered_registry_models(bedrock_box: bool) -> dict:
    """Config-kind entries /api/available-models reports, in registry order.

    A Bedrock entry is offered only on a box that opted into Bedrock, except a
    built-in ``menu`` entry, which 0.7.25 already showed (greyed) everywhere.
    Otherwise every fleet box would grow greyed-out AWS options it can never use.
    """
    out = {}
    for name, entry in openrouter_models().items():
        if entry["kind"] == KIND_BEDROCK and not bedrock_box and not entry.get("menu"):
            continue
        out[name] = entry
    return out


def model_labels() -> dict:
    """``{name: label}`` for every model this box knows, built-in and configured."""
    labels = {name: entry.get("label") or name for name, entry in BUILTIN_MODELS.items()}
    labels.update({name: entry["label"] for name, entry in openrouter_models().items()})
    return labels


def static_menu_models() -> list:
    """Built-in entries rendered into chat.html's model menu, in menu order."""
    return [name for name, entry in BUILTIN_MODELS.items() if entry.get("menu") is True]


def render_model_options(indent: str = " " * 24) -> str:
    """The model menu's ``<option>`` tags, byte-for-byte the 0.7.25 markup.

    Rendered on the server so the first paint already has the options (the
    remembered-model cookie and the placeholder logic in index.js rely on that).
    Config entries without ``menu`` are added by index.js from
    /api/available-models, as before.
    """
    lines = []
    for name in static_menu_models():
        entry = BUILTIN_MODELS[name]
        attrs = f'value="{_attr(name)}" data-short-label="{_attr(entry.get("short_label") or entry["label"])}"'
        if entry.get("title"):
            attrs += f' title="{_attr(entry["title"])}"'
        lines.append(f"{indent}<option {attrs}>{html.escape(entry['label'], quote=False)}</option>")
    return "\n".join(lines)


def _attr(value: str) -> str:
    # Escape what can break out of a double-quoted attribute; keep apostrophes
    # and other text as written (that is how 0.7.25's markup was authored).
    return html.escape(value, quote=False).replace('"', "&quot;")


def is_native(name: str) -> bool:
    entry = BUILTIN_MODELS.get(name)
    return bool(entry) and entry.get("kind") in NATIVE_KINDS


_MARKER_START = "<!-- LLAMABOT_MODEL_OPTIONS"


def inject_model_options(page: str) -> str:
    """Replace chat.html's LLAMABOT_MODEL_OPTIONS marker with the rendered options.

    Fail-soft: a page without the marker is returned unchanged.
    """
    start = page.find(_MARKER_START)
    if start < 0:
        return page
    end = page.find("-->", start)
    if end < 0:
        return page
    return page[:start] + render_model_options().lstrip() + page[end + 3:]
