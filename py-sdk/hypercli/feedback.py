"""Feedback API - in-app bug reports on the agents control base.

One multipart POST carries the report text plus up to five screenshot or
screen-recording attachments; the backend attributes the report to the
authenticated identity and records the submission in the bug_reports table
(agents/backend/feedback/routes.py).
"""
from dataclasses import dataclass
import mimetypes
from typing import TYPE_CHECKING

import httpx

from .http import APIError

if TYPE_CHECKING:
    from .http import HTTPClient


@dataclass
class FeedbackAttachment:
    """One screenshot or screen recording bound to a report submission."""

    filename: str
    blob: bytes
    content_type: str | None = None


@dataclass
class BugReportReceipt:
    id: str
    attachment_count: int
    status: str


class FeedbackAPI:
    def __init__(self, http: "HTTPClient", *, timeout: float | None = None):
        self._http = http
        self._timeout = timeout

    def submit_bug_report(
        self,
        text: str,
        *,
        attachments: list[FeedbackAttachment] | None = None,
        app_version: str | None = None,
        agent_id: str | None = None,
        session_id: str | None = None,
        timeout: float | None = None,
    ) -> BugReportReceipt:
        """Submit one bug report on ``POST /feedback``. Returns the backend storage receipt."""
        data = {"text": text}
        if app_version:
            data["app_version"] = app_version
        if agent_id:
            data["agent_id"] = agent_id
        if session_id:
            data["session_id"] = session_id
        files = [
            ("attachments", (
                attachment.filename,
                attachment.blob,
                attachment.content_type
                or mimetypes.guess_type(attachment.filename)[0]
                or "application/octet-stream",
            ))
            for attachment in (attachments or [])
        ]
        with httpx.Client(timeout=self._timeout or timeout or self._http.timeout) as client:
            response = client.post(
                f"{self._http.base_url}/feedback",
                headers={"Authorization": f"Bearer {self._http.api_key}"},
                data=data,
                files=files,
            )
        if response.status_code >= 400:
            try:
                detail = response.json().get("detail", response.text)
            except Exception:
                detail = response.text
            raise APIError(response.status_code, detail)
        payload = response.json()
        return BugReportReceipt(
            id=str(payload.get("id") or ""),
            attachment_count=int(payload.get("attachment_count") or 0),
            status=str(payload.get("status") or ""),
        )
