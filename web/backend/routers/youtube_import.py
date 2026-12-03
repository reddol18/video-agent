"""#429 — YouTube 주소로 푸티지 가져오기.

- `POST /api/projects/{id}/studio/youtube/probe`  : 제목·길이·썸네일·영상 ID 조회 (다운로드 없음)
- `POST /api/projects/{id}/studio/youtube/import` : 백그라운드 다운로드 → footage_dir 저장 →
  studio_assets 등록(source="youtube"). 진행률은 기존 `/ws/{task_id}` (progress/complete/error).

yt-dlp 는 선택적 의존성([cliplib] extra)이다. 미설치 시 클립 라이브러리와 같은 안내를 400 으로 돌려준다.
"""
from __future__ import annotations

import asyncio
import shutil
import subprocess
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional
from urllib.parse import urlparse

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from .. import state as store
from ..footage_paths import SUFFIX_PAREN, resolve_footage_name
from ..models import FootageAsset
from ..ws.progress import create_task_id, push_sync, register_bg_task
from .clip_library import _YTDLP_INSTALL_HINT, _safe_stem
from .project import _ensure_proxy

import sys as _sys_ffpath
_ROOT_FFPATH = Path(__file__).parent.parent.parent.parent
if str(_ROOT_FFPATH) not in _sys_ffpath.path:
    _sys_ffpath.path.insert(0, str(_ROOT_FFPATH))
from src.utils.ffmpeg_utils import ffmpeg_bin

router = APIRouter(prefix="/api/projects", tags=["youtube-import"])

# 가져오기 파일 크기 상한 (yt-dlp max_filesize).
_MAX_BYTES = 3 * 1024 * 1024 * 1024
_VIDEO_EXTS = {".mp4", ".mkv", ".webm", ".mov", ".m4v"}
# 구간 끝이 영상 길이를 약간 넘는 입력(반올림 등)은 허용한다.
_DURATION_TOLERANCE_SEC = 1.0


# ── Request bodies ─────────────────────────────────────────────────────────

class YoutubeProbeRequest(BaseModel):
    url: str


class YoutubeImportRequest(BaseModel):
    url: str
    start_sec: Optional[float] = None
    end_sec: Optional[float] = None
    label: str = ""
    include_thumbnail: bool = True


# ── Helpers ────────────────────────────────────────────────────────────────

def _validate_url(raw: str) -> str:
    url = (raw or "").strip()
    if not url:
        raise HTTPException(400, "YouTube 주소를 입력해 주세요")
    if urlparse(url).scheme not in ("http", "https"):
        raise HTTPException(400, "http/https 주소만 지원합니다")
    return url


def _require_ytdlp():
    try:
        import yt_dlp  # noqa: F401  선택적 의존성 — [cliplib] extra.
    except ImportError:
        raise HTTPException(400, _YTDLP_INSTALL_HINT)


def _first_entry(info: Any) -> dict:
    """단일 영상 정보만 허용한다. 플레이리스트·채널 주소는 거부한다.

    `noplaylist` 는 `watch?v=..&list=..` 형태에만 효과가 있어, 순수 플레이리스트 주소는
    여기서 막는다(첫 영상을 조용히 가져오지 않도록 — #429 리뷰).
    """
    if isinstance(info, dict) and (info.get("_type") in ("playlist", "multi_video") or info.get("entries") is not None):
        raise ValueError("플레이리스트·채널 주소는 지원하지 않습니다. 영상 하나의 주소를 넣어 주세요")
    if not isinstance(info, dict):
        raise ValueError("영상 정보를 읽지 못했습니다")
    return info


def _fmt_mmss(sec: float) -> str:
    s = int(round(sec))
    return f"{s // 60}:{s % 60:02d}"


def _footage_dir(project_id: str) -> Path:
    p = store.get_project(project_id)
    d = Path(p.footage_dir) if p and p.footage_dir else store.get_output_dir(project_id).parent / "footage"
    d.mkdir(parents=True, exist_ok=True)
    if p and not p.footage_dir:
        store.update_project(project_id, footage_dir=str(d))
    return d


def _existing_assets(project_id: str, video_id: str) -> list[FootageAsset]:
    p = store.get_project(project_id)
    if not p or not video_id:
        return []
    return [a for a in p.studio_assets if a.youtube_video_id == video_id]


