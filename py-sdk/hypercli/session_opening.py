"""The single approved product correlation extension; all other ACP behavior stays vanilla.

The root ACP policy permits exactly one HyperCLI ``_meta`` semantic: the
``com.hypercli/session-opening`` record on a deliberate fresh-DM ``session/new``
and its single opening ``session/prompt``. SDKs construct and validate it;
Backend and Hyper-ACP preserve it as opaque metadata. The record carries no
prompt text, persona content or secrets.
"""
import re
import uuid

SESSION_OPENING_META_KEY = "com.hypercli/session-opening"

_FIELDS = frozenset({"app", "version", "requestId", "agentId", "runner"})
_UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", re.IGNORECASE)


class SessionOpeningError(ValueError):
    """Invalid session-opening metadata; the record is refused, never coerced."""


def _valid_metadata(value):
    """Strict reader: exact closed field set, bounded non-blank strings, UUID, bool."""
    if not isinstance(value, dict):
        return None
    keys = set(value)
    if len(keys) != len(_FIELDS) or keys != _FIELDS:
        return None
    if value["app"] != "hypercli":
        return None
    version = value["version"]
    agent_id = value["agentId"]
    if not isinstance(version, str) or not version.strip() or len(version) > 128:
        return None
    if not isinstance(agent_id, str) or not agent_id.strip() or len(agent_id) > 128:
        return None
    if not isinstance(value["requestId"], str) or not _UUID.fullmatch(value["requestId"]):
        return None
    if type(value["runner"]) is not bool:
        return None
    return {
        "app": "hypercli",
        "version": version,
        "requestId": value["requestId"],
        "agentId": agent_id,
        "runner": value["runner"],
    }


def create_session_opening_metadata(agent_id, runner, *, version=None, request_id=None):
    """Allocate correlation for one deliberate fresh-DM opening; reuse it on new and its prompt.

    ``version`` defaults to the SDK's committed release version and
    ``request_id`` to a fresh UUID. Validation is strict: a malformed input is
    refused instead of coerced.
    """
    if version is None:
        from . import __version__
        version = __version__
    if request_id is None:
        request_id = str(uuid.uuid4())
    metadata = _valid_metadata({
        "app": "hypercli",
        "version": version,
        "requestId": request_id,
        "agentId": agent_id,
        "runner": runner,
    })
    if metadata is None:
        raise SessionOpeningError("Invalid session opening metadata")
    return metadata


def session_opening_meta(opening):
    """Construct the approved ACP metadata; arbitrary content or extra fields are refused."""
    metadata = _valid_metadata(opening)
    if metadata is None:
        raise SessionOpeningError("Invalid session opening metadata")
    return {"_meta": {SESSION_OPENING_META_KEY: metadata}}


def session_opening_of(params):
    """Read provenance from retained request params; invalid or unrelated metadata has no meaning."""
    if not isinstance(params, dict):
        return None
    meta = params.get("_meta")
    if not isinstance(meta, dict):
        return None
    return _valid_metadata(meta.get(SESSION_OPENING_META_KEY))
