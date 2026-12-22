from __future__ import annotations

"""Renders API"""
from dataclasses import dataclass, field
from datetime import datetime, timezone
from json import JSONDecodeError
import time
from typing import TYPE_CHECKING, Any, List

if TYPE_CHECKING:
    from .http import HTTPClient
from .http import APIError


@dataclass
class Render:
    render_id: str
    state: str
    template: str | None = None
    render_type: str | None = None
    tags: list[str] | None = None
    result_url: str | None = None
    error: str | None = None
    created_at: float | None = None
    started_at: float | None = None
    completed_at: float | None = None
    result_file_id: str | None = None

    @classmethod
    def from_dict(cls, data: dict) -> "Render":
        return cls(
            render_id=data.get("id") or data.get("render_id", ""),
            state=data.get("state", ""),
            template=data.get("template") or data.get("meta", {}).get("template"),
            render_type=data.get("type") or data.get("render_type"),
            tags=list(data.get("tags") or []),
            result_url=data.get("result_url"),
            result_file_id=data.get("result_file_id"),
            error=data.get("error"),
            created_at=data.get("created_at"),
            started_at=data.get("started_at"),
            completed_at=data.get("completed_at"),
        )


@dataclass
class RenderStatus:
    render_id: str
    state: str
    progress: float | None = None
    result_file_id: str | None = None
    result_url: str | None = field(default=None, repr=False)
    error: str | None = field(default=None, repr=False)

    @classmethod
    def from_dict(cls, data: dict) -> "RenderStatus":
        return cls(
            render_id=data.get("id") or data.get("render_id", ""),
            state=data.get("state", ""),
            progress=data.get("progress"),
            result_file_id=data.get("result_file_id"),
            result_url=data.get("result_url"),
            error=data.get("error"),
        )