def _save_thumbnail(thumb_url: str, tmp_dir: Path, dest: Path) -> bool:
    """썸네일 URL 을 받아 jpg 로 dest 에 저장. 실패해도 치명적이지 않으므로 bool 반환."""
    import httpx  # FastAPI 스택에 이미 포함된 의존성.

    raw = tmp_dir / "thumb_raw"
    try:
        r = httpx.get(thumb_url, timeout=30, follow_redirects=True,
                      headers={"User-Agent": "Mozilla/5.0 (video-agent youtube-import)"})
        if r.status_code >= 400 or not r.content:
            return False
        raw.write_bytes(r.content)
        if r.content[:3] == b"\xff\xd8\xff":
            # 이미 JPEG.
            shutil.move(str(raw), str(dest))
            return True
        # webp/png 등 → ffmpeg 로 jpg 변환.
        out_tmp = tmp_dir / "thumb_conv.jpg"
        cmd = [ffmpeg_bin(), "-y", "-i", str(raw), "-frames:v", "1", "-q:v", "2", str(out_tmp)]
        res = subprocess.run(cmd, capture_output=True, timeout=60)
        if res.returncode != 0 or not out_tmp.exists() or out_tmp.stat().st_size == 0:
            return False
        shutil.move(str(out_tmp), str(dest))
        return True
    except Exception as e:
        print(f"[youtube-import] 썸네일 저장 실패: {e}")
        return False


# ── API ────────────────────────────────────────────────────────────────────

@router.post("/{project_id}/studio/youtube/probe")
def probe_youtube(project_id: str, req: YoutubeProbeRequest):
    """다운로드 없이 영상 정보만 조회한다. 이미 가져온 자산이 있으면 함께 알려 준다."""
    if not store.get_project(project_id):
        raise HTTPException(404, "프로젝트를 찾을 수 없습니다")
    url = _validate_url(req.url)
    _require_ytdlp()
    from yt_dlp import YoutubeDL

    # extract_flat: 플레이리스트 주소면 항목별 정보를 다 받지 않고 바로 거부할 수 있게 한다.
    opts = {"noplaylist": True, "extract_flat": "in_playlist", "quiet": True,
            "no_warnings": True, "socket_timeout": 30}
    try:
        with YoutubeDL(opts) as ydl:
            info = _first_entry(ydl.sanitize_info(ydl.extract_info(url, download=False)))
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(400, f"영상 정보를 가져오지 못했습니다: {e}") from e

    video_id = str(info.get("id") or "")
    return {
        "video_id": video_id,
        "title": info.get("title") or "",
        "duration_sec": float(info.get("duration") or 0.0),
        "thumbnail_url": info.get("thumbnail") or "",
        "existing_assets": [a.asset_id for a in _existing_assets(project_id, video_id)],
    }


@router.post("/{project_id}/studio/youtube/import")
async def import_youtube(project_id: str, req: YoutubeImportRequest):
    """YouTube 영상을 footage 로 가져온다(백그라운드). `{task_id}` 를 돌려준다."""
    if not store.get_project(project_id):
        raise HTTPException(404, "프로젝트를 찾을 수 없습니다")
    url = _validate_url(req.url)
    _require_ytdlp()

    start, end = req.start_sec, req.end_sec
    if start is not None or end is not None:
        start = float(start or 0.0)
        if start < 0:
            raise HTTPException(400, "시작 시각은 0 이상이어야 합니다")
        if end is not None:
            end = float(end)
            if end <= start:
                raise HTTPException(400, "끝 시각은 시작 시각보다 커야 합니다")

    task_id = create_task_id()

    async def _run():
        loop = asyncio.get_event_loop()
        result = await loop.run_in_executor(
            None, _do_import, project_id, task_id, url, start, end,
            (req.label or "").strip(), req.include_thumbnail,
        )
        # 미리보기 프록시는 완료 신호 뒤에 별도로 만든다(완료 응답을 늦추지 않게).
        if result:
            loop.run_in_executor(None, _ensure_proxy, project_id, result)

    task = asyncio.create_task(_run())
    register_bg_task(task_id, task)
    return {"task_id": task_id}


