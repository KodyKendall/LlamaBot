# Model registry (LP-66, 0.7.26)

Models are configuration, not code. One registry, three layers; a later layer wins by
model name:

| Layer | Where | Who writes it |
|---|---|---|
| 1. built-in | `app/agents/leonardo/model_registry.json` (in the image) | a LlamaBot release |
| 2. box | `.leonardo/models.json` (and the legacy `.leonardo/openrouter_models.json`) | the operator, or an institutional server's deploy |
| 3. mothership | the `models` key of the pushed model policy | the mothership |

Everything reads it: the chat model menu (server-rendered into `chat.html` at the
`LLAMABOT_MODEL_OPTIONS` marker), `/api/available-models`, labels on the scheduled-jobs
page, capabilities (`MODEL_CAPABILITIES`), ZDR flags (`ZDR_COMPLIANT`), the fallback
order (`_KNOWN_MODELS`) and `get_llm`. Files are re-read on every call: no restart.

## Kinds

| kind | client | data-only? |
|---|---|---|
| `openai-compatible` (default) | `ChatDeepSeekWithReasoning` / `ChatOpenAI` at `api_base` with `api_key_env` | yes |
| `bedrock-converse` | `bedrock.BedrockConverseChat`, instance role only | yes |
| `native` | a hand-written branch in `llm_factory._build_client` (provider quirks) | built-in only |
| `chatgpt-plan` | the signed-in user's ChatGPT plan | built-in only |

A box file or a push may only use the two data-only kinds. A new model on one of them
needs no code change and no release.

## Entry fields

Common: `label`, `short_label`, `title` (menu tooltip), `menu` (built-in only: render a
static `<option>`), `capabilities` (`images`/`video`/`pdf`, default all false),
`enabled` (default true), `zdr`, `notes`.

- `openai-compatible`: `model` (required), `api_base`, `api_key_env` (a name or a list),
  `reasoning`, `provider` (OpenRouter routing pin), `extra_body`. Key/host guard: see
  `openrouter_models._key_env_allowed_at`.
