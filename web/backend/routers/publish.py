"""#431 — 유튜브 업로드 준비 라우터 (제목·설명·태그 + 썸네일 최대 3개).

설계 결정 (프로덕트 오너 확정):
  - 백엔드는 LLM 을 호출하지 않는다. 사용자의 대화형 요청은 PublishRequest 로 큐에 쌓이고,
    Claude Code 에이전트가 GET /publish/agent-queue 로 읽어 결과를 PATCH(메타데이터·레이아웃)
    → render → resolve 한다. (참고 구현: scene_comments.agent_queue)
  - 썸네일 = 레이아웃 JSON + 서버 PIL 렌더(1280x720 PNG, 2MB 이하). src/thumbnail_render.py.

저장:
  - 상태는 Project.publish (state.json) — store.update_project 경로만 쓴다(메모리 캐시 일관).
  - 파일은 web/data/{pid}/publish/{thumbnails,frames}/ — output/ 과 형제라 백업 경로를 함께 탄다.

에이전트 절차는 docs/publish-agent-workflow.md 참조.
"""
from __future__ import annotations

import subprocess
import sys
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Literal, Optional

from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse
from pydantic import BaseModel

_ROOT = Path(__file__).parent.parent.parent.parent
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))

from src.utils.ffmpeg_utils import ffmpeg_bin  # noqa: E402
from src import thumbnail_render as tr  # noqa: E402

from .. import state as store  # noqa: E402
from ..keyed_locks import KeyedLock, LockTimeout  # noqa: E402
from ..models import (  # noqa: E402
    PublishFrame,
    PublishGptPrompt,
    PublishMetadata,
    PublishRequest,
    PublishState,
    PublishThumbnail,
)

router = APIRouter(prefix="/api/projects", tags=["publish"])
pending_router = APIRouter(prefix="/api/publish", tags=["publish"])

MAX_THUMBNAILS = 3
MAX_FRAMES = 40
AUTO_FRAME_COUNT = 8
MAX_MESSAGE_LEN = 2000
MAX_NOTE_LEN = 4000

# YouTube 업로드 제한.
TITLE_MAX = 100
DESCRIPTION_MAX = 5000
TAGS_TOTAL_MAX = 500

_IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif"}

# 같은 프로젝트의 publish 상태 read-modify-write 직렬화 (def 핸들러 = 스레드풀).
_locks = KeyedLock()
_LOCK_TIMEOUT = 60.0


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


# ── 공통 헬퍼 ───────────────────────────────────────────────────────────────

def _project(project_id: str):
    p = store.get_project(project_id)
    if not p:
        raise HTTPException(404, "프로젝트를 찾을 수 없습니다")
    return p


def _state(project_id: str) -> PublishState:
    """현재 publish 상태의 사본. 아직 없으면 빈 상태."""
    p = _project(project_id)
    return p.publish.model_copy(deep=True) if p.publish else PublishState()


def _save(project_id: str, st: PublishState) -> PublishState:
    """기존 프로젝트 저장 경로(store.update_project → _dump)로 반영."""
    store.update_project(project_id, publish=st)
    return st


class _Mutate:
    """`with _Mutate(pid) as st:` — 블록 안에서 st 를 고치면 끝날 때 저장."""

    def __init__(self, project_id: str):
        self.project_id = project_id
        self._cm = _locks.acquire(project_id, timeout=_LOCK_TIMEOUT)
        self.state: PublishState | None = None

    def __enter__(self) -> PublishState:
        try:
            self._cm.__enter__()
        except LockTimeout:
            raise HTTPException(503, "다른 작업이 진행 중입니다. 잠시 후 다시 시도하세요")
        try:
            self.state = _state(self.project_id)
        except BaseException:
            self._cm.__exit__(None, None, None)
            raise
        return self.state

    def __exit__(self, exc_type, exc, tb):
        try:
            if exc_type is None and self.state is not None:
                _save(self.project_id, self.state)
        finally:
            self._cm.__exit__(exc_type, exc, tb)
        return False


def _publish_dir(project_id: str, kind: Literal["thumbnails", "frames"]) -> Path:
    d = store.get_output_dir(project_id).parent / "publish" / kind
    d.mkdir(parents=True, exist_ok=True)
    return d


def _file_url(project_id: str, kind: str, filename: str, version: str | None = None) -> str:
    url = f"/api/projects/{project_id}/publish/files/{kind}/{filename}"
    return f"{url}?v={version}" if version else url


