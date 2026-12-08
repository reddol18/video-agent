"""이미지 주소(URL)로 푸티지 이미지 가져오기.

- `POST /api/projects/{id}/studio/image-url/import` `{url, label?}` → `{asset}`
  이미지를 내려받아 footage_dir 에 저장하고 studio_assets 에 이미지 자산으로 등록한다.
  한 번에 한 장(이미지는 작아 동기 처리). 여러 장은 프론트가 순서대로 부른다.

형식 판정은 Content-Type 이 아니라 **파일 앞부분(매직 바이트)** 으로 한다. CDN 이
`application/octet-stream` 을 주거나 확장자가 없는 주소가 흔하기 때문이다.
- jpg / png / gif / webp: 그대로 저장
- 그 밖에 ffmpeg 가 읽는 이미지(avif, bmp, tiff 등): png 로 변환해 저장
- HTML(웹페이지 주소)·SVG: 거부하고 "이미지 주소 복사" 안내
"""
from __future__ import annotations

import os
import re
import subprocess
import tempfile
import uuid
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import unquote, urlparse

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from .. import state as store
from ..footage_paths import SUFFIX_PAREN, resolve_footage_name
from ..models import FootageAsset

import sys as _sys_ffpath
_ROOT_FFPATH = Path(__file__).parent.parent.parent.parent
if str(_ROOT_FFPATH) not in _sys_ffpath.path:
    _sys_ffpath.path.insert(0, str(_ROOT_FFPATH))
from src.utils.ffmpeg_utils import ffmpeg_bin

router = APIRouter(prefix="/api/projects", tags=["image-url-import"])

# 이미지 한 장 최대 크기.
_MAX_BYTES = 30 * 1024 * 1024
_TIMEOUT = 30.0

_NOT_IMAGE_HINT = (
    "이미지 파일 주소가 아닙니다(웹페이지 주소일 수 있습니다). "
    "브라우저에서 이미지를 오른쪽 클릭해 '이미지 주소 복사'로 얻은 주소를 넣어 주세요."
)


class ImageUrlImportRequest(BaseModel):
    url: str
    label: str = ""


def sniff_image_ext(head: bytes) -> str | None:
    """매직 바이트로 바로 저장 가능한 이미지 확장자를 판정. 모르면 None."""
    if head.startswith(b"\xff\xd8\xff"):
        return ".jpg"
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return ".png"
    if head[:6] in (b"GIF87a", b"GIF89a"):
        return ".gif"
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return ".webp"
    return None


def looks_like_markup(head: bytes) -> bool:
    """HTML/SVG/XML 같은 텍스트 마크업이면 True (이미지로 쓰지 않는다)."""
    h = head.lstrip()[:256].lower()
    return h.startswith(b"<") or b"<html" in h or b"<svg" in h or b"<!doctype" in h


def url_stem(url: str) -> str:
    """주소 경로의 파일명 → 안전한 stem. 비면 'image'."""
    try:
        name = Path(unquote(urlparse(url).path)).stem
    except Exception:
        name = ""
    cleaned = re.sub(r"[^\w가-힣-]+", "_", name, flags=re.UNICODE).strip("_")
    return (cleaned or "image")[:50]


def download_image(url: str) -> bytes:
    """주소에서 이미지를 받아 bytes 로. 크기 상한 초과·HTTP 오류는 HTTPException(400)."""
    import httpx  # FastAPI 스택에 포함된 의존성.

    buf = bytearray()
    try:
        with httpx.stream(
            "GET", url, timeout=_TIMEOUT, follow_redirects=True,
            headers={"User-Agent": "Mozilla/5.0 (video-agent image-import)", "Accept": "image/*,*/*;q=0.8"},
        ) as resp:
            if resp.status_code >= 400:
                raise HTTPException(400, f"다운로드 실패 (HTTP {resp.status_code})")
            for chunk in resp.iter_bytes(chunk_size=1 << 16):
                buf.extend(chunk)
                if len(buf) > _MAX_BYTES:
                    raise HTTPException(400, f"이미지가 너무 큽니다 (최대 {_MAX_BYTES // (1024 * 1024)}MB)")
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(400, f"다운로드 실패: {e}") from e
    if not buf:
        raise HTTPException(400, "받은 파일이 비어 있습니다")
    return bytes(buf)


def to_storable(data: bytes) -> tuple[bytes, str]:
    """받은 bytes → (저장할 bytes, 확장자). 바로 못 쓰는 형식은 ffmpeg 로 png 변환."""
    head = data[:64]
    ext = sniff_image_ext(head)
    if ext:
        return data, ext
    if looks_like_markup(head):
        raise HTTPException(400, _NOT_IMAGE_HINT)
    # avif / bmp / tiff 등 — ffmpeg 로 png 변환 시도.
    with tempfile.TemporaryDirectory() as td:
        src = Path(td) / "in.bin"
        out = Path(td) / "out.png"
        src.write_bytes(data)
        try:
            r = subprocess.run([ffmpeg_bin(), "-y", "-i", str(src), "-frames:v", "1", str(out)],
                               capture_output=True, timeout=60)
        except Exception as e:
            raise HTTPException(400, f"이미지 변환 실패: {e}") from e
        if r.returncode != 0 or not out.exists() or out.stat().st_size == 0:
            raise HTTPException(400, _NOT_IMAGE_HINT)
        return out.read_bytes(), ".png"


@router.post("/{project_id}/studio/image-url/import")
def import_image_url(project_id: str, req: ImageUrlImportRequest):
    p = store.get_project(project_id)
    if not p:
        raise HTTPException(404, "프로젝트를 찾을 수 없습니다")
    url = (req.url or "").strip()
    if not url:
        raise HTTPException(400, "이미지 주소를 입력해 주세요")
    if urlparse(url).scheme not in ("http", "https"):
        raise HTTPException(400, "http/https 주소만 지원합니다")

    data, ext = to_storable(download_image(url))

    footage_dir = Path(p.footage_dir) if p.footage_dir else store.get_output_dir(project_id).parent / "footage"
    footage_dir.mkdir(parents=True, exist_ok=True)
    dest = resolve_footage_name(footage_dir, f"img_{url_stem(url)}{ext}", SUFFIX_PAREN)
    tmp = dest.with_name(dest.name + ".part")
    tmp.write_bytes(data)
    os.replace(tmp, dest)

    asset = FootageAsset(
        asset_id=str(uuid.uuid4()),
        filename=dest.name,
        label=(req.label or "").strip() or url_stem(url),
        asset_type="image",
        source="imported",
        created_at=datetime.now(timezone.utc).isoformat(),
        source_url=url,
    )
    # 다른 요청이 그 사이 studio_assets 를 바꿨을 수 있으므로 최신본에 append.
    latest = store.get_project(project_id)
    if latest is None:
        dest.unlink(missing_ok=True)
        raise HTTPException(404, "프로젝트를 찾을 수 없습니다")
    updates = {"studio_assets": list(latest.studio_assets) + [asset]}
    if not latest.footage_dir:
        updates["footage_dir"] = str(footage_dir)
    store.update_project(project_id, **updates)
    return {"asset": asset.model_dump()}