class Renders:
    """Renders API wrapper"""

    DEFAULT_WAIT_TIMEOUT = 3600.0
    DEFAULT_QUEUE_GRACE = 1800.0
    DEFAULT_ACTIVE_GRACE = 300.0

    def __init__(self, http: "HTTPClient", auth_http: "HTTPClient" | None = None):
        self._http = http
        self._auth_http = auth_http or http

    @staticmethod
    def _parse_render_timestamp(value: Any) -> float | None:
        if value is None:
            return None
        if isinstance(value, (int, float)):
            return float(value)
        if isinstance(value, str):
            try:
                return datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone(timezone.utc).timestamp()
            except ValueError:
                return None
        return None

    def catalog(self) -> dict[str, Any]:
        """Discover the same deployment catalog used by render admission."""
        return self._http.get("/agents/flow/catalog")

    def submit(self, family: str, template: str, inputs: dict[str, Any] | None = None) -> Render:
        """Submit upstream input names; media values are owned file_id bindings."""
        params = {"family": family, "template": template, "inputs": inputs or {}}
        if self._has_included_render():
            return self._submit_once("/agents/flow/catalog", params)
        return self.create(params)

    def _submit_once(self, path: str, payload: dict[str, Any]) -> Render:
        try:
            data = self._http.post(path, json=payload, retries=1)
        except (JSONDecodeError, UnicodeDecodeError):
            # Raise outside the handler so the decoder's body isn't retained.
            data = None
        if isinstance(data, dict):
            ids = [data[key] for key in ("id", "render_id") if key in data]
            if ids and all(isinstance(value, str) and value.strip() and value == ids[0] for value in ids):
                try:
                    return Render.from_dict(data)
                except (AttributeError, TypeError):
                    pass
        raise ValueError("Invalid render receipt; submission outcome unknown")

    def _has_included_render(self) -> bool:
        access = self._auth_http.get("/agents/flow/access")
        if not isinstance(access, dict) or type(access.get("render")) is not bool:
            raise ValueError("Invalid render entitlement response")
        return access["render"]

    def _post_flow(self, flow_type: str, payload: dict[str, Any]) -> Render:
        included = self._has_included_render()
        if included and flow_type in ("audio-to-text", "text-to-speech"):
            raise ValueError("Included Render does not support audio flows. Use Voice for transcription or speech. No render submitted.")
        primary = f"/agents/flow/{flow_type}" if included else f"/api/flow/{flow_type}"
        return self._submit_once(primary, payload)

    def _get_render(self, render_id: str, *, status: bool = False) -> dict[str, Any]:
        suffix = "/status" if status else ""
        primary = f"/agents/flow/renders/{render_id}{suffix}" if self._has_included_render() else f"/api/flow/renders/{render_id}{suffix}"
        try:
            return self._http.get(primary)
        except APIError as exc:
            if primary.startswith("/agents/flow/") and exc.status_code in {403, 404}:
                return self._http.get(f"/api/flow/renders/{render_id}{suffix}")
            raise

    def _delete_render(self, render_id: str) -> dict:
        primary = f"/agents/flow/renders/{render_id}" if self._has_included_render() else f"/api/flow/renders/{render_id}"
        try:
            return self._http.delete(primary)
        except APIError as exc:
            if primary.startswith("/agents/flow/") and exc.status_code in {403, 404}:
                return self._http.delete(f"/api/flow/renders/{render_id}")
            raise

    def list(
        self,
        state: str = None,
        template: str = None,
        type: str = None,
        tags: list[str] | None = None,
    ) -> list[Render]:
        """List all renders.

        Args:
            state: Filter by state (e.g., "pending", "running", "completed")
            template: Filter by template name
            type: Filter by render type (e.g., "comfyui")
        """
        params = {}
        if state:
            params["state"] = state
        if template:
            params["template"] = template
        if type:
            params["type"] = type
        if tags:
            params["tag"] = list(tags)

        path = "/agents/flow/renders" if type in (None, "comfyui") and self._has_included_render() else "/api/renders"
        data = self._http.get(path, params=params or None)
        # Handle paginated response
        items = data.get("items", data) if isinstance(data, dict) else data
        return [Render.from_dict(r) for r in items]

    def get(self, render_id: str) -> Render:
        """Get render details"""
        data = self._get_render(render_id)
        return Render.from_dict(data)

    def create(
        self,
        params: dict,
        render_type: str = "comfyui",
        notify_url: str = None,
        tags: list[str] | None = None,
    ) -> Render:
        """Create a new render.

        Args:
            params: Render parameters (workflow-specific)
            render_type: Type of render (default: "comfyui")
            notify_url: Optional webhook URL for completion notification
        """
        payload = {
            "type": render_type,
            "params": params,
        }
        if notify_url:
            payload["notify_url"] = notify_url
        if tags:
            payload["tags"] = list(tags)

        return self._submit_once("/api/renders", payload)

    def cancel(self, render_id: str) -> dict:
        """Cancel a render"""
        return self._delete_render(render_id)

    def status(self, render_id: str) -> RenderStatus:
        """Get render status (lightweight polling endpoint)"""
        data = self._get_render(render_id, status=True)
        return RenderStatus.from_dict(data)

    def wait(
        self,
        render_id: str,
        timeout: float = DEFAULT_WAIT_TIMEOUT,
        poll_interval: float = 5.0,
        queue_grace: float = DEFAULT_QUEUE_GRACE,
        active_grace: float = DEFAULT_ACTIVE_GRACE,
    ) -> Render:
        """Wait for a render to reach a terminal state.

        This tolerates long queue times in shared dev environments by granting
        one bounded queue grace window and one bounded active-runtime grace
        window when the render only starts near the original deadline.
        """
        deadline = time.time() + timeout
        queue_grace_used = False
        active_grace_used = False
        last_render: Render | None = None

        while True:
            render = self.get(render_id)
            last_render = render
            state = (render.state or "").lower()
            if state in {"completed", "failed", "cancelled"}:
                return render

            now = time.time()
            if now >= deadline:
                started_at = self._parse_render_timestamp(render.started_at)
                if not queue_grace_used and started_at is None:
                    queue_grace_used = True
                    deadline = now + queue_grace
                elif not active_grace_used and started_at is not None:
                    active_grace_used = True
                    deadline = max(deadline, started_at + active_grace)
                else:
                    raise TimeoutError(
                        f"Render {render_id} did not complete within {timeout:.0f}s "
                        f"(+{queue_grace:.0f}s queue grace, +{active_grace:.0f}s active grace); "
                        f"last_render={last_render}"
                    )

            time.sleep(poll_interval)

    # =========================================================================
    # Flow endpoints - simplified interfaces
    # =========================================================================

    def create_flow(self, flow_type: str, **kwargs) -> Render:
        """Create a flow render via subscription flow when available, otherwise paid flow."""
        payload = {k: v for k, v in kwargs.items() if v is not None}
        media = {
            "image-to-video": ((1,), "one image"),
            "image-to-image": ((1, 2, 3), "1-3 images"),
            "speaking-video": ((2,), "image then audio"),
        }
        if flow_type in media:
            counts, expected = media[flow_type]
            ids = payload.get("file_ids")
            if (
                any(key in payload for key in ("image_url", "image_urls", "audio_url"))
                or not isinstance(ids, list)
                or len(ids) not in counts
                or any(not isinstance(fid, str) or not fid.strip() or "://" in fid for fid in ids)
            ):
                raise ValueError(f"{flow_type} requires owned file_ids ({expected}); upload media with client.files.upload first")
        return self._post_flow(flow_type, payload)

    def text_to_image(
        self,
        prompt: str,
        negative: str = None,
        width: int = None,
        height: int = None,
        notify_url: str = None,
    ) -> Render:
        """Generate an image using Qwen Image 2.1.

        Args:
            prompt: Text description of the image
            negative: Optional negative prompt (things to avoid)
            width: Optional output width
            height: Optional output height
            notify_url: Optional webhook URL for completion notification

        Example:
            render = client.renders.text_to_image("a cat wearing sunglasses")
        """
        return self.create_flow("text-to-image", prompt=prompt, negative=negative, width=width, height=height, notify_url=notify_url)

    def text_to_video(
        self,
        prompt: str,
        negative: str = None,
        width: int = None,
        height: int = None,
        notify_url: str = None,
    ) -> Render:
        """Generate a video using LTX 2.3.

        Args:
            prompt: Text description of the video
            negative: Optional negative prompt (things to avoid)
            width: Optional video width
            height: Optional video height
            notify_url: Optional webhook URL for completion notification

        Example:
            render = client.renders.text_to_video("a cat walking through a garden")
        """
        return self.create_flow("text-to-video", prompt=prompt, negative=negative, width=width, height=height, notify_url=notify_url)

    def image_to_video(
        self,
        prompt: str,
        image_url: str = None,
        file_ids: List[str] = None,
        negative: str = None,
        width: int = None,
        height: int = None,
        notify_url: str = None,
    ) -> Render:
        """Animate an image using LTX 2.3.

        Args:
            prompt: Description of the motion/animation
            file_ids: Pre-uploaded file IDs [image_id]
            negative: Optional negative prompt (things to avoid)
            width: Optional video width
            height: Optional video height
            notify_url: Optional webhook URL for completion notification

        Example:
            render = client.renders.image_to_video("dancing", file_ids=[image_id])
        """
        return self.create_flow("image-to-video", prompt=prompt, image_url=image_url, file_ids=file_ids, negative=negative, width=width, height=height, notify_url=notify_url)

    def speaking_video(
        self,
        prompt: str,
        image_url: str = None,
        audio_url: str = None,
        file_ids: List[str] = None,
        negative: str = None,
        length: int = None,
        width: int = None,
        height: int = None,
        notify_url: str = None,
    ) -> Render:
        """Generate an image-and-audio-driven video using LTX 2.3.

        Args:
            prompt: Description of the scene/character
            file_ids: Pre-uploaded file IDs [image_id, audio_id]
            negative: Optional negative prompt (things to avoid)
            length: Video length in frames at 25fps (calculated from audio duration)
            width: Optional video width
            height: Optional video height
            notify_url: Optional webhook URL for completion notification

        Example:
            render = client.renders.speaking_video(
                "A person talking to camera",
                file_ids=[image_id, audio_id]
            )
        """
        return self.create_flow("speaking-video", prompt=prompt, image_url=image_url, audio_url=audio_url, file_ids=file_ids, negative=negative, length=length, width=width, height=height, notify_url=notify_url)

    def image_to_image(
        self,
        prompt: str,
        image_urls: List[str] = None,
        file_ids: List[str] = None,
        negative: str = None,
        width: int = None,
        height: int = None,
        notify_url: str = None,
    ) -> Render:
        """Transform images using Qwen Image 2.1 Edit.

        Args:
            prompt: Description of the transformation
            file_ids: One to three owned image IDs, main image first.
            negative: Optional negative prompt (things to avoid)
            width: Optional output width
            height: Optional output height
            notify_url: Optional webhook URL for completion notification

        Example:
            render = client.renders.image_to_image(
                "Apply the artistic style from the references",
                file_ids=[subject_id, style_id]
            )
        """
        return self.create_flow("image-to-image", prompt=prompt, image_urls=image_urls, file_ids=file_ids, negative=negative, width=width, height=height, notify_url=notify_url)

    def audio_to_text(
        self,
        audio_url: str = None,
        file_ids: List[str] = None,
        notify_url: str = None,
    ) -> Render:
        """Transcribe audio/video to text using WhisperX.

        Provide input as a URL or pre-uploaded file ID:
        - URL: audio_url="https://..."
        - File ID: file_ids=["audio_file_id"]

        Args:
            audio_url: URL of the audio or video file to transcribe
            file_ids: Pre-uploaded file IDs [audio_id]
            notify_url: Optional webhook URL for completion notification

        Returns:
            Render object. When completed, result_url points to a JSON file
            containing {"text": "transcription..."}.

        Example:
            render = client.renders.audio_to_text("https://example.com/recording.mp3")
            render = client.renders.audio_to_text(file_ids=["abc123"])
        """
        return self.create_flow("audio-to-text", audio_url=audio_url, file_ids=file_ids, notify_url=notify_url)

    def text_to_speech(
        self,
        text: str,
        mode: str = "custom",
        language: str = "Auto",
        speaker: str = None,
        style: str = None,
        model_size: str = None,
        voice_description: str = None,
        ref_audio_url: str = None,
        file_ids: List[str] = None,
        ref_text: str = None,
        use_xvector_only: bool = None,
        notify_url: str = None,
    ) -> Render:
        """Generate speech from text using Qwen3-TTS.

        Three modes:
        - "custom": Predefined speakers with optional style instructions
        - "design": Describe any voice in natural language
        - "clone": Clone a voice from reference audio

        Args:
            text: Text to synthesize
            mode: TTS mode ("custom", "design", or "clone")
            language: Language (Auto, English, Chinese, Japanese, Korean, etc.)
            speaker: Speaker name for custom mode (Ryan, Serena, etc.)
            style: Style instruction for custom mode (e.g. "Speak cheerfully")
            model_size: Model size ("0.6B" or "1.7B")
            voice_description: Voice description for design mode
            ref_audio_url: Reference audio URL for clone mode
            ref_text: Transcript of reference audio for clone mode
            use_xvector_only: Use x-vector only for clone mode
            notify_url: Optional webhook URL for completion notification

        Returns:
            Render object. When completed, result_url points to the WAV audio file.

        Example:
            render = client.renders.text_to_speech("Hello!", mode="design",
                voice_description="A young Indian male, enthusiastic")
        """
        return self.create_flow(
            "text-to-speech",
            text=text,
            mode=mode,
            language=language,
            speaker=speaker,
            style=style,
            model_size=model_size,
            voice_description=voice_description,
            ref_audio_url=ref_audio_url,
            file_ids=file_ids,
            ref_text=ref_text,
            use_xvector_only=use_xvector_only,
            notify_url=notify_url,
        )