def _find_thumb(st: PublishState, thumbnail_id: str) -> PublishThumbnail:
    t = next((t for t in st.thumbnails if t.id == thumbnail_id), None)
    if not t:
        raise HTTPException(404, "썸네일을 찾을 수 없습니다")
    return t


def _find_request(st: PublishState, request_id: str) -> PublishRequest:
    r = next((r for r in st.requests if r.id == request_id), None)
    if not r:
        raise HTTPException(404, "요청을 찾을 수 없습니다")
    return r


def _footage_path(project, filename: str) -> Path:
    """footage 루트 파일 경로. 하위폴더는 허용하지 않는다(basename 만 사용)."""
    name = Path(str(filename)).name
    if not name:
        raise HTTPException(400, "파일명이 비어 있습니다")
    path = Path(project.footage_dir) / name
    if not path.is_file():
        raise HTTPException(404, f"footage 파일을 찾을 수 없습니다: {name}")
    return path


def _make_resolver(project_id: str):
    """레이아웃 source("frame:<id>" / "footage:<name>") → 이미지 경로."""
    p = _project(project_id)
    st = _state(project_id)

    def resolve(source: str) -> Path:
        kind, _, ref = source.partition(":")
        if kind == "frame":
            f = next((f for f in st.frames if f.id == ref), None)
            if not f:
                raise FileNotFoundError(f"프레임 {ref!r} 이 없습니다")
            path = _publish_dir(project_id, "frames") / Path(f.filename).name
        elif kind == "footage":
            path = Path(p.footage_dir) / Path(ref).name
            if path.suffix.lower() not in _IMAGE_EXTS:
                raise ValueError(f"{path.name} 은 이미지가 아닙니다 — 동영상은 프레임 캡처 후 frame:<id> 로 쓰세요")
        else:
            raise ValueError(f"알 수 없는 source: {source!r}")
        if not path.is_file():
            raise FileNotFoundError(f"파일이 없습니다: {path.name}")
        return path

    return resolve


# ── 조회 ────────────────────────────────────────────────────────────────────

@router.get("/{project_id}/publish")
def get_publish(project_id: str) -> PublishState:
    """유튜브 업로드 준비 상태 전체. 아직 시작 안 했으면 빈 상태."""
    return _state(project_id)


@router.get("/{project_id}/publish/files/{kind}/{filename}")
def get_publish_file(project_id: str, kind: Literal["thumbnails", "frames"], filename: str):
    _project(project_id)
    target = _publish_dir(project_id, kind) / Path(filename).name
    if not target.is_file():
        raise HTTPException(404, "파일을 찾을 수 없습니다")
    return FileResponse(target)


# ── 메타데이터 ──────────────────────────────────────────────────────────────

class UpdateMetadataRequest(BaseModel):
    title: Optional[str] = None
    description: Optional[str] = None
    tags: Optional[list[str]] = None
    updated_by: Literal["user", "agent"] = "user"


def _clean_tags(tags: list[str]) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()
    for t in tags:
        s = str(t).strip().lstrip("#").strip()
        if not s or s.lower() in seen:
            continue
        seen.add(s.lower())
        out.append(s)
    # YouTube 는 태그 합계 500자(쉼표 포함, 공백 있는 태그는 따옴표 2자 추가)로 센다.
    total = sum(len(t) + (2 if " " in t else 0) for t in out) + max(0, len(out) - 1)
    if total > TAGS_TOTAL_MAX:
        raise HTTPException(400, f"태그 합계가 {total}자로 {TAGS_TOTAL_MAX}자를 넘습니다")
    return out


@router.patch("/{project_id}/publish/metadata")
def update_metadata(project_id: str, req: UpdateMetadataRequest) -> PublishMetadata:
    """제목·설명·태그 저장. 생략한 필드는 유지. 사용자 편집과 에이전트 결과가 같은 경로를 쓴다."""
    with _Mutate(project_id) as st:
        md = st.metadata
        if req.title is not None:
            title = req.title.strip()
            if len(title) > TITLE_MAX:
                raise HTTPException(400, f"제목은 {TITLE_MAX}자를 넘을 수 없습니다 (현재 {len(title)}자)")
            if "<" in title or ">" in title:
                raise HTTPException(400, "제목에 < > 문자는 쓸 수 없습니다(YouTube 제한)")
            md.title = title
        if req.description is not None:
            desc = req.description.strip()
            if len(desc) > DESCRIPTION_MAX:
                raise HTTPException(400, f"설명은 {DESCRIPTION_MAX}자를 넘을 수 없습니다 (현재 {len(desc)}자)")
            if "<" in desc or ">" in desc:
                raise HTTPException(400, "설명에 < > 문자는 쓸 수 없습니다(YouTube 제한)")
            md.description = desc
        if req.tags is not None:
            md.tags = _clean_tags(req.tags)
        md.updated_at = _now()
        md.updated_by = req.updated_by
        return md


