#!/usr/bin/env python3
from __future__ import annotations

from pathlib import Path

SERVER_PATH = Path("/opt/hermes/acp_adapter/server.py")

# Anchor: the single place _finish_turn delivers the final response, followed
# by the turn-teardown finally block. stream_update(session_id, update) is
# called from exactly one site in the file, so the block is unambiguous.
DELIVERY_NEEDLE = """                await conn.session_update(session_id, update)

        finally:
            # Go idle before draining so recursive prompt() calls can acquire the session.
"""

DELIVERY_REPLACEMENT = """                await conn.session_update(session_id, update)

            # --- HyperCLI: failed turns must never end silently -------------------
            # conversation_loop returns failed=True with the failure summary in
            # final_response on non-retryable model errors (e.g. the gateway's
            # HTTP 403 missing_token_budget). The block above only delivers
            # final_response when nothing was streamed yet, so a failure that
            # lands after some text already streamed (e.g. before a tool call)
            # would end the turn silently. Deliver the failure text here too,
            # separated from any streamed text by a blank line. Never send it
            # twice: the block above already delivered when nothing was streamed
            # (or a plugin hook transformed the response). Stop reason is
            # unchanged.
            if (
                result.get("failed")
                and not cancelled
                and conn
                and not suppress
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

        finally:
            # Go idle before draining so recursive prompt() calls can acquire the session.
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
