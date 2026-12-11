#!/usr/bin/env python3
from __future__ import annotations

import json
import os
import sys
import tempfile
from pathlib import Path

API_BASE_ENV = "HYPER_INFERENCE_BASE"
PRODUCT_BASE_ENV = "HYPER_API_BASE"


def _openai_base_url() -> str:
    """OSS LLM/embedder endpoint derived from the launch's inference base.

    The baked mem0.json pins the prod product host as the inert default.
    mem0's openai provider prefers the config's openai_base_url over the
    OPENAI_BASE_URL env var, so environment alone can never redirect a seeded
    config; rewrite the config here from the inference-only base
    (HYPER_INFERENCE_BASE, falling back to the product base the model path
    used before the split — config.yaml's provider api + the entrypoint's
    HYPER_ACP_WS_URL derivation keep their own bases). Caller-supplied path
    prefixes are preserved. Returns "" when no usable base is set: the baked
    value then stands.
    """
    base = (
        os.environ.get(API_BASE_ENV, "")
        or os.environ.get(PRODUCT_BASE_ENV, "")
    ).strip().rstrip("/")
    if not base:
        return ""
    if not base.lower().startswith(("http://", "https://")):
        return ""
    return f"{base}/v1"


def main() -> None:
    if len(sys.argv) != 2:
        raise SystemExit("usage: configure_mem0.py /path/to/mem0.json")

    path = Path(sys.argv[1])
    if not path.exists() or path.is_symlink():
        return

    try:
        config = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return
    if not isinstance(config, dict):
        raise SystemExit(f"{path} must contain a JSON object")

    original = json.dumps(config, sort_keys=True)

    openai_base_url = _openai_base_url()
    if openai_base_url:
        oss = config.get("oss")
        if isinstance(oss, dict):
            for block_name in ("llm", "embedder"):
                block = oss.get(block_name)
                if not isinstance(block, dict):
                    continue
                if str(block.get("provider") or "").strip().lower() != "openai":
                    continue
                block_config = block.setdefault("config", {})
                if isinstance(block_config, dict):
                    block_config["openai_base_url"] = openai_base_url

    if json.dumps(config, sort_keys=True) == original:
        return

    fd, temporary_name = tempfile.mkstemp(
        dir=path.parent,
        prefix=f".{path.name}.",
        suffix=".tmp",
        text=True,
    )
    temporary = Path(temporary_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(config, handle, indent=2, sort_keys=True)
            handle.write("\n")
        os.chmod(temporary, 0o600)
        os.replace(temporary, path)
    except Exception:
        try:
            temporary.unlink()
        except OSError:
            pass
        raise


if __name__ == "__main__":
    main()