# ── 썸네일 ──────────────────────────────────────────────────────────────────

class CreateThumbnailRequest(BaseModel):
    label: str = ""
    layout: Optional[dict] = None   # 생략하면 기본 레이아웃


class UpdateThumbnailRequest(BaseModel):
    label: Optional[str] = None
    layout: Optional[dict] = None


def _validated_layout(layout: dict) -> dict:
    try:
        return tr.validate_layout(layout)
    except tr.LayoutError as e:
        raise HTTPException(400, f"레이아웃 오류: {e}")


@router.post("/{project_id}/publish/thumbnails")
def create_thumbnail(project_id: str, req: CreateThumbnailRequest) -> PublishThumbnail:
    """썸네일 슬롯 추가 (최대 3개). 렌더는 별도 호출."""
    with _Mutate(project_id) as st:
        if len(st.thumbnails) >= MAX_THUMBNAILS:
            raise HTTPException(409, f"썸네일은 최대 {MAX_THUMBNAILS}개입니다")
        layout = _validated_layout(req.layout if req.layout is not None else tr.default_layout())
        now = _now()
        used = {t.label for t in st.thumbnails}
        label = req.label.strip() or next(
            (f"{c}안" for c in "ABCDEF" if f"{c}안" not in used), f"{len(st.thumbnails) + 1}안"
        )
        t = PublishThumbnail(id=uuid.uuid4().hex, label=label[:40], layout=layout,
                             created_at=now, updated_at=now)
        st.thumbnails.append(t)
        return t


@router.patch("/{project_id}/publish/thumbnails/{thumbnail_id}")
def update_thumbnail(project_id: str, thumbnail_id: str, req: UpdateThumbnailRequest) -> PublishThumbnail:
    """라벨/레이아웃 교체. 레이아웃이 바뀌면 updated_at > rendered_at 이 되어 '다시 렌더 필요' 로 보인다."""
    with _Mutate(project_id) as st:
        t = _find_thumb(st, thumbnail_id)
        if req.label is not None:
            t.label = req.label.strip()[:40]
        if req.layout is not None:
            t.layout = _validated_layout(req.layout)
            t.render_error = None
            t.updated_at = _now()   # updated_at = 레이아웃 변경 시각 (라벨만 바꾸면 그대로)
        return t


@router.delete("/{project_id}/publish/thumbnails/{thumbnail_id}")
def delete_thumbnail(project_id: str, thumbnail_id: str) -> dict:
    with _Mutate(project_id) as st:
        t = _find_thumb(st, thumbnail_id)
        if t.image_filename:
            try:
                (_publish_dir(project_id, "thumbnails") / Path(t.image_filename).name).unlink(missing_ok=True)
            except Exception:
                pass
        st.thumbnails = [x for x in st.thumbnails if x.id != thumbnail_id]
        return {"ok": True, "deleted_id": thumbnail_id}


@router.post("/{project_id}/publish/thumbnails/{thumbnail_id}/render")
def render_thumbnail(project_id: str, thumbnail_id: str) -> PublishThumbnail:
    """저장된 레이아웃을 1280x720 PNG(2MB 이하)로 렌더한다.

    실패해도 400/500 대신 render_error 를 기록해 돌려준다 — 화면·에이전트 모두
    같은 필드로 실패 사유를 본다. 레이아웃 스키마 위반만 400.
    """
    resolve = _make_resolver(project_id)
    with _Mutate(project_id) as st:
        t = _find_thumb(st, thumbnail_id)
        filename = f"{t.id}.png"
        out = _publish_dir(project_id, "thumbnails") / filename
        now = _now()
        try:
            info = tr.render_thumbnail(t.layout, out, resolve)
        except tr.LayoutError as e:
            raise HTTPException(400, f"레이아웃 오류: {e}")
        except Exception as e:  # 이미지 누락 등 — 기록만 하고 상태는 저장
            t.render_error = str(e)
            t.updated_at = now
            return t
        t.image_filename = filename
        t.image_url = _file_url(project_id, "thumbnails", filename,
                                version=str(int(datetime.now(timezone.utc).timestamp() * 1000)))
        t.size_bytes = int(info["size_bytes"])
        t.rendered_at = now
        t.render_error = None
        t.render_warnings = list(info["warnings"])
        t.updated_at = now
        return t


