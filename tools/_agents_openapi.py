"""Shared machinery of the per-surface Agents OpenAPI exporters.

export_agents_rooms_openapi.py and export_agents_skills_openapi.py each
refresh exactly one surface of docs/agents-openapi.json. Both need the same
two steps, so they live here once:

  export(backend)  main.app.openapi() from the sibling private Agents backend,
                   offline: ambient environment cleared, dotenv loading
                   disabled, network access and database engine creation
                   blocked.
  refresh(...)     merge that surface's paths and the component closure they
                   reference into the committed snapshot.

The full app is imported but never started (no lifespan, requests or
dependency execution). Dummy configuration only satisfies import-time
settings validation; it does not supply API schemas. The result is a source
snapshot, not evidence of a deployed backend version.
"""

import json
import os
import sys


def references(value):
    if isinstance(value, dict):
        if "$ref" in value:
            yield value["$ref"]
        for child in value.values():
            yield from references(child)
    elif isinstance(value, list):
        for child in value:
            yield from references(child)


def resolve(document, ref):
    if not ref.startswith("#/"):
        raise ValueError(f"Expected local reference: {ref}")
    value = document
    for part in ref[2:].split("/"):
        value = value[part.replace("~1", "/").replace("~0", "~")]
    return value


def export(backend):
    os.environ.clear()
    os.environ["PYTHON_DOTENV_DISABLED"] = "1"
    os.environ.update({key: "offline" for key in (
        "DATABASE_URL", "HYPER_TRIAL_TIER", "JWT_PUBLIC_KEY", "LITELLM_BASE_URL",
        "LITELLM_MASTER_KEY", "BACKEND_API_KEY", "X402_FACILITATOR_URL",
        "X402_RECIPIENT_ADDRESS", "X402_NETWORK", "STRIPE_SECRET_KEY",
        "STRIPE_WEBHOOK_SECRET", "AGENTS_DOMAIN", "STACK", "HYPER_API_BASE",
    )})
    os.environ.update({key: "1" for key in (
        "X402_MAX_DEADLINE_SECONDS", "X402_MIN_DEADLINE_SECONDS", "X402_SETTLEMENT_TIMEOUT",
        "X402_SETTLEMENT_RETRIES", "X402_CONNECT_TIMEOUT", "X402_MAX_AMOUNT_REQUIRED",
        "X402_MIN_PAYMENT", "DEFAULT_TPM_LIMIT", "DEFAULT_RPM_LIMIT",
    )})
    os.environ.update(
        PLANS_JSON=json.dumps({
            "plans": [{"id": "offline", "slot_grants": {}}],
            "agent_size_presets": {"small": {
                "cpu": 1, "memory": 1, "cpu_request": 1, "memory_request": 1, "storage_gb": 1,
            }},
        }),
        PUBLIC_PLANS_JSON=json.dumps({
            "plans": [], "agent_size_presets": {"small": {"cpu": 1, "memory": 1}},
        }),
    )

    def offline(event, args):
        if event in {"socket.connect", "socket.getaddrinfo", "socket.bind"}:
            raise RuntimeError("Network disabled during OpenAPI export")

    sys.addaudithook(offline)
    import dotenv
    import sqlalchemy
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

    dotenv.load_dotenv = lambda *args, **kwargs: False
    # Deterministic, non-secret test public key; no auth requests are executed.
    os.environ["JWT_PUBLIC_KEY"] = ec.derive_private_key(1, ec.SECP256R1()).public_key().public_bytes(
        Encoding.X962, PublicFormat.UncompressedPoint,
    ).hex()

    def no_db(*args, **kwargs):
        raise RuntimeError("Database disabled during OpenAPI export")

    sqlalchemy.create_engine = no_db
    sys.path.insert(0, str(backend))
    from main import app

    return app.openapi()


def refresh(snapshot, generated, *, path_filter, owned_prefix, noun):
    """Merge one surface of `generated` (an app.openapi() document) into `snapshot`, in place.

    `path_filter` selects the surface's paths. Only those paths and the
    component closure they reference are merged, so unrelated snapshot content
    is preserved. Components named `<owned_prefix>*` may change in lockstep
    with the paths (the surface owns them); any other component that would
    change is unrelated drift and fails instead of being re-published.
    Returns (paths, referenced components).
    """
    paths = snapshot["paths"]
    owned = {path: item for path, item in generated["paths"].items() if path_filter(path)}
    if not owned:
        raise ValueError(f"Backend exported no {noun} paths")
    # Replace the surface's paths in place: re-inserting the whole block at
    # the end would make --check depend on which surface exporter ran last.
    for path in [path for path in paths if path_filter(path) and path not in owned]:
        del paths[path]
    paths.update(owned)

    pending = list(references(owned))
    # Security requirements name components rather than using $ref.
    for item in owned.values():
        for operation in item.values():
            for requirement in operation.get("security", []):
                pending.extend(f"#/components/securitySchemes/{name}" for name in requirement)
    seen = set()
    while pending:
        ref = pending.pop()
        if ref in seen:
            continue
        seen.add(ref)
        _, component_root, category, name = ref.split("/")
        if component_root != "components":
            raise ValueError(f"Unexpected reference: {ref}")
        value = resolve(generated, ref)
        components = snapshot.setdefault("components", {}).setdefault(category, {})
        if name in components and components[name] != value and not name.startswith(owned_prefix):
            raise ValueError(f"Shared component changed: {ref}")
        components[name] = value
        pending.extend(references(value))
    for ref in references(snapshot):
        resolve(snapshot, ref)
    return owned, seen
