"""Decoded byte limits checked across SDKs against agent-file-contract.json."""

RUNNER_FILE_MAX_BYTES = 50 * 1024 * 1024
SESSION_FILE_MAX_BYTES = 100_000_000
AGENT_FILE_MAX_BYTES = 250 * 1024 * 1024
AGENT_FILE_WRITE_MAX_BYTES = 100 * 1024 * 1024
ATTACHMENT_INLINE_IMAGE_MAX_BYTES = 4 * 1024 * 1024


def check_upload_size(size: int, limit: int, destination: str) -> None:
    if not 0 < size <= limit:
        raise ValueError(f"{destination} uploads must contain 1 to {limit} bytes")