# ── #441 GPT 썸네일 프롬프트 (서버 템플릿, 외부 LLM 호출 없음) ───────────────

GPT_PROMPT_MAX = 8000
STYLE_NOTE_MAX = 1000
_HEADLINE_MAX = 14            # 썸네일에 넣을 한글 문구 최대 글자 수(공백 포함)
_DESC_GIST_MAX = 200


def _thumb_size(project) -> tuple[int, int, str]:
    """영상 비율에 맞춘 썸네일 크기 → (가로, 세로, 비율 설명)."""
    w, h = int(project.output_width or 1920), int(project.output_height or 1080)
    if h > w:
        return 1080, 1920, "9:16 세로(쇼츠)"
    if h == w:
        return 1080, 1080, "1:1 정사각형"
    return 1280, 720, "16:9 가로(롱폼)"


def _headline(title: str) -> str:
    """제목에서 썸네일용 짧은 문구를 뽑는다. 구분자 앞부분 → 길면 어절 단위로 자른다."""
    s = " ".join(title.split())
    for sep in (" | ", "|", " - ", " — ", ":", "(", "[", "#"):
        head = s.split(sep, 1)[0].strip()
        if head:
            s = head
    if len(s) <= _HEADLINE_MAX:
        return s
    out = ""
    for word in s.split(" "):
        cand = f"{out} {word}".strip()
        if len(cand) > _HEADLINE_MAX:
            break
        out = cand
    return out or s[:_HEADLINE_MAX]


def _description_gist(desc: str) -> str:
    """설명의 첫 문단 요지(해시태그·링크·타임스탬프 줄 제외)."""
    lines: list[str] = []
    for raw in desc.splitlines():
        line = raw.strip()
        if not line:
            if lines:
                break
            continue
        if line.startswith("#") or "http://" in line or "https://" in line or (line[:1].isdigit() and ":" in line[:6]):
            continue
        lines.append(line)
    gist = " ".join(lines)
    return gist if len(gist) <= _DESC_GIST_MAX else gist[:_DESC_GIST_MAX].rstrip() + "…"


def _build_gpt_prompt(project, md: PublishMetadata, style_note: str) -> tuple[str, int, int]:
    w, h, ratio = _thumb_size(project)
    title = md.title.strip() or project.name.strip()
    series = (project.series or "").strip()
    gist = _description_gist(md.description or "")
    headline = _headline(title) or project.name.strip()

    topic = [f"- 영상 제목: {title}"]
    if series:
        topic.append(f"- 시리즈: {series}")
    if gist:
        topic.append(f"- 내용 요지: {gist}")
    elif not md.title.strip():
        topic.append(f"- 내용 요지: '{project.name}'" + (f" ({series} 시리즈)" if series else "") + " 영상")

    parts = [
        "유튜브 썸네일 이미지를 한 장 만들어 주세요.",
        "",
        "[영상 정보]",
        *topic,
        "",
        "[크기]",
        f"- {w}x{h} 픽셀, {ratio} 비율. 화면을 꽉 채우고 여백 테두리를 두지 마세요.",
        "",
        "[넣을 문구]",
        f"- 한글 문구 \"{headline}\" 한 줄만 크게 넣어 주세요.",
        "- 굵은 고딕 계열, 두꺼운 외곽선이나 그림자로 작은 화면에서도 읽히게 해 주세요. 맞춤법을 정확히 지켜 주세요.",
        "",
        "[분위기·스타일]",
        "- 영상 내용을 한눈에 보여 주는 장면 하나를 중심 피사체로 크게 배치하세요.",
        "- 밝고 선명한 색감, 높은 대비, 사진처럼 사실적인 질감.",
        "- 문구와 피사체가 겹치지 않게 구도를 잡고, 오른쪽 아래 구석은 영상 길이 표시에 가려지므로 비워 두세요.",
    ]
    note = style_note.strip()
    if note:
        parts += ["", "[스타일 메모 — 우선 반영]", *[f"- {ln.strip()}" for ln in note.splitlines() if ln.strip()]]
    parts += [
        "",
        "[넣지 말 것]",
        "- 로고, 워터마크, 서명, 채널 이름",
        "- 위 문구 외의 글자, 특히 작은 글자를 여러 개 넣는 것",
        "- 영어 문구, 깨진 한글, 의미 없는 기호",
        "- 실존 인물의 얼굴이나 상표",
    ]
    return "\n".join(parts), w, h