- `bedrock-converse`: `model_id` (required), `id_env` (must match
  `BEDROCK_*_MODEL_ID`), `family` (`anthropic`, `openai`, ...; the Converse provider),
  `request_fields` (Claude's `thinking` is dropped for non-anthropic families).

**A partial entry patches the layer below.** An entry without `model`/`model_id` is
merged onto the same name from an earlier layer:

```json
{"models": {"claude-sonnet-5.5-bedrock": {"enabled": true}}}
```

**Secrets are refused.** An entry with `api_key`, `secret`, `token`, `password` or an
AWS key field is rejected with a log line that names the field, never the value.

## ZDR

The ZDR policy (`model_policy.json` → `zdr.allowed_models`) stays the ceiling. A model is
usable on a ZDR box only if it is on that allow-list AND compliant. Compliance:

- built-in entries: their `zdr` flag;
- box/mothership entries: `zdr: true` is honoured **only for `bedrock-converse`** (traffic
  stays in the box's own AWS account). A gateway entry is never ZDR, so shadowing an
  allowed name with a gateway entry makes it unusable, not leaky;
- a built-in config entry that is switched off is not compliant (it would otherwise fall
  through to the default model);
- every built-in ZDR model needs a `model_evals.json` record (AILM-06).

## Bedrock entries (0.7.26)

| name | default id | family | state |
|---|---|---|---|
| `claude-haiku-5.5-bedrock` | `us.anthropic.claude-haiku-5-5` | anthropic | proven (Lim, 2026-11-12) |
| `claude-opus-5.5-bedrock` | `us.anthropic.claude-opus-5-5` | anthropic | answered on U of U 2026-12-14 |
| `claude-sonnet-5.5-bedrock` | `us.anthropic.claude-sonnet-5-5` | anthropic | **disabled**: did not answer on U of U 2026-12-14 |
| `gpt-6-luna-bedrock` | `openai.gpt-6-luna` | openai | request shape only; text only until an image turn is proven |
| `gpt-6.1-terra-bedrock` | `openai.gpt-6.1-terra` | openai | request shape only; text only |

Each has an `id_env` override (`BEDROCK_<MODEL>_MODEL_ID`). Bedrock entries without
`menu` are offered only on boxes with `BEDROCK_REGION` set.

`BedrockConverseChat` drops `parallel_tool_calls` (Converse has no such switch;
langchain-aws 1.7.3 raised `unexpected keyword argument 'parallelToolCalls'` on every
prompt from the beginner and AI-builder agents).

## Measurements behind the built-in OpenRouter entries

The JSON `notes` are short; the full reasoning that used to live in code comments
(0.7.25 `openrouter_models._BASE_MODELS`) is kept here verbatim:

```python
_BASE_MODELS = {
    "deepseek-flash-0731-relace": {
        "label": "DeepSeek V4 Flash 0731 (Relace fp4)",
        "short_label": "DS 0731 Relace",
        "model": "deepseek/deepseek-v4-flash-0731",
        # Pin ONE provider endpoint with fallbacks off. Without this, OpenRouter
        # load-balances across all 28 endpoints for this model, and the whole
        # reason to pick relace/fp4 ($0.04/$0.08 per M, vs $0.22/$0.66 at
        # DeepSeek direct) evaporates on the first silent reroute. It also keeps
        # prompt caching meaningful: cache hit rate is per-replica, so a request
        # that lands on a different provider each turn caches nothing.
        #
        # allow_fallbacks:false means a Relace outage is a FAILED TURN, not a
        # silent switch to a pricier endpoint. That is the intended trade —
        # flip it to true in the overlay if a box would rather pay than fail.
        "provider": {"order": ["relace/fp4"], "allow_fallbacks": False},
        "capabilities": {"images": False, "video": False, "pdf": False},
    },
    "deepseek-flash-0731-digitalocean": {
        "label": "DeepSeek V4 Flash 0731 (DigitalOcean)",
        "short_label": "DS 0731 DO",
        "model": "deepseek/deepseek-v4-flash-0731",
        # Same weights as the Relace entry above, different host. Costs more
        # ($0.08/$0.252 per M vs $0.04/$0.08) and buys two things:
        #
        #   * Uptime. 99.06% vs 97.94% over the last day when this was added.
        #     With allow_fallbacks off, a provider's downtime is our failed turn.
        #   * A named US host. Routing already adds OpenRouter as a processor;
        #     DigitalOcean is at least a jurisdiction we can point at, which is
        #     the same reasoning that moved deepseek-v4-flash to Fireworks.
        #
        # !! TOOL CALLING IS UNRELIABLE HERE — do not point a Leo box at this
        # without re-measuring. A single probe passes (it returns a valid
        # tool_call), which is exactly why this needs the warning: the problem
        # only shows up at volume. Measured against the real 22.8k-token
        # RAILS_AGENT_PROMPT with the real tool set, 2026-08-26:
        #
        #   * invented tool names that were never bound — `Read`,
        #     `exec_command`, `list_files`, `exec` — in 4 of 9 sequential turns,
        #   * one turn emitted its raw tool-call template as PLAIN TEXT
        #     (`<|DSML|...:invoke name="grep">`) instead of a structured call,
        #     which points at a broken tool-call parser on the serving side —
        #     the same class of defect as a vLLM missing --tool-call-parser,
        #   * ~9s/turn, vs 1.6s on the Relace entry above.
        #
        # By contrast the fp4 Relace entry scored 12/12 correct tool choice with
        # zero invented names, so this is NOT a quantization story — quantization
        # is unreported here and fp4 there. It is how this host serves the model.
        #
        # Kept registered because an operator asked for it and it is a valid
        # choice for non-tool-calling use; flip "enabled": false in the overlay,
        # or DISABLED_MODELS, to take it off the dropdown.
        #
        # Quantization is reported "unknown", which is NOT a claim of higher
        # precision — 10 of this model's 29 endpoints report "unknown",
        # DeepSeek's own first-party endpoint and Fireworks among them. It may
        # well be fp4 like Relace. The field is unreported metadata, so it is not
        # a reason to prefer this endpoint; judge both on behavior.
        "provider": {"order": ["digitalocean"], "allow_fallbacks": False},
        "capabilities": {"images": False, "video": False, "pdf": False},
    },
    "glm-5.3-flash-zai": {
        "label": "GLM 5.3 Flash (Z.AI fp8)",
        "short_label": "GLM 5.3F",
        "model": "z-ai/glm-5.3-flash",
        # First non-DeepSeek endpoint to earn a compiled-in slot, and the first
        # to match Relace on the measurement that actually matters. Probed
        # 2026-08-27 against the real 22.8k-token RAILS_AGENT_PROMPT with the
        # real tool set, 12 turns:
        #
        #   * 12/12 correct tool choice, 0 invented tool names, 0 raw-template
        #     leaks, 12/12 well-formed args, 12/12 second hops. (One second hop
        #     returned empty on a first run and not on a re-run — a flake, not a
        #     pattern, but it is the only blemish in 24 observed.)
        #   * reasoning_content populated on all 12; streams as deltas.
        #   * ~7s/turn. That is the trade — Relace is 1.6s. It is a reasoning
        #     model and the time is thinking, not a sick endpoint, but a latency-
        #     sensitive box should still prefer Relace.
        #
        # Prompt caching is the reason to want this one: 22,208 of 22,250 input
        # tokens came back as cache reads, at $0.015/M cached vs $0.075/M fresh.
        # Per-replica as always, which is what the provider pin protects.
        #
        # Pinned to Z.AI's own fp8 endpoint at the operator's explicit choice.
        # Note what that means: this is a first-party CHINESE host, and the move
        # of deepseek-v4-flash to Fireworks was made on jurisdiction grounds.
        # US-hosted alternatives for the same weights exist at 2x the token price
        # (baseten/fp8 and cloudflare, both $0.15/$0.50, 100%/99.9% uptime) —
        # swap the `order` below in the overlay to move without a rebuild.
        "provider": {"order": ["z-ai/fp8"], "allow_fallbacks": False},
        # images: MEASURED, not read off the model card — a 256x256 PNG is
        # described correctly through the pin, via data-URL or bare base64.
        # Beware the probe trap: an 8x8 PNG is rejected with `400 code 1210
        # 图片输入格式/解析错误`, which reads exactly like "no vision path".
        # video: the model card claims it; untested here, so it stays off.
        "capabilities": {"images": True, "video": False, "pdf": False},
    },
}


```
