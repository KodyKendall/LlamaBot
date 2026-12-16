"""Session replay on LlamaBot's own pages (LP-68).

Every page loads the mothership's recorder, so the team can watch real sessions at
llamapress.ai/admin/session_replays. With the Rails app in the chat's iframe, the two
play back as one recording (the recorder stitches the frame in).

Which boxes record is decided on the mothership: box.js answers an empty comment for a
box it may not record. The box only refuses on its own side when it is ZDR or
institutional, and has a kill switch: LLAMABOT_SESSION_REPLAY=false.

The Rails pages get the same tag from the llama_bot_rails engine
(LlamaBotRails::SessionReplayInjection).
"""
import json
import logging
import os
from typing import Optional

logger = logging.getLogger(__name__)

SCRIPT_SRC = "https://llamapress.ai/replay/box.js"
_TRUTHY = {"1", "true", "yes", "on"}


def enabled() -> bool:
    """Should this box load the recorder? Fails closed on an unreadable ZDR state."""
    if os.getenv("LLAMABOT_SESSION_REPLAY", "").strip().lower() == "false":
        return False
    if os.getenv("INSTITUTIONAL", "").strip().lower() in _TRUTHY:
        return False
    try:
        from app.agents.leonardo import zdr

        return not zdr.enforced()
    except Exception as e:  # noqa: BLE001
        logger.warning("Could not read ZDR state (%s); not loading session replay.", e)
        return False


def inject(html: str, user: Optional[str] = None) -> str:
    """Put the recorder (and who is signed in) just before </head>, when allowed."""
    if SCRIPT_SRC in html or "</head>" not in html or not enabled():
        return html
    tags = ""
    if user:
        # Escape < > & so the value can never close the <script>.
        value = json.dumps(user).replace("<", "\\u003c").replace(">", "\\u003e").replace("&", "\\u0026")
        tags += f"<script>window.LP_REPLAY_USER = {value};</script>\n"
    tags += f'<script src="{SCRIPT_SRC}" async></script>\n'
    return html.replace("</head>", f"{tags}</head>", 1)


def user_label(user) -> Optional[str]:
    """The signed-in person's email, else their username."""
    return getattr(user, "email", None) or getattr(user, "username", None) or None