class GenerateGptPromptRequest(BaseModel):
    style_note: Optional[str] = None   # 생략하면 저장된 메모를 그대로 쓴다


class UpdateGptPromptRequest(BaseModel):
    prompt: Optional[str] = None
    style_note: Optional[str] = None


def _check_lengths(prompt: Optional[str], note: Optional[str]) -> None:
    if prompt is not None and len(prompt) > GPT_PROMPT_MAX:
        raise HTTPException(400, f"프롬프트는 {GPT_PROMPT_MAX}자를 넘을 수 없습니다")
    if note is not None and len(note) > STYLE_NOTE_MAX:
        raise HTTPException(400, f"스타일 메모는 {STYLE_NOTE_MAX}자를 넘을 수 없습니다")


@router.post("/{project_id}/publish/gpt-prompt")
def generate_gpt_prompt(project_id: str, req: GenerateGptPromptRequest) -> PublishGptPrompt:
    """메타데이터·시리즈·영상 비율로 GPT 썸네일 프롬프트를 만들어 저장한다(기존 프롬프트는 덮어씀)."""
    _check_lengths(None, req.style_note)
    p = _project(project_id)
    with _Mutate(project_id) as st:
        gp = st.gpt_prompt or PublishGptPrompt()
        if req.style_note is not None:
            gp.style_note = req.style_note
        gp.prompt, gp.width, gp.height = _build_gpt_prompt(p, st.metadata, gp.style_note)
        gp.generated_at = gp.updated_at = _now()
        st.gpt_prompt = gp
        return gp


@router.patch("/{project_id}/publish/gpt-prompt")
def update_gpt_prompt(project_id: str, req: UpdateGptPromptRequest) -> PublishGptPrompt:
    """사용자가 고친 프롬프트·메모 저장. 생략한 필드는 유지."""
    _check_lengths(req.prompt, req.style_note)
    with _Mutate(project_id) as st:
        gp = st.gpt_prompt or PublishGptPrompt()
        if req.prompt is not None:
            gp.prompt = req.prompt
        if req.style_note is not None:
            gp.style_note = req.style_note   # 입력 중 끝 공백 유지(프롬프트 생성 시에만 strip)
        gp.updated_at = _now()
        st.gpt_prompt = gp
        return gp


# ── 프레임 후보 캡처 ────────────────────────────────────────────────────────

class FrameItem(BaseModel):
    """셋 중 하나:
      - scene_id (+ offset_sec: 씬 클립 시작 기준 초. 생략 시 클립 가운데)
      - file + time_sec : footage 루트 파일의 원본 시각
      - final_time_sec  : 완성본 final_output.mp4 의 시각
    """
    scene_id: Optional[int] = None
    offset_sec: Optional[float] = None
    file: Optional[str] = None
    time_sec: Optional[float] = None
    final_time_sec: Optional[float] = None


class CaptureFramesRequest(BaseModel):
    # 비우면 씬 전체에서 고르게 최대 AUTO_FRAME_COUNT 장 자동 캡처.
    items: list[FrameItem] = []


def _scene_media(scene) -> tuple[str, float, Optional[float], bool] | None:
    """씬의 대표 미디어 → (파일명, 클립 시작, 클립 끝, 이미지 여부). 없으면 None."""
    fx = scene.footage
    if fx is None:
        return None
    ftype = getattr(fx, "type", None)
    if ftype == "sync":
        fx = getattr(fx, "inner", None)
        if fx is None:
            return None
        ftype = getattr(fx, "type", None)
    if ftype in ("kenburns", "kenburns_copy_img"):
        return (fx.image, 0.0, None, True)
    if ftype == "multiscreen":
        files = list(getattr(fx, "files", None) or [])
        if not files and getattr(fx, "cells", None):
            files = [c.file for c in fx.cells if c.file]
        if not files:
            return None
        name = files[0]
        return (name, 0.0, None, Path(name).suffix.lower() in _IMAGE_EXTS)
    name = getattr(fx, "file", None)
    if not name:
        return None
    if Path(name).suffix.lower() in _IMAGE_EXTS:
        return (name, 0.0, None, True)
    start = getattr(fx, "clip_start_sec", None)
    end = getattr(fx, "clip_end_sec", None)
    if start is None and scene.match is not None:
        start, end = scene.match.trim_start, scene.match.trim_end
    return (name, float(start or 0.0), (float(end) if end is not None else None), False)


