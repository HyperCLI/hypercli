#!/usr/bin/env python3
from __future__ import annotations

from pathlib import Path


SERVER_PATH = Path("/opt/hermes/acp_adapter/server.py")

DELIVERY_NEEDLE = """            update = acp.update_agent_message_text(final_response)
            await conn.session_update(session_id, update)

        # Mark this turn idle before draining queued work so recursive prompt()
"""

DELIVERY_REPLACEMENT = """            update = acp.update_agent_message_text(final_response)
            await conn.session_update(session_id, update)

        # --- HyperCLI: failed turns must never end silently -------------------
        # conversation_loop returns failed=True with the failure summary on
        # non-retryable model errors (e.g. the gateway's HTTP 403
        # missing_token_budget). The block above only delivers final_response
        # when nothing was streamed yet, so a failure that lands after some
        # text already streamed (e.g. before a tool call) used to end the turn
        # silently. Deliver the failure text here too, separated from the
        # streamed text by a blank line. Never send it twice: when nothing was
        # streamed (or a plugin hook transformed the response) the block above
        # already delivered final_response. Stop reason is unchanged.
        if (
            result.get("failed")
            and not cancelled
            and conn
            and not suppress_interrupt_response
        ):
            failure_text = final_response or (
                f"Error: {result.get('error') or 'the model request failed'}"
            )
            already_delivered = bool(
                final_response
                and (not streamed_message or result.get("response_transformed"))
            )
            if failure_text and not already_delivered:
                separator = "\\n\\n" if streamed_message else ""
                update = acp.update_agent_message_text(f"{separator}{failure_text}")
                await conn.session_update(session_id, update)

        # Mark this turn idle before draining queued work so recursive prompt()
"""


def main() -> None:
    text = SERVER_PATH.read_text(encoding="utf-8")
    if "failed turns must never end silently" in text:
        return
    if DELIVERY_NEEDLE not in text:
        raise SystemExit(
            f"could not locate final-response delivery block in {SERVER_PATH}"
        )
    SERVER_PATH.write_text(
        text.replace(DELIVERY_NEEDLE, DELIVERY_REPLACEMENT),
        encoding="utf-8",
    )


if __name__ == "__main__":
    main()
