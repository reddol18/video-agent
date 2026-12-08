"""#412 — 프로젝트별 활성 렌더 상태 + 협조적 중단/일시정지 + 자식 프로세스 추적.

설계:
  - RenderJob 은 프로젝트당 1개(활성). 렌더 워커 스레드는 contextvars 로 자기 job 을 들고 다닌다.
  - subprocess.Popen 생성 훅: 현재 컨텍스트에 job 이 있으면 그 job 에 프로세스를 등록한다.
    → 이 렌더가 띄운 프로세스만 정확히 추적해 중단 시 그 PID(트리)만 종료한다.
    (이름으로 ffmpeg 를 일괄 종료하지 않는다.) ThreadPoolExecutor 워커로는 contextvars 가
    자동 전파되지 않으므로 clip_editor 의 병렬 구간은 컨텍스트를 복사해 넘긴다.
  - 중단: cancel 플래그 + 등록된 프로세스 트리 종료. 이후 새 프로세스 생성·체크포인트는
    RenderCancelled(BaseException) 를 던진다 — 파이프라인 곳곳의 ``except Exception`` 에
    삼켜지지 않고 _do_render 까지 올라온다.
  - 일시정지: 체크포인트(단계·씬 경계, 진행 콜백 호출 지점)에서 재개/중단까지 대기하는 협조적 방식.
    프로세스 suspend 는 쓰지 않는다.
"""
from __future__ import annotations

import contextvars
import subprocess
import sys
import threading
import time
from typing import Any


class RenderCancelled(BaseException):
    """사용자 중단 요청. ``except Exception`` 에 잡히지 않도록 BaseException 을 상속한다."""


# ── Popen 추적 훅 (프로세스당 1회 설치) ──────────────────────────────────────
_SHARED_KEY = "_vag_render_jobs_shared"
_shared: dict | None = getattr(subprocess, _SHARED_KEY, None)
if _shared is None:
    _shared = {
        "var": contextvars.ContextVar("vag_render_job", default=None),
        "orig_init": subprocess.Popen.__init__,
    }
    setattr(subprocess, _SHARED_KEY, _shared)

    def _tracked_popen_init(self, *args, **kwargs):  # type: ignore[no-untyped-def]
        job = _shared["var"].get()  # type: ignore[index]
        if job is not None and job.cancel_requested:
            # 중단 뒤에는 이 렌더에서 새 프로세스를 띄우지 않는다.
            raise RenderCancelled()
        _shared["orig_init"](self, *args, **kwargs)  # type: ignore[index]
        if job is not None:
            try:
                job.register_proc(self)
            except Exception:
                pass

    subprocess.Popen.__init__ = _tracked_popen_init  # type: ignore[method-assign]

_current_job: contextvars.ContextVar = _shared["var"]


def current_job() -> "RenderJob | None":
    return _current_job.get()


def _kill_tree(proc: subprocess.Popen) -> None:
    """이 프로세스(와 그 자식들)만 종료한다."""
    try:
        if proc.poll() is not None:
            return
    except Exception:
        pass
    if sys.platform == "win32":
        try:
            # 빈 컨텍스트에서 실행 — 중단된 job 컨텍스트에서 부르면 Popen 훅이 RenderCancelled 를 던진다.
            contextvars.Context().run(
                subprocess.run,
                ["taskkill", "/T", "/F", "/PID", str(proc.pid)],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                timeout=15,
            )
        except BaseException:
            pass
    try:
        if proc.poll() is None:
            proc.kill()
    except Exception:
        pass


class RenderJob:
    def __init__(self, project_id: str, task_id: str, *, watermark: bool = False) -> None:
        self.project_id = project_id
        self.task_id = task_id
        self.watermark = watermark
        self.started_at = time.time()
        # running | paused | cancelling | cancelled | done | error
        self.status = "running"
        self.stage = ""
        self.cancel_requested = False
        self.pause_requested = False
        self._lock = threading.Lock()
        self._wake = threading.Event()
        self._procs: list[subprocess.Popen] = []

    # ── 프로세스 추적 ──
    def register_proc(self, proc: subprocess.Popen) -> None:
        with self._lock:
            self._procs = [p for p in self._procs if p.poll() is None]
            self._procs.append(proc)
            cancelled = self.cancel_requested
        if cancelled:
            _kill_tree(proc)

    def kill_procs(self) -> int:
        with self._lock:
            procs = list(self._procs)
        n = 0
        for p in procs:
            try:
                if p.poll() is None:
                    _kill_tree(p)
                    n += 1
            except Exception:
                pass
        return n

    # ── 상태 ──
    @property
    def active(self) -> bool:
        return self.status in ("running", "paused", "cancelling")

    def to_dict(self) -> dict[str, Any]:
        from .ws.progress import last_message
        return {
            "active": self.active,
            "task_id": self.task_id,
            "project_id": self.project_id,
            "status": self.status,
            "paused": self.status == "paused",
            "pause_requested": self.pause_requested,
            "stage": self.stage,
            "started_at": self.started_at,
            "watermark": self.watermark,
            "last_message": last_message(self.task_id),
        }

    # ── 제어 ──
    def request_cancel(self) -> None:
        self.cancel_requested = True
        self.status = "cancelling"
        self._wake.set()
        self.kill_procs()

    def request_pause(self) -> None:
        self.pause_requested = True
        self._wake.clear()

    def request_resume(self) -> None:
        self.pause_requested = False
        if self.status == "paused":
            self.status = "running"
        self._wake.set()

    def checkpoint(self, pausable: bool = True, on_pause=None, on_resume=None) -> None:
        """단계·씬 경계에서 호출. 중단이면 RenderCancelled, 일시정지면 재개까지 대기."""
        if self.cancel_requested:
            raise RenderCancelled()
        if not pausable or not self.pause_requested:
            return
        self.status = "paused"
        if on_pause is not None:
            try:
                on_pause()
            except Exception:
                pass
        while self.pause_requested and not self.cancel_requested:
            self._wake.wait(1.0)
        if self.cancel_requested:
            raise RenderCancelled()
        self.status = "running"
        if on_resume is not None:
            try:
                on_resume()
            except Exception:
                pass


# project_id → 마지막 RenderJob (활성 여부는 job.active)
_jobs: dict[str, RenderJob] = {}
_jobs_lock = threading.Lock()


def get_job(project_id: str) -> RenderJob | None:
    return _jobs.get(project_id)


def get_active(project_id: str) -> RenderJob | None:
    j = _jobs.get(project_id)
    return j if (j is not None and j.active) else None


def start_job(project_id: str, task_id: str, *, watermark: bool = False) -> RenderJob | None:
    """활성 렌더가 없으면 새 job 을 등록해 반환. 이미 돌고 있으면 None."""
    with _jobs_lock:
        cur = _jobs.get(project_id)
        if cur is not None and cur.active:
            return None
        job = RenderJob(project_id, task_id, watermark=watermark)
        _jobs[project_id] = job
        return job


def discard_job(project_id: str, job: RenderJob) -> None:
    with _jobs_lock:
        if _jobs.get(project_id) is job:
            _jobs.pop(project_id, None)


def run_in_job(job: RenderJob, fn, *args, **kwargs):
    """job 을 현재 컨텍스트에 실어 fn 실행(워커 스레드에서 호출). 새 컨텍스트라 스레드에 누수되지 않는다."""
    def _inner():
        _current_job.set(job)
        return fn(*args, **kwargs)
    return contextvars.copy_context().run(_inner)