def _capture(src: Path, time_sec: float, out: Path) -> None:
    cmd = [ffmpeg_bin(), "-y", "-v", "error", "-ss", f"{max(0.0, time_sec):.3f}", "-i", str(src),
           "-frames:v", "1", "-q:v", "2", str(out)]
    r = subprocess.run(cmd, capture_output=True, timeout=60)
    if r.returncode != 0 or not out.exists() or out.stat().st_size == 0:
        out.unlink(missing_ok=True)
        err = (r.stderr or b"").decode("utf-8", "replace").strip()[-300:]
        raise RuntimeError(f"프레임 캡처 실패 ({src.name} @ {time_sec:.2f}s): {err or '출력 없음'}")


def _image_to_jpg(src: Path, out: Path) -> None:
    from PIL import Image
    with Image.open(src) as im:
        im.convert("RGB").save(out, format="JPEG", quality=92)


@router.post("/{project_id}/publish/frames")
def capture_frames(project_id: str, req: CaptureFramesRequest) -> dict:
    """썸네일 재료용 프레임을 캡처해 frames 에 추가한다. 개별 실패는 errors 로 모아 반환."""
    p = _project(project_id)
    items = list(req.items)
    if not items:
        candidates = [s for s in p.scenes if _scene_media(s) is not None]
        if not candidates:
            raise HTTPException(400, "footage 가 지정된 씬이 없습니다")
        n = min(AUTO_FRAME_COUNT, len(candidates))
        step = len(candidates) / n
        items = [FrameItem(scene_id=candidates[int(i * step)].scene_id) for i in range(n)]

    frames_dir = _publish_dir(project_id, "frames")
    created: list[PublishFrame] = []
    errors: list[str] = []
    existing = len(_state(project_id).frames)

    for it in items:
        if existing + len(created) >= MAX_FRAMES:
            errors.append(f"프레임은 최대 {MAX_FRAMES}장입니다 — 안 쓰는 프레임을 지우세요")
            break
        fid = uuid.uuid4().hex
        filename = f"{fid[:12]}.jpg"
        out = frames_dir / filename
        try:
            scene_id: Optional[int] = None
            if it.final_time_sec is not None:
                src = store.get_output_dir(project_id) / "final_output.mp4"
                if not src.is_file():
                    raise RuntimeError("완성본(final_output.mp4)이 아직 없습니다")
                source_file, t = "final_output.mp4", float(it.final_time_sec)
                _capture(src, t, out)
            elif it.file:
                src = _footage_path(p, it.file)
                source_file, t = src.name, float(it.time_sec or 0.0)
                if src.suffix.lower() in _IMAGE_EXTS:
                    _image_to_jpg(src, out)
                    t = 0.0
                else:
                    _capture(src, t, out)
            elif it.scene_id is not None:
                scene = next((s for s in p.scenes if s.scene_id == it.scene_id), None)
                if scene is None:
                    raise RuntimeError(f"씬 {it.scene_id} 이 없습니다")
                media = _scene_media(scene)
                if media is None:
                    raise RuntimeError(f"씬 {it.scene_id} 에 footage 가 없습니다")
                name, start, end, is_image = media
                src = _footage_path(p, name)
                scene_id, source_file = scene.scene_id, src.name
                if is_image:
                    _image_to_jpg(src, out)
                    t = 0.0
                else:
                    if it.offset_sec is not None:
                        t = start + max(0.0, float(it.offset_sec))
                    elif end is not None and end > start:
                        t = (start + end) / 2
                    else:
                        t = start + 1.0
                    if end is not None and end > start:
                        t = min(t, max(start, end - 0.05))
                    _capture(src, t, out)
            else:
                raise RuntimeError("scene_id / file / final_time_sec 중 하나가 필요합니다")
        except HTTPException as e:
            errors.append(str(e.detail))
            continue
        except Exception as e:
            errors.append(str(e))
            continue
        created.append(PublishFrame(
            id=fid, filename=filename, url=_file_url(project_id, "frames", filename),
            path=str(out.resolve()), scene_id=scene_id, source_file=source_file,
            time_sec=round(t, 3), created_at=_now(),
        ))

    if created:
        with _Mutate(project_id) as st:
            st.frames.extend(created)
    return {"frames": created, "errors": errors}


@router.delete("/{project_id}/publish/frames/{frame_id}")
def delete_frame(project_id: str, frame_id: str) -> dict:
    with _Mutate(project_id) as st:
        f = next((f for f in st.frames if f.id == frame_id), None)
        if not f:
            raise HTTPException(404, "프레임을 찾을 수 없습니다")
        try:
            (_publish_dir(project_id, "frames") / Path(f.filename).name).unlink(missing_ok=True)
        except Exception:
            pass
        st.frames = [x for x in st.frames if x.id != frame_id]
        return {"ok": True, "deleted_id": frame_id}


