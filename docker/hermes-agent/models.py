#!/usr/bin/env python3
import json
import os
from pathlib import Path

# Hermes' own YAML 1.1 policy module (the venv no longer ships PyYAML — the
# config system moved to ruamel behind hermes_yaml); same shape as
# yaml.safe_load/safe_dump.
from hermes_yaml import safe_dump, safe_load


def csv(name: str) -> list[str]:
    raw = os.environ.get(name, "")
    values = [part.strip() for part in raw.split(",") if part.strip()]
    return list(dict.fromkeys(values))


models = csv("HYPER_MODELS")
embedding_models = csv("HYPER_EMBEDDING_MODELS")

if models:
    path = Path(os.environ["CONFIG_PATH"])
    config = safe_load(path.read_text(encoding="utf-8")) or {}
    config.setdefault("model", {})["default"] = models[0]
    path.write_text(safe_dump(config, sort_keys=False), encoding="utf-8")

if models or embedding_models:
    path = Path(os.environ["MEM0_CONFIG_PATH"])
    if path.exists():
        config = json.loads(path.read_text(encoding="utf-8"))
        oss = config.setdefault("oss", {})
        if models:
            oss.setdefault("llm", {}).setdefault("config", {})["model"] = models[0]
        if embedding_models:
            embedder = oss.setdefault("embedder", {}).setdefault("config", {})
            # mem0's factory splats this dict into BaseEmbedderConfig(**config);
            # only the singular `model` key exists there. A plural `models` key
            # made every OSSBackend construction fail with an unexpected-kwarg
            # TypeError (hermes-memory matrix cell).
            embedder["model"] = embedding_models[0]
        path.write_text(json.dumps(config, indent=2) + "\n", encoding="utf-8")
