"""#436 — 유튜브 API 비공개 업로드 라우터.

흐름: 업로드 준비 화면 → `유튜브에 올리기` → 백그라운드 작업(resumable upload → 썸네일 → 자막 →
재생목록) → 결과를 Project.publish.youtube_upload 에 기록 → 사용자가 스튜디오에서 최종 화면·카드·
댓글·공개 예약을 마저 한다. API 예약(publishAt)·videos.update 는 하지 않는다(범위 밖).

진행률: 기존 `/ws/{task_id}` 로도 보내고, 화면은 GET .../youtube/job 폴링으로 읽는다
(다른 화면에 갔다 와도 이어 보기).

시리즈 기본값: web/data/_series/youtube_defaults.json  {"defaults": {시리즈명: 옵션}}
  - 시리즈 이름 변경/삭제 시 series.py 가 rename_series_defaults / delete_series_defaults 를 부른다.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Literal, Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from .. import state as store
from .. import youtube_api as yt
from ..models import YoutubeUploadOptions, YoutubeUploadRecord
from ..ws.progress import create_task_id, push_sync, register_bg_task
from .publish import (
    DESCRIPTION_MAX,
    TITLE_MAX,
    _Mutate,
    _project,
    _publish_dir,
    _state,
)

router = APIRouter(prefix="/api/projects", tags=["youtube-upload"])
auth_router = APIRouter(prefix="/api/youtube", tags=["youtube-upload"])

VIDEO_SOURCES = {"final": "final_output.mp4", "final_with_bgm": "final_with_bgm.mp4"}
SBV_NAME = "final_output.sbv"
CHAPTER_MIN_SEC = 10.0
CHAPTER_MIN_COUNT = 3

# 화면 선택지용 기본 카테고리(YouTube 표준 ID). 지역마다 일부가 없을 수 있다.
CATEGORIES = [
    ("1", "영화/애니메이션"), ("2", "자동차/교통"), ("10", "음악"), ("15", "애완동물/동물"),
    ("17", "스포츠"), ("19", "여행/이벤트"), ("20", "게임"), ("22", "인물/블로그"),
    ("23", "코미디"), ("24", "엔터테인먼트"), ("25", "뉴스/정치"), ("26", "노하우/스타일"),
    ("27", "교육"), ("28", "과학기술"), ("29", "비영리/사회운동"),
]

# 업로드 완료 뒤 스튜디오에서 마저 할 일(API 로 못 하거나 일부러 안 하는 것).
STUDIO_TODO = [
    "최종 화면(엔드스크린) 추가",
    "카드 추가",
    "댓글 설정(허용·검토·정렬)",
    "연령 제한 여부 확인",
    "숏츠 리믹스 허용 여부",
    "수익 창출 설정",
    "공개 예약 시각 지정 (공개 범위 → 예약)",
]


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _iso_mtime(p: Path) -> str:
    return datetime.fromtimestamp(p.stat().st_mtime, tz=timezone.utc).isoformat()


def _watch_url(video_id: str) -> str:
    return f"https://youtu.be/{video_id}"


def _studio_url(video_id: str) -> str:
    return f"https://studio.youtube.com/video/{video_id}/edit"


# ── 시리즈 기본값 ───────────────────────────────────────────────────────────

_defaults_lock = threading.Lock()


def _defaults_path() -> Path:
    d = store.DATA_DIR / "_series"
    d.mkdir(parents=True, exist_ok=True)
    return d / "youtube_defaults.json"


def _load_defaults() -> dict[str, dict]:
    path = _defaults_path()
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        d = data.get("defaults", {}) if isinstance(data, dict) else {}
        return d if isinstance(d, dict) else {}
    except Exception as e:
        print(f"[youtube-upload] 손상된 youtube_defaults.json 무시: {e}", flush=True)
        return {}


def _dump_defaults(d: dict[str, dict]) -> None:
    path = _defaults_path()
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps({"defaults": d}, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, path)


def series_defaults(series: str) -> Optional[YoutubeUploadOptions]:
    name = (series or "").strip()
    if not name:
        return None
    raw = _load_defaults().get(name)
    if not raw:
        return None
    try:
        return YoutubeUploadOptions.model_validate(raw)
    except Exception:
        return None


def rename_series_defaults(old: str, new: str) -> None:
    """series.py 이름 변경 훅."""
    with _defaults_lock:
        d = _load_defaults()
        if old in d and old != new:
            d[new] = d.pop(old)
            _dump_defaults(d)


def delete_series_defaults(name: str) -> None:
    """series.py 삭제 훅."""
    with _defaults_lock:
        d = _load_defaults()
        if name in d:
            d.pop(name)
            _dump_defaults(d)


def _resolved_options(project) -> tuple[YoutubeUploadOptions, str]:
    st = project.publish
    if st and st.youtube_options is not None:
        return st.youtube_options.model_copy(deep=True), "project"
    sd = series_defaults(project.series)
    if sd is not None:
        return sd, "series"
    return YoutubeUploadOptions(), "default"


# ── 옵션 검증 ───────────────────────────────────────────────────────────────

def _clean_options(o: YoutubeUploadOptions) -> YoutubeUploadOptions:
    o = o.model_copy(deep=True)
    o.category_id = (o.category_id or "22").strip()
    if not o.category_id.isdigit():
        raise HTTPException(400, "카테고리 ID 는 숫자여야 합니다")
    o.default_language = (o.default_language or "").strip()
    o.default_audio_language = (o.default_audio_language or "").strip()
    o.caption_language = (o.caption_language or "ko").strip() or "ko"
    o.caption_name = (o.caption_name or "").strip()[:150]
    o.playlist_id = (o.playlist_id or "").strip()
    o.playlist_title = (o.playlist_title or "").strip()
    rd = (o.recording_date or "").strip()
    if rd:
        try:
            datetime.strptime(rd, "%Y-%m-%d")
        except ValueError:
            raise HTTPException(400, "촬영 날짜는 YYYY-MM-DD 형식이어야 합니다")
    o.recording_date = rd
    locs = {}
    for lang, loc in (o.localizations or {}).items():
        lang = (lang or "").strip()
        title = (loc.title or "").strip()
        desc = (loc.description or "").strip()
        if not lang or (not title and not desc):
            continue
        if len(title) > TITLE_MAX:
            raise HTTPException(400, f"{lang} 제목이 {TITLE_MAX}자를 넘습니다")
        if len(desc) > DESCRIPTION_MAX:
            raise HTTPException(400, f"{lang} 설명이 {DESCRIPTION_MAX}자를 넘습니다")
        if any(c in title + desc for c in "<>"):
            raise HTTPException(400, f"{lang} 제목·설명에 < > 문자는 쓸 수 없습니다")
        loc.title, loc.description = title, desc
        locs[lang] = loc
    if locs and not o.default_language:
        raise HTTPException(400, "다른 언어 제목·설명을 쓰려면 기본 언어(defaultLanguage)를 정해야 합니다")
    o.localizations = locs
    return o


# ── 챕터 ────────────────────────────────────────────────────────────────────

def _fmt_ts(sec: float, with_hours: bool) -> str:
    s = max(0, int(sec))
    h, m, ss = s // 3600, (s % 3600) // 60, s % 60
    return f"{h}:{m:02d}:{ss:02d}" if with_hours else f"{m:02d}:{ss:02d}"


def build_chapters(project_id: str) -> dict:
    """렌더 타임라인(cache/timeline.json) 씬 시작 시각 + 씬 제목 → 설명란 챕터.

    유튜브 규칙: 첫 챕터 00:00, 3개 이상, 각 10초 이상, 오름차순.
    제목 없는 씬·같은 제목이 이어지는 씬(분할 씬)은 앞 챕터에 합친다.
    """
    p = _project(project_id)
    tl_path = store.get_cache_dir(project_id) / "timeline.json"
    warnings: list[str] = []
    if not tl_path.is_file():
        return {"chapters": [], "text": "", "warnings": ["렌더 타임라인이 없습니다 — 먼저 렌더하세요"]}
    try:
        data = json.loads(tl_path.read_text(encoding="utf-8"))
        stamps = data.get("timestamps", []) if isinstance(data, dict) else []
    except Exception:
        return {"chapters": [], "text": "", "warnings": ["렌더 타임라인을 읽지 못했습니다"]}

    titles = {s.scene_id: (s.title or "").replace("<", "").replace(">", "").strip() for s in p.scenes}
    rows: list[tuple[float, float, str]] = []
    for ts in stamps:
        if not isinstance(ts, dict):
            continue
        try:
            start, end = float(ts.get("start_sec", 0.0)), float(ts.get("end_sec", 0.0))
        except (TypeError, ValueError):
            continue
        rows.append((start, end, titles.get(ts.get("scene_id"), "")))
    rows.sort(key=lambda r: r[0])
    if not rows:
        return {"chapters": [], "text": "", "warnings": ["렌더 타임라인에 씬이 없습니다"]}
    total = max(r[1] for r in rows)

    chapters: list[list] = []   # [start, title]
    for start, _end, title in rows:
        if not title:
            continue
        if chapters and chapters[-1][1] == title:
            continue
        if not chapters:
            chapters.append([0.0, title])          # 첫 챕터는 반드시 00:00
            continue
        if start - chapters[-1][0] < CHAPTER_MIN_SEC:
            continue                               # 10초 미만 챕터는 앞 챕터에 합친다
        chapters.append([start, title])
    # 마지막 챕터도 10초 이상이어야 한다.
    while len(chapters) > 1 and total - chapters[-1][0] < CHAPTER_MIN_SEC:
        chapters.pop()
    if not any(titles.values()):
        warnings.append("씬 제목이 하나도 없어 챕터를 만들 수 없습니다 — 씬 카드에 제목을 넣으세요")
        chapters = []
    elif len(chapters) < CHAPTER_MIN_COUNT:
        warnings.append(f"챕터가 {len(chapters)}개뿐입니다 — 유튜브는 3개 이상(각 10초 이상)일 때만 챕터로 인식해 넣지 않습니다")
        chapters = []
    with_hours = total >= 3600
    text = "\n".join(f"{_fmt_ts(s, with_hours) if i else ('0:00:00' if with_hours else '00:00')} {t}"
                     for i, (s, t) in enumerate(chapters))
    return {"chapters": [{"start_sec": round(s, 3), "title": t} for s, t in chapters],
            "text": text, "warnings": warnings}


def _description_with_chapters(desc: str, chapters_text: str) -> tuple[str, list[str]]:
    if not chapters_text:
        return desc, []
    if any(line.strip().startswith(("00:00", "0:00")) for line in desc.splitlines()):
        return desc, ["설명에 이미 00:00 으로 시작하는 줄이 있어 챕터를 자동으로 붙이지 않았습니다"]
    combined = (desc.rstrip() + "\n\n" + chapters_text) if desc.strip() else chapters_text
    if len(combined) > DESCRIPTION_MAX:
        return desc, [f"챕터를 붙이면 설명이 {DESCRIPTION_MAX}자를 넘어 챕터를 넣지 않았습니다"]
    return combined, []


# ── 사전 점검 ───────────────────────────────────────────────────────────────

def _file_info(p: Path) -> dict:
    ok = p.is_file() and p.stat().st_size > 0
    return {"file": p.name, "exists": ok,
            "size_bytes": p.stat().st_size if ok else 0,
            "modified_at": _iso_mtime(p) if ok else None}


def preflight(project_id: str, video_source: str = "final", thumbnail_id: Optional[str] = None) -> dict:
    p = _project(project_id)
    st = _state(project_id)
    out_dir = store.get_output_dir(project_id)
    final = out_dir / VIDEO_SOURCES["final"]
    bgm = out_dir / VIDEO_SOURCES["final_with_bgm"]
    sbv = out_dir / SBV_NAME
    errors: list[str] = []
    warnings: list[str] = []

    src_name = VIDEO_SOURCES.get(video_source)
    if not src_name:
        errors.append(f"알 수 없는 영상 선택: {video_source}")
        src = final
    else:
        src = out_dir / src_name
    if not (src.is_file() and src.stat().st_size > 0):
        errors.append(f"렌더 결과({src.name})가 없습니다. 편집기에서 먼저 렌더하세요")
    else:
        md_at = st.metadata.updated_at
        if md_at and _iso_mtime(src) < md_at:
            warnings.append(f"렌더 결과({src.name})가 업로드 준비 내용을 마지막으로 저장한 때보다 오래되었습니다. "
                            "그 뒤 영상을 고쳤다면 다시 렌더하세요")
        if video_source == "final" and bgm.is_file() and bgm.stat().st_mtime > src.stat().st_mtime:
            warnings.append("BGM 을 입힌 영상(final_with_bgm.mp4)이 더 최신입니다. BGM 이 들어간 영상을 올리려면 영상 선택을 바꾸세요")
        if video_source == "final_with_bgm" and final.is_file() and final.stat().st_mtime > src.stat().st_mtime:
            warnings.append("본 렌더(final_output.mp4)가 BGM 영상보다 최신입니다. BGM 을 다시 입혀야 할 수 있습니다")

    title = (st.metadata.title or "").strip()
    if not title:
        errors.append("제목이 비어 있습니다")
    if not (sbv.is_file() and sbv.stat().st_size > 0):
        warnings.append("자막 파일(final_output.sbv)이 없어 자막은 올리지 않습니다")

    if thumbnail_id:
        t = next((t for t in st.thumbnails if t.id == thumbnail_id), None)
        if t is None:
            errors.append("고른 썸네일이 없습니다")
        elif not t.image_filename or not (_publish_dir(project_id, "thumbnails") / t.image_filename).is_file():
            errors.append(f"썸네일 '{t.label}'을 아직 렌더하지 않았습니다")
        elif t.rendered_at and t.updated_at > t.rendered_at:
            warnings.append(f"썸네일 '{t.label}'이 바뀐 뒤 다시 렌더하지 않았습니다(이전 그림이 올라갑니다)")
    elif st.thumbnails:
        warnings.append("썸네일을 고르지 않았습니다 — 유튜브 자동 썸네일이 쓰입니다")

    return {
        "errors": errors,
        "warnings": warnings,
        "videos": {k: _file_info(out_dir / v) for k, v in VIDEO_SOURCES.items()},
        "subtitle": _file_info(sbv),
        "series": (p.series or "").strip(),
    }


# ── 작업 상태 (메모리) ──────────────────────────────────────────────────────

_jobs_lock = threading.Lock()
_jobs: dict[str, dict] = {}
# 끊긴 resumable 세션 — 같은 파일·같은 메타데이터로 다시 시도하면 이어 올린다. 메모리에만 둔다(주소는 비밀 취급).
_sessions: dict[str, dict] = {}


def _job_view(project_id: str) -> dict:
    j = _jobs.get(project_id)
    if not j:
        return {"status": "idle"}
    return {k: v for k, v in j.items() if not k.startswith("_")}


def _set_job(project_id: str, **kw) -> None:
    with _jobs_lock:
        j = _jobs.setdefault(project_id, {})
        j.update(kw)


# ── 요청 모델 ───────────────────────────────────────────────────────────────

class SaveOptionsRequest(BaseModel):
    options: YoutubeUploadOptions
    thumbnail_id: Optional[str] = None


class SeriesDefaultsRequest(BaseModel):
    options: YoutubeUploadOptions


class UploadRequest(BaseModel):
    options: YoutubeUploadOptions
    thumbnail_id: Optional[str] = None
    video_source: Literal["final", "final_with_bgm"] = "final"
    confirm_reupload: bool = False


# ── 조회·옵션 ───────────────────────────────────────────────────────────────

@router.get("/{project_id}/publish/youtube")
def get_youtube(project_id: str, video_source: str = "final") -> dict:
    p = _project(project_id)
    st = _state(project_id)
    opts, source = _resolved_options(p)
    sd = series_defaults(p.series)
    thumb = st.youtube_thumbnail_id if any(t.id == st.youtube_thumbnail_id for t in st.thumbnails) else None
    return {
        "options": opts.model_dump(),
        "options_source": source,
        "series": (p.series or "").strip(),
        "series_defaults": sd.model_dump() if sd else None,
        "thumbnail_id": thumb,
        "record": st.youtube_upload.model_dump() if st.youtube_upload else None,
        "history": [r.model_dump() for r in st.youtube_upload_history],
        "preflight": preflight(project_id, video_source, thumb),
        "job": _job_view(project_id),
        "categories": [{"id": i, "label": lab} for i, lab in CATEGORIES],
        "studio_todo": STUDIO_TODO,
    }


@router.put("/{project_id}/publish/youtube/options")
def save_options(project_id: str, req: SaveOptionsRequest) -> dict:
    opts = _clean_options(req.options)
    with _Mutate(project_id) as st:
        if req.thumbnail_id and not any(t.id == req.thumbnail_id for t in st.thumbnails):
            raise HTTPException(404, "썸네일을 찾을 수 없습니다")
        st.youtube_options = opts
        st.youtube_thumbnail_id = req.thumbnail_id or None
    return {"ok": True, "options": opts.model_dump()}


@router.delete("/{project_id}/publish/youtube/options")
def reset_options(project_id: str) -> dict:
    """프로젝트 옵션을 지우고 시리즈 기본값(없으면 전역 기본값)으로 되돌린다."""
    with _Mutate(project_id) as st:
        st.youtube_options = None
    opts, source = _resolved_options(_project(project_id))
    return {"ok": True, "options": opts.model_dump(), "options_source": source}


@router.put("/{project_id}/publish/youtube/series-defaults")
def save_series_defaults(project_id: str, req: SeriesDefaultsRequest) -> dict:
    p = _project(project_id)
    name = (p.series or "").strip()
    if not name:
        raise HTTPException(400, "이 프로젝트는 시리즈가 없습니다. 첫 화면에서 시리즈를 정한 뒤 저장하세요")
    opts = _clean_options(req.options)
    with _defaults_lock:
        d = _load_defaults()
        d[name] = opts.model_dump()
        _dump_defaults(d)
    return {"ok": True, "series": name, "options": opts.model_dump()}


@router.get("/{project_id}/publish/youtube/chapters")
def get_chapters(project_id: str) -> dict:
    return build_chapters(project_id)


@router.get("/{project_id}/publish/youtube/job")
def get_job(project_id: str) -> dict:
    _project(project_id)
    return _job_view(project_id)


# ── 업로드 ──────────────────────────────────────────────────────────────────

@router.post("/{project_id}/publish/youtube/upload")
async def start_upload(project_id: str, req: UploadRequest) -> dict:
    def _is_running() -> bool:
        cur = _jobs.get(project_id)
        return bool(cur and cur.get("status") == "running")

    if _is_running():
        raise HTTPException(409, "이미 업로드 중입니다")
    st = _state(project_id)
    opts = _clean_options(req.options)
    pf = preflight(project_id, req.video_source, req.thumbnail_id)
    if pf["errors"]:
        raise HTTPException(400, " / ".join(pf["errors"]))
    if st.youtube_upload and not req.confirm_reupload:
        rec = st.youtube_upload
        raise HTTPException(409, f"이미 올린 영상이 있습니다({rec.url}, {rec.uploaded_at[:16].replace('T', ' ')} UTC). "
                                 "다시 올리면 유튜브에 영상이 하나 더 생깁니다")
    try:
        yt.load_client()
    except yt.YoutubeAuthError as e:
        raise HTTPException(400, e.message)

    # 사용자가 화면에서 고른 값은 업로드와 함께 프로젝트 옵션으로 저장한다(작업 등록 전 — 실패해도 작업이 걸리지 않게).
    with _Mutate(project_id) as mst:
        mst.youtube_options = opts
        mst.youtube_thumbnail_id = req.thumbnail_id or None

    with _jobs_lock:
        if _is_running():
            raise HTTPException(409, "이미 업로드 중입니다")
        task_id = create_task_id()
        _jobs[project_id] = {"status": "running", "task_id": task_id, "stage": "start", "percent": 0.0,
                             "message": "업로드 준비 중...", "error": None, "error_code": None,
                             "started_at": _now(), "finished_at": None, "warnings": list(pf["warnings"])}

    async def _run():
        loop = asyncio.get_event_loop()
        await loop.run_in_executor(None, _do_upload, project_id, task_id, opts,
                                   req.thumbnail_id, req.video_source)

    register_bg_task(task_id, asyncio.create_task(_run()))
    return {"task_id": task_id, "warnings": pf["warnings"]}


def _video_body(st, opts: YoutubeUploadOptions, description: str) -> tuple[dict, list[str]]:
    snippet: dict = {
        "title": st.metadata.title.strip(),
        "description": description,
        "tags": list(st.metadata.tags),
        "categoryId": opts.category_id,
    }
    if opts.default_language:
        snippet["defaultLanguage"] = opts.default_language
    if opts.default_audio_language:
        snippet["defaultAudioLanguage"] = opts.default_audio_language
    body: dict = {
        "snippet": snippet,
        "status": {
            "privacyStatus": opts.privacy_status,
            "embeddable": opts.embeddable,
            "license": opts.license,
            "publicStatsViewable": opts.public_stats_viewable,
            "selfDeclaredMadeForKids": opts.made_for_kids,
            "containsSyntheticMedia": opts.contains_synthetic_media,
        },
        # 2026-11-16 부터 기본값이 없어 항상 명시한다.
        "paidProductPlacementDetails": {"hasPaidProductPlacement": opts.has_paid_product_placement},
    }
    parts = ["snippet", "status", "paidProductPlacementDetails"]
    if opts.recording_date:
        body["recordingDetails"] = {"recordingDate": f"{opts.recording_date}T00:00:00Z"}
        parts.append("recordingDetails")
    locs = {lang: {"title": loc.title or st.metadata.title.strip(), "description": loc.description}
            for lang, loc in opts.localizations.items() if lang != opts.default_language}
    if locs and opts.default_language:
        body["localizations"] = locs
        parts.append("localizations")
    return body, parts


def _run_extras(project_id: str, rec: YoutubeUploadRecord, opts: YoutubeUploadOptions,
                only_failed: bool = False, progress=None) -> None:
    """썸네일 → 자막 → 재생목록. 각 단계 실패는 기록만 하고 다음 단계로 간다."""
    vid = rec.video_id
    st = _state(project_id)
    if rec.thumbnail_id and (not only_failed or not rec.thumbnail_set):
        if progress:
            progress("thumbnail", 92, "썸네일 올리는 중...")
        t = next((t for t in st.thumbnails if t.id == rec.thumbnail_id), None)
        try:
            if t is None or not t.image_filename:
                raise yt.YoutubeApiError("썸네일 파일이 없습니다")
            yt.set_thumbnail(vid, _publish_dir(project_id, "thumbnails") / Path(t.image_filename).name)
            rec.thumbnail_set, rec.thumbnail_error = True, None
        except (yt.YoutubeApiError, yt.YoutubeAuthError, OSError) as e:
            rec.thumbnail_set, rec.thumbnail_error = False, getattr(e, "message", None) or str(e)
    sbv = store.get_output_dir(project_id) / SBV_NAME
    if opts.upload_captions and (not only_failed or (not rec.captions_set and rec.captions_error)):
        if progress:
            progress("captions", 95, "자막 올리는 중...")
        try:
            if not (sbv.is_file() and sbv.stat().st_size > 0):
                raise yt.YoutubeApiError("자막 파일(final_output.sbv)이 없습니다")
            yt.insert_caption(vid, sbv, opts.caption_language, opts.caption_name)
            rec.captions_set, rec.captions_error = True, None
        except (yt.YoutubeApiError, yt.YoutubeAuthError, OSError) as e:
            rec.captions_set, rec.captions_error = False, getattr(e, "message", None) or str(e)
    if opts.playlist_id and (not only_failed or not rec.playlist_added):
        if progress:
            progress("playlist", 98, "재생목록에 넣는 중...")
        try:
            yt.add_to_playlist(vid, opts.playlist_id)
            rec.playlist_added, rec.playlist_error = True, None
        except (yt.YoutubeApiError, yt.YoutubeAuthError) as e:
            rec.playlist_added, rec.playlist_error = False, e.message


def _save_record(project_id: str, rec: YoutubeUploadRecord, new: bool) -> None:
    with _Mutate(project_id) as st:
        if new and st.youtube_upload and st.youtube_upload.video_id != rec.video_id:
            st.youtube_upload_history.insert(0, st.youtube_upload)
        st.youtube_upload = rec


def _do_upload(project_id: str, task_id: str, opts: YoutubeUploadOptions,
               thumbnail_id: Optional[str], video_source: str) -> None:
    def progress(stage: str, pct: float, message: str) -> None:
        _set_job(project_id, stage=stage, percent=round(pct, 1), message=message)
        push_sync(task_id, {"type": "progress", "task_id": task_id, "phase": "youtube_upload",
                            "current": round(pct, 1), "total": 100, "message": message, "item": stage})

    try:
        progress("auth", 0, "유튜브 로그인 확인 중...")
        yt.get_access_token()

        st = _state(project_id)
        chapters_count = 0
        warnings: list[str] = []
        description = st.metadata.description.strip()
        if opts.auto_chapters:
            ch = build_chapters(project_id)
            warnings += ch["warnings"]
            description, w = _description_with_chapters(description, ch["text"])
            warnings += w
            if not w and ch["text"]:
                chapters_count = len(ch["chapters"])
        body, parts = _video_body(st, opts, description)

        src = store.get_output_dir(project_id) / VIDEO_SOURCES[video_source]
        size = src.stat().st_size
        sig = hashlib.sha256(json.dumps([body, parts, opts.notify_subscribers, str(src), size,
                                         src.stat().st_mtime_ns], sort_keys=True, ensure_ascii=False)
                             .encode("utf-8")).hexdigest()

        def on_bytes(done: int, total: int) -> None:
            mb = 1024 * 1024
            progress("upload", done / max(total, 1) * 90.0, f"영상 올리는 중... {done // mb}/{total // mb}MB")

        video = None
        for attempt in range(2):
            sess = _sessions.get(project_id)
            if not sess or sess.get("sig") != sig:
                progress("upload", 0, "업로드 세션 여는 중...")
                url = yt.start_upload_session(body, parts, opts.notify_subscribers, size)
                sess = {"sig": sig, "url": url}
                _sessions[project_id] = sess
            else:
                progress("upload", 0, "끊긴 업로드를 이어서 올리는 중...")
            try:
                video = yt.upload_file(sess["url"], src, on_bytes)
                break
            except yt.UploadSessionExpired:
                _sessions.pop(project_id, None)
                if attempt:
                    raise yt.YoutubeApiError("업로드 세션이 만료되었습니다. 다시 시도하세요")
        _sessions.pop(project_id, None)

        vid = str((video or {}).get("id") or "")
        if not vid:
            raise yt.YoutubeApiError("업로드 응답에 영상 ID 가 없습니다")
        privacy = ((video or {}).get("status") or {}).get("privacyStatus") or opts.privacy_status
        rec = YoutubeUploadRecord(
            video_id=vid, url=_watch_url(vid), studio_url=_studio_url(vid), privacy_status=privacy,
            uploaded_at=_now(), title=body["snippet"]["title"], video_file=src.name, video_size_bytes=size,
            thumbnail_id=thumbnail_id or None, chapters_count=chapters_count, options=opts, warnings=warnings,
        )
        # 영상이 올라간 즉시 기록(뒤 단계에서 죽어도 중복 업로드 확인이 동작하게).
        _save_record(project_id, rec, new=True)

        _run_extras(project_id, rec, opts, progress=progress)
        _save_record(project_id, rec, new=False)

        failed = [x for x in (rec.thumbnail_error, rec.captions_error, rec.playlist_error) if x]
        msg = "업로드 완료" + (f" (일부 단계 실패 {len(failed)}건 — 다시 시도할 수 있습니다)" if failed else "")
        _set_job(project_id, status="done", stage="done", percent=100.0, message=msg,
                 finished_at=_now(), record=rec.model_dump())
        push_sync(task_id, {"type": "complete", "task_id": task_id,
                            "summary": {"total": 1, "success": 1, "failed": 0}, "record": rec.model_dump()})
    except yt.YoutubeAuthError as e:
        _finish_error(project_id, task_id, "auth_" + e.code, e.message)
    except yt.YoutubeApiError as e:
        resumable = project_id in _sessions
        _finish_error(project_id, task_id, "api",
                      e.message + (" — 다시 시도하면 끊긴 곳부터 이어서 올립니다" if resumable else ""))
    except HTTPException as e:
        _finish_error(project_id, task_id, "invalid", str(e.detail))
    except Exception as e:  # 예상 못 한 오류 — 메시지에 비밀값이 섞이지 않도록 종류만
        print(f"[youtube-upload] 실패 project={project_id}: {type(e).__name__}", flush=True)
        _finish_error(project_id, task_id, "internal", f"업로드 중 오류가 났습니다({type(e).__name__})")


def _finish_error(project_id: str, task_id: str, code: str, message: str) -> None:
    print(f"[youtube-upload] 실패 project={project_id} code={code}: {message}", flush=True)
    _set_job(project_id, status="error", error=message, error_code=code, message=message, finished_at=_now())
    push_sync(task_id, {"type": "error", "task_id": task_id, "code": "YOUTUBE_UPLOAD_FAILED", "message": message})


@router.post("/{project_id}/publish/youtube/retry-extras")
def retry_extras(project_id: str) -> dict:
    """최근 업로드에서 실패한 썸네일·자막·재생목록 단계만 다시 한다(영상은 다시 올리지 않는다)."""
    st = _state(project_id)
    rec = st.youtube_upload
    if not rec:
        raise HTTPException(404, "올린 기록이 없습니다")
    cur = _jobs.get(project_id)
    if cur and cur.get("status") == "running":
        raise HTTPException(409, "업로드 중입니다")
    rec = rec.model_copy(deep=True)
    try:
        yt.get_access_token()
    except yt.YoutubeAuthError as e:
        raise HTTPException(401, e.message)
    except yt.YoutubeApiError as e:
        raise HTTPException(502, e.message)
    _run_extras(project_id, rec, rec.options, only_failed=True)
    _save_record(project_id, rec, new=False)
    return rec.model_dump()


# ── 인증·재생목록 ───────────────────────────────────────────────────────────

@auth_router.get("/auth/status")
def youtube_auth_status(check: bool = False) -> dict:
    st = yt.auth_status(check=check)
    st["login"] = yt.login_result()
    return st


@auth_router.post("/auth/login")
def youtube_login() -> dict:
    """로그인 시작 → 구글 로그인 주소. 같은 PC 브라우저에서 열어야 한다(127.0.0.1 로 돌아옴)."""
    try:
        return {"auth_url": yt.start_login()}
    except yt.YoutubeAuthError as e:
        raise HTTPException(400, e.message)


@auth_router.post("/auth/logout")
def youtube_logout() -> dict:
    yt.logout()
    return {"ok": True}


@auth_router.get("/playlists")
def youtube_playlists() -> dict:
    try:
        return {"playlists": yt.list_playlists()}
    except yt.YoutubeAuthError as e:
        raise HTTPException(401, e.message)
    except yt.YoutubeApiError as e:
        raise HTTPException(502, e.message)