# ── 대화형 요청 (사용자 → 에이전트) ────────────────────────────────────────

class CreatePublishRequest(BaseModel):
    target: Literal["metadata", "thumbnail"]
    thumbnail_id: Optional[str] = None
    message: str


class ResolvePublishRequest(BaseModel):
    resolution_note: Optional[str] = None
    resolved_by: Literal["agent", "user"] = "agent"


@router.post("/{project_id}/publish/requests")
def create_request(project_id: str, req: CreatePublishRequest) -> PublishRequest:
    """에이전트에게 맡길 요청을 큐에 쌓는다. 백엔드는 LLM 을 부르지 않는다."""
    msg = (req.message or "").strip()
    if not msg:
        raise HTTPException(400, "요청 내용이 비어 있습니다")
    if len(msg) > MAX_MESSAGE_LEN:
        raise HTTPException(400, f"요청은 {MAX_MESSAGE_LEN}자를 넘을 수 없습니다")
    with _Mutate(project_id) as st:
        if req.target == "thumbnail" and req.thumbnail_id:
            _find_thumb(st, req.thumbnail_id)
        r = PublishRequest(
            id=uuid.uuid4().hex, target=req.target,
            thumbnail_id=req.thumbnail_id if req.target == "thumbnail" else None,
            message=msg, status="open", created_at=_now(), author="user",
        )
        st.requests.append(r)
        return r


@router.post("/{project_id}/publish/requests/{request_id}/resolve")
def resolve_request(project_id: str, request_id: str, req: ResolvePublishRequest) -> PublishRequest:
    """요청 완료 처리. resolution_note 는 화면에 에이전트 답변으로 표시된다."""
    note = (req.resolution_note or "").strip() or None
    if note and len(note) > MAX_NOTE_LEN:
        raise HTTPException(400, f"처리 메모는 {MAX_NOTE_LEN}자를 넘을 수 없습니다")
    with _Mutate(project_id) as st:
        r = _find_request(st, request_id)
        if r.status == "done":
            raise HTTPException(409, "이미 완료된 요청입니다")
        r.status = "done"
        r.resolved_at = _now()
        r.resolved_by = req.resolved_by
        r.resolution_note = note
        return r


@router.delete("/{project_id}/publish/requests/{request_id}")
def delete_request(project_id: str, request_id: str) -> dict:
    """대기 중 요청 취소(사용자). 완료된 요청은 대화 이력이라 지우지 않는다."""
    with _Mutate(project_id) as st:
        r = _find_request(st, request_id)
        if r.status == "done":
            raise HTTPException(409, "완료된 요청은 삭제할 수 없습니다")
        st.requests = [x for x in st.requests if x.id != request_id]
        return {"ok": True, "deleted_id": request_id}


# ── 에이전트 소비용 조회 ────────────────────────────────────────────────────

_NARRATION_SNIPPET = 300


def _api_paths(project_id: str) -> dict:
    base = f"/api/projects/{project_id}/publish"
    return {
        "state": f"GET {base}",
        "patch_metadata": f"PATCH {base}/metadata  body: {{title?, description?, tags?, updated_by:'agent'}}",
        "create_thumbnail": f"POST {base}/thumbnails  body: {{label?, layout?}}  (최대 {MAX_THUMBNAILS}개)",
        "patch_thumbnail": f"PATCH {base}/thumbnails/{{thumbnail_id}}  body: {{label?, layout?}}",
        "render_thumbnail": f"POST {base}/thumbnails/{{thumbnail_id}}/render  → image_url / render_error",
        "capture_frames": f"POST {base}/frames  body: {{items:[{{scene_id, offset_sec?}} | {{file, time_sec}} | {{final_time_sec}}]}}",
        "resolve": f"POST {base}/requests/{{request_id}}/resolve  body: {{resolution_note, resolved_by:'agent'}}",
    }


