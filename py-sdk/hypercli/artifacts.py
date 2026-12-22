"""Product session artifacts. Raw history and resolution responses remain evidence."""

from __future__ import annotations

from typing import Any, Literal, TypedDict


class ArtifactOption(TypedDict):
    id: str
    label: str


class ChoiceInteraction(TypedDict):
    kind: Literal["reply", "multi-select"]
    options: list[ArtifactOption]


class _TextOptions(TypedDict, total=False):
    maxLength: int
    placeholder: str


class TextInteraction(_TextOptions):
    kind: Literal["text"]
    label: str


ArtifactInteraction = ChoiceInteraction | TextInteraction


class _Display(TypedDict, total=False):
    title: str
    interaction: ArtifactInteraction


class SessionArtifact(_Display):
    v: int | float
    data: dict[str, Any]


class _Answer(TypedDict, total=False):
    optionId: str
    optionIds: list[str]
    text: str


class ArtifactReceipt(_Answer):
    requestId: str
    actorId: str
    resolvedAt: str


class ArtifactResolutionEvent(TypedDict):
    type: Literal["artifact_resolution"]
    sessionId: str
    artifactId: str
    rev: int
    decision: Literal["answered", "dismissed", "expired"]
    receipt: ArtifactReceipt | None


class _ReplyState(TypedDict, total=False):
    decision: Literal["pending", "answered", "dismissed", "expired"]
    expiresAt: str
    receipt: ArtifactReceipt


class ArtifactRevision(_ReplyState):
    sessionId: str
    artifactId: str
    rev: int
    uri: str
    artifact: SessionArtifact
    provenance: list[Any]


class ArtifactResolutionRequest(_Answer):
    v: Literal[1] | float
    rev: int
    requestId: str
    intent: Literal["choose", "answer", "dismiss"]


# ECMAScript trim differs from str.strip() for BOM, NEL and control separators.
_SPACE = "\t\n\v\f\r \xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"


def _string(value: Any) -> bool:
    return isinstance(value, str) and not any(0xD800 <= ord(c) <= 0xDFFF for c in value)


def _nonblank(value: Any) -> bool:
    return _string(value) and bool(value.strip(_SPACE))


def _positive(value: Any) -> bool:
    return type(value) is int and 0 < value < 2**53


def _receipt(value: Any) -> bool:
    return (isinstance(value, dict)
            and all(_nonblank(value.get(k)) for k in ("requestId", "actorId", "resolvedAt"))
            and all(_string(value[k]) for k in ("optionId", "text") if k in value)
            and ("optionIds" not in value or isinstance(value["optionIds"], list)
                 and all(map(_string, value["optionIds"]))))


def _committed_receipt(value: Any, decision: str) -> bool:
    if not _receipt(value) or len(value["requestId"]) > 128:
        return False
    fields = value.keys() - {"requestId", "actorId", "resolvedAt"}
    if decision == "dismissed":
        return not fields
    if decision != "answered":
        return False
    if fields == {"optionId"}:
        return _nonblank(value["optionId"])
    if fields == {"optionIds"}:
        ids = value["optionIds"]
        return 1 <= len(ids) <= 8 and all(map(_nonblank, ids)) and len(set(ids)) == len(ids)
    if fields == {"text"}:
        text = value["text"]
        return 1 <= len(text) <= 240 and text == text.strip(_SPACE)
    return False


def _resolution_event(frame: dict, session_id: str) -> ArtifactResolutionEvent | None:
    if (frame.get("type") != "artifact_resolution"
            or frame.keys() != {"type", "sessionId", "artifactId", "rev", "decision", "receipt"}
            or not _nonblank(session_id) or frame["sessionId"] != session_id
            or not _nonblank(frame["artifactId"]) or not _positive(frame["rev"])):
        return None
    if frame["decision"] == "expired" and frame["receipt"] is None:
        return frame
    if _committed_receipt(frame["receipt"], frame["decision"]):
        return frame
    return None


def _supported(value: Any) -> bool:
    if not isinstance(value, dict):
        return False
    if value.get("kind") == "text":
        limit = value.get("maxLength", 240)
        return (not value.keys() - {"kind", "label", "maxLength", "placeholder"}
                and _nonblank(value.get("label")) and _string(value.get("placeholder", ""))
                and _positive(limit) and limit <= 240)
    options = value.get("options")
    return (value.get("kind") in ("reply", "multi-select") and set(value) == {"kind", "options"}
            and isinstance(options, list) and 1 <= len(options) <= 8
            and all(isinstance(o, dict) and set(o) == {"id", "label"}
                    and _nonblank(o["id"]) and _nonblank(o["label"]) for o in options)
            and len({o["id"] for o in options}) == len(options))


def _revision(wire: Any, session_id: str, artifact_id: str | None = None,
              rev: int | None = None, *, evidence: bool = False) -> ArtifactRevision:
    """Narrow a publication without mutating its source. POST evidence is never reordered."""
    if (not isinstance(wire, dict) or not _nonblank(session_id) or wire.get("sessionId") != session_id
            or not _nonblank(wire.get("artifactId")) or not _positive(wire.get("rev"))
            or (artifact_id is not None and wire["artifactId"] != artifact_id)
            or (rev is not None and wire["rev"] != rev)
            or not isinstance(wire.get("uri"), str) or not isinstance(wire.get("provenance"), list)
            or ("receipt" in wire and not _receipt(wire["receipt"]))
            or ("decision" in wire and wire["decision"] not in ("pending", "answered", "dismissed", "expired"))
            or not isinstance(wire.get("artifact"), dict)):
        raise ValueError("Invalid or mismatched artifact revision")
    artifact = wire["artifact"]
    version = artifact.get("v")
    if (type(version) not in (int, float) or version < 1 or version % 1
            or not isinstance(artifact.get("data"), dict)):
        raise ValueError("Unsupported artifact revision")
    if evidence or "interaction" not in artifact:
        return wire
    interaction = artifact["interaction"]
    if version != 1 or not _supported(interaction):
        display = artifact.copy()
        del display["interaction"]
        return {**wire, "artifact": display}
    receipt = wire.get("receipt")
    if interaction["kind"] == "multi-select" and isinstance(receipt, dict):
        ids = receipt.get("optionIds")
        order = [option["id"] for option in interaction["options"]]
        if (isinstance(ids, list) and all(i in order for i in ids)
                and len(ids) == len(set(ids))):
            return {**wire, "receipt": {**receipt, "optionIds": [i for i in order if i in ids]}}
    return wire


def _resolution(request: ArtifactResolutionRequest) -> dict:
    """Construct only a closed answer. The server owns option membership and replay."""
    invalid = ValueError("Invalid artifact resolution")
    if (not isinstance(request, dict) or type(request.get("v")) not in (int, float) or request["v"] != 1
            or not _positive(request.get("rev")) or not _nonblank(request.get("requestId"))
            or len(request["requestId"]) > 128):
        raise invalid
    fields = request.keys() - {"v", "rev", "intent", "requestId"}
    intent = request.get("intent")
    if intent == "dismiss" and not fields:
        return dict(request)
    if intent == "answer" and fields == {"text"} and _nonblank(request["text"]):
        text = request["text"].strip(_SPACE)
        if len(text) <= 240:
            return {**request, "text": text}
    if intent == "choose":
        if fields == {"optionId"} and _nonblank(request["optionId"]):
            return dict(request)
        if fields == {"optionIds"}:
            ids = request["optionIds"]
            if isinstance(ids, list) and ids and all(map(_nonblank, ids)) and len(set(ids)) == len(ids):
                return {**request, "optionIds": list(ids)}
    raise invalid