def _do_import(
    project_id: str,
    task_id: str,
    url: str,
    start: Optional[float],
    end: Optional[float],
    label: str,
    include_thumbnail: bool,
) -> Optional[str]:
    """워커 스레드에서 실행. 성공 시 저장된 영상 파일명을 반환(프록시 생성용)."""
    from yt_dlp import YoutubeDL

    def _progress(pct: float, message: str):
        push_sync(task_id, {"type": "progress", "task_id": task_id, "phase": "youtube",
                            "current": round(pct, 1), "total": 100, "message": message, "item": ""})

    tmp_dir = store.get_cache_dir(project_id) / "yt_tmp" / task_id
    tmp_dir.mkdir(parents=True, exist_ok=True)
    try:
        _progress(0, "영상 정보 확인 중...")

        last_push = [0.0]

        def _hook(d: dict):
            if d.get("status") != "downloading":
                return
            now = time.monotonic()
            if now - last_push[0] < 0.5:
                return
            last_push[0] = now
            total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
            done = d.get("downloaded_bytes") or 0
            if total:
                # 다운로드 구간을 0~90% 로 표시 (나머지는 병합·저장·썸네일).
                _progress(min(90.0, done / total * 90.0), "다운로드 중...")
            else:
                _progress(0, f"다운로드 중... ({done // (1024 * 1024)}MB)")

        ydl_opts: dict[str, Any] = {
            # mp4 컨테이너 우선 — clip_library 와 같은 포맷 선택.
            "format": "bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/b",
            "merge_output_format": "mp4",
            "outtmpl": str(tmp_dir / "%(id)s.%(ext)s"),
            "noplaylist": True,
            "extract_flat": "in_playlist",
            "quiet": True,
            "no_warnings": True,
            "noprogress": True,
            "max_filesize": _MAX_BYTES,
            "socket_timeout": 30,
            "ffmpeg_location": ffmpeg_bin(),
            "progress_hooks": [_hook],
        }
        is_range = start is not None

        with YoutubeDL(ydl_opts) as ydl:
            info = _first_entry(ydl.extract_info(url, download=False))
            duration = float(info.get("duration") or 0.0)
            if is_range:
                if end is None:
                    if duration <= 0:
                        raise ValueError("영상 길이를 알 수 없어 끝 시각을 정해야 합니다")
                    end = duration
                if duration > 0 and end > duration + _DURATION_TOLERANCE_SEC:
                    raise ValueError(
                        f"끝 시각({_fmt_mmss(end)})이 영상 길이({_fmt_mmss(duration)})를 넘습니다")
                if duration > 0 and start >= duration:
                    raise ValueError("시작 시각이 영상 길이를 넘습니다")
                if end <= start:
                    raise ValueError("끝 시각은 시작 시각보다 커야 합니다")
                from yt_dlp.utils import download_range_func
                ydl.params["download_ranges"] = download_range_func(None, [(start, end)])
                ydl.params["force_keyframes_at_cuts"] = True
            _progress(0, "다운로드 시작...")
            info = ydl.process_ie_result(info, download=True)
            info = _first_entry(ydl.sanitize_info(info))

        video_id = _safe_stem(str(info.get("id") or ""), fallback=uuid.uuid4().hex[:8])
        title = (info.get("title") or video_id).strip()

        candidates = [p for p in tmp_dir.iterdir()
                      if p.is_file() and p.suffix.lower() in _VIDEO_EXTS and p.stat().st_size > 0]
        if not candidates:
            raise ValueError("다운로드된 영상 파일을 찾을 수 없습니다")
        downloaded = max(candidates, key=lambda p: p.stat().st_size)

        _progress(92, "footage 폴더에 저장 중...")
        footage_dir = _footage_dir(project_id)
        if is_range:
            desired = f"yt_{video_id}_{int(start)}-{int(end)}{downloaded.suffix.lower()}"
        else:
            desired = f"yt_{video_id}{downloaded.suffix.lower()}"
        dest = resolve_footage_name(footage_dir, desired, SUFFIX_PAREN)
        shutil.move(str(downloaded), str(dest))

        now_iso = datetime.now(timezone.utc).isoformat()
        video_label = label or title
        if is_range and not label:
            video_label = f"{title} ({_fmt_mmss(start)}~{_fmt_mmss(end)})"
        new_assets: list[FootageAsset] = [FootageAsset(
            asset_id=str(uuid.uuid4()),
            filename=dest.name,
            label=video_label,
            asset_type="video",
            source="youtube",
            created_at=now_iso,
            source_url=url,
            youtube_video_id=video_id,
            youtube_role="video",
            clip_start_sec=start if is_range else None,
            clip_end_sec=end if is_range else None,
        )]

        # 썸네일 — 같은 영상 ID 의 썸네일 자산이 이미 있으면 건너뛴다.
        thumb_url = info.get("thumbnail") or ""
        has_thumb = any(a.youtube_role == "thumbnail" for a in _existing_assets(project_id, video_id))
        if include_thumbnail and thumb_url and not has_thumb:
            _progress(95, "썸네일 저장 중...")
            thumb_dest = resolve_footage_name(footage_dir, f"yt_{video_id}_thumb.jpg", SUFFIX_PAREN)
            if _save_thumbnail(thumb_url, tmp_dir, thumb_dest):
                new_assets.append(FootageAsset(
                    asset_id=str(uuid.uuid4()),
                    filename=thumb_dest.name,
                    label=f"[썸네일] {title}",
                    asset_type="image",
                    source="youtube",
                    created_at=now_iso,
                    source_url=url,
                    youtube_video_id=video_id,
                    youtube_role="thumbnail",
                ))

        # 다운로드 중 다른 변경을 덮어쓰지 않도록 최신본을 다시 읽어 append.
        latest = store.get_project(project_id)
        if latest is None:
            raise ValueError("프로젝트를 찾을 수 없습니다")
        store.update_project(project_id, studio_assets=list(latest.studio_assets) + new_assets)

        push_sync(task_id, {"type": "complete", "task_id": task_id,
                            "summary": {"total": len(new_assets), "success": len(new_assets), "failed": 0},
                            "assets": [a.model_dump() for a in new_assets]})
        return dest.name
    except Exception as e:
        msg = e.detail if isinstance(e, HTTPException) else str(e)
        print(f"[youtube-import] 실패 project={project_id}: {msg}")
        push_sync(task_id, {"type": "error", "task_id": task_id,
                            "code": "YOUTUBE_IMPORT_FAILED", "message": f"가져오기 실패: {msg}"})
        return None
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)