@router.get("/{project_id}/publish/agent-queue")
def agent_queue(project_id: str) -> dict:
    """에이전트가 처리할 open 요청 + 처리에 필요한 문맥 전체 (한 번 조회로 끝나게).

    tasks[]: open 요청. 같은 대상(메타데이터 / 같은 썸네일)의 이전 대화를 history 로 동봉.
    context: 씬 요약, 장면 설명 데이터 경로, 현재 메타데이터, 썸네일 레이아웃·렌더 URL,
             프레임 후보, 레이아웃 스키마, API 경로.
    """
    p = _project(project_id)
    st = _state(project_id)
    base = f"/api/projects/{project_id}/publish"

    def _same_target(a: PublishRequest, b: PublishRequest) -> bool:
        return a.target == b.target and (a.target == "metadata" or a.thumbnail_id == b.thumbnail_id)

    tasks = []
    for r in st.requests:
        if r.status != "open":
            continue
        history = [
            {"message": h.message, "status": h.status, "created_at": h.created_at,
             "resolution_note": h.resolution_note}
            for h in st.requests
            if h.id != r.id and _same_target(h, r) and h.created_at <= r.created_at
        ]
        task = {
            "request_id": r.id,
            "target": r.target,
            "thumbnail_id": r.thumbnail_id,
            "message": r.message,
            "created_at": r.created_at,
            "history": history,
            "resolve_url": f"{base}/requests/{r.id}/resolve",
        }
        if r.target == "thumbnail":
            if r.thumbnail_id:
                task["patch_url"] = f"{base}/thumbnails/{r.thumbnail_id}"
                task["render_url"] = f"{base}/thumbnails/{r.thumbnail_id}/render"
            else:
                task["note"] = (f"thumbnail_id 가 없다 = 새 썸네일 요청. POST {base}/thumbnails 로 만든 뒤 "
                                f"render 하라 (현재 {len(st.thumbnails)}/{MAX_THUMBNAILS}개).")
        else:
            task["patch_url"] = f"{base}/metadata"
        tasks.append(task)

    scene_index = store.DATA_DIR / project_id / "scene_index.json"
    final_mp4 = store.get_output_dir(project_id) / "final_output.mp4"
    thumbs_dir = _publish_dir(project_id, "thumbnails")
    scenes = []
    for s in p.scenes:
        media = _scene_media(s)
        narr = (s.narration_text or "").strip()
        scenes.append({
            "scene_id": s.scene_id,
            "title": s.title,
            "narration": narr if len(narr) <= _NARRATION_SNIPPET else narr[:_NARRATION_SNIPPET] + "…",
            "duration_hint_sec": s.duration_hint_sec,
            "footage_file": Path(media[0]).name if media else None,
        })

    return {
        "project_id": project_id,
        "project_name": p.name,
        "pending": len(tasks),
        "tasks": tasks,
        "context": {
            "scenes": scenes,
            "scene_index_path": str(scene_index.resolve()) if scene_index.is_file() else None,
            "final_video": {
                "exists": final_mp4.is_file(),
                "path": str(final_mp4.resolve()) if final_mp4.is_file() else None,
                "url": f"/api/projects/{project_id}/render/output" if final_mp4.is_file() else None,
            },
            "footage_dir": p.footage_dir,
            "metadata": st.metadata.model_dump(),
            "metadata_limits": {"title_max": TITLE_MAX, "description_max": DESCRIPTION_MAX,
                                "tags_total_max": TAGS_TOTAL_MAX, "forbidden_chars": "< >"},
            "thumbnails": [
                {
                    "thumbnail_id": t.id,
                    "label": t.label,
                    "layout": t.layout,
                    "image_url": t.image_url,
                    "image_path": (str((thumbs_dir / t.image_filename).resolve())
                                   if t.image_filename else None),
                    "rendered_at": t.rendered_at,
                    "render_error": t.render_error,
                    "render_warnings": t.render_warnings,
                    "stale": bool(t.rendered_at and t.updated_at > t.rendered_at),
                }
                for t in st.thumbnails
            ],
            "max_thumbnails": MAX_THUMBNAILS,
            "frames": [
                {"frame_id": f.id, "source": f"frame:{f.id}", "path": f.path, "url": f.url,
                 "scene_id": f.scene_id, "source_file": f.source_file, "time_sec": f.time_sec}
                for f in st.frames
            ],
            "layout_schema": tr.layout_schema_doc(),
            "api": _api_paths(project_id),
            "workflow_doc": "docs/publish-agent-workflow.md",
        },
    }


@pending_router.get("/pending")
def pending_projects() -> dict:
    """open 요청이 있는 프로젝트 목록 — 에이전트가 어느 프로젝트부터 볼지 찾는 용도."""
    items = []
    for p in store.list_projects():
        if not p.publish:
            continue
        n = sum(1 for r in p.publish.requests if r.status == "open")
        if n:
            items.append({"project_id": p.project_id, "project_name": p.name, "open_requests": n,
                          "agent_queue_url": f"/api/projects/{p.project_id}/publish/agent-queue"})
    return {"total": len(items), "projects": items}
