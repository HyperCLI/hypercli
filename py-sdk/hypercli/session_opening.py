"""Compatibility imports. Use hypercli.first_message for correlation metadata."""
from .first_message import (
    FIRST_MESSAGE_META_KEY as SESSION_OPENING_META_KEY,
    FirstMessageError as SessionOpeningError,
    create_first_message_metadata as create_session_opening_metadata,
    first_message_meta,
    first_message_of as session_opening_of,
)


def session_opening_meta(opening):
    """Keep the original keyword argument for existing callers."""
    return first_message_meta(opening)
