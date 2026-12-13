"""Opt-in formatting for complete, user-authored Room drafts."""

import re
from collections.abc import Sequence
from typing import cast


# ECMAScript whitespace, matching the TypeScript formatter and frozen 084.
_SPACE = "\t\n\v\f\r \xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
_HEADING = re.compile(r"#{1,6}(?:[" + _SPACE + r"]|$)|```|~~~")
_MISSING = object()


def _text(value: object, field: str) -> str:
    if not isinstance(value, str) or "\0" in value or re.search(r"[\ud800-\udfff]", value):
        raise ValueError(f"Invalid Room {field}")
    return value


def _check_room_settings(fields: dict, *, patch: bool = False, read: bool = False) -> None:
    if "prompt" in fields:
        _text(fields["prompt"], "prompt")
        if not read and fields.keys() & {"purpose", "style", "rules"}:
            raise ValueError("Room prompt cannot be combined with purpose, style or rules")
    if fields.get("title") is not None:
        _text(fields["title"], "title")
    if fields.get("firstMessage") is not None:
        _text(fields["firstMessage"], "firstMessage")
    for key in ("purpose", "style", "rules"):
        if key not in fields or (patch and fields[key] is None):
            continue
        value = fields[key]
        if key == "rules":
            if not isinstance(value, Sequence) or isinstance(value, (str, bytes, bytearray)):
                raise ValueError("Invalid Room rules")
            for rule in value:
                _text(rule, "rule")
        else:
            _text(value, key)


def format_room_prompt(*, prompt: str = cast(str, _MISSING), purpose: str = cast(str, _MISSING),
                       style: str = cast(str, _MISSING),
                       rules: str | Sequence[str] = cast(str, _MISSING)) -> str:
    """Preview a complete draft, or preserve explicit raw Markdown verbatim."""
    fields = {k: v for k, v in {"prompt": prompt, "purpose": purpose, "style": style,
                                "rules": [rules] if isinstance(rules, str) else rules}.items() if v is not _MISSING}
    _check_room_settings(fields)
    if "prompt" in fields:
        return prompt
    sections = []
    for key in ("purpose", "style"):
        text = fields.get(key, "")
        if text.strip(_SPACE):
            sections.append(f"## {key.title()}\n" + re.sub(r"\r\n?", "\n", text))
    bullets = ["- " + line for rule in fields.get("rules", ())
               for line in re.split(r"\r\n?|\n", rule) if line.strip(_SPACE)]
    if bullets:
        sections.append("## Rules\n" + "\n".join(bullets))
    return "\n\n".join(sections)


def unroll_room_prompt(prompt: str) -> dict[str, str | list[str]]:
    """Reopen only a canonical draft that formats back to exactly the same text."""
    raw = {"prompt": _text(prompt, "prompt")}
    draft = {"purpose": "", "style": "", "rules": []}
    if not prompt:
        return draft
    if "\r" in prompt or prompt.endswith("\n"):
        return raw
    headings = ("## Purpose", "## Style", "## Rules")
    previous = -1
    for section in re.split(r"\n\n(?=## )", prompt):
        heading, *body = section.split("\n")
        if heading not in headings or headings.index(heading) <= previous:
            return raw
        previous = headings.index(heading)
        if any(_HEADING.match(line.lstrip(_SPACE)) for line in body):
            return raw
        if heading == "## Rules":
            if not all(line.startswith("- ") for line in body):
                return raw
            draft["rules"] = [line[2:] for line in body]
        else:
            draft[heading[3:].lower()] = "\n".join(body)
    return draft if format_room_prompt(**draft) == prompt else raw
