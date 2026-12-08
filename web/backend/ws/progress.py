"""WebSocket 기반 태스크 진행률 브리지.

#412 — 태스크별 "채널" 구조:
  - 구독자(WS 연결)가 아직 없을 때 들어온 메시지는 backlog 에 쌓였다가 첫 구독자에게 순서대로 전달된다
    (기존 단일 큐 동작과 동일 — POST 직후 WS 가 늦게 붙어도 메시지를 잃지 않는다).
  - 구독자가 있으면 모든 구독자(여러 탭)에게 같은 메시지를 보낸다.
  - 연결이 끊겨도 태스크가 살아 있는 동안 채널을 유지한다. 재연결·추가 탭은
    마지막 진행 메시지(또는 이미 끝났다면 종료 메시지)부터 받는다.
"""
from __future__ import annotations
import asyncio
import time
import uuid
from collections import deque
from typing import Any

from fastapi import WebSocket


class _Channel:
    __slots__ = ("backlog", "subs", "ever_subscribed", "last_progress", "terminal", "created", "ended")

    def __init__(self) -> None:
        self.backlog: deque = deque()
        self.subs: set[asyncio.Queue] = set()
        self.ever_subscribed = False
        self.last_progress: dict | None = None
        self.terminal: dict | None = None
        self.created = time.monotonic()
        # 종료 메시지를 받은(또는 태스크 종료를 처음 확인한) 시각 — 정리 유예의 기준.
        self.ended: float | None = None


# task_id → 채널
_channels: dict[str, _Channel] = {}
# task_id → asyncio.Task
_tasks: dict[str, asyncio.Task] = {}
# push_sync 가 워커 스레드(run_in_executor)에서 호출될 때 쓸 메인 이벤트 루프.
# 워커 스레드에는 실행 중인 루프가 없어 asyncio.get_event_loop() 가 실패하므로,
# 루프가 살아있는 컨텍스트에서 미리 잡아둔 이 루프로 call_soon_threadsafe 한다.
_main_loop: asyncio.AbstractEventLoop | None = None

# 끝난 태스크 채널을 정리하기까지의 유예(초) — 늦게 돌아온 탭이 종료 메시지를 받을 수 있게.
_PRUNE_AFTER_SEC = 3600.0


def set_main_loop(loop: asyncio.AbstractEventLoop) -> None:
    global _main_loop
    _main_loop = loop


def _is_terminal(msg: dict) -> bool:
    return msg.get("type") in ("complete", "error") and not msg.get("scene_id")


def _task_done(task_id: str) -> bool:
    t = _tasks.get(task_id)
    return bool(t and t.done())


def _prune() -> None:
    now = time.monotonic()
    for tid, ch in list(_channels.items()):
        if ch.subs:
            continue
        if ch.ended is None:
            if ch.terminal is not None or _task_done(tid):
                ch.ended = now
            continue
        # 끝난 뒤 유예 시간이 지난 채널만 정리(긴 렌더도 끝난 직후엔 이어 보기 가능).
        if now - ch.ended >= _PRUNE_AFTER_SEC:
            _channels.pop(tid, None)
            _tasks.pop(tid, None)


def create_task_id() -> str:
    try:
        _prune()
    except Exception:
        pass
    tid = str(uuid.uuid4())
    _channels[tid] = _Channel()
    return tid


def has_task(task_id: str) -> bool:
    return task_id in _channels


def last_message(task_id: str) -> dict | None:
    """마지막 진행 메시지(종료됐다면 종료 메시지). 없으면 None."""
    ch = _channels.get(task_id)
    if ch is None:
        return None
    return ch.terminal or ch.last_progress


def _dispatch(task_id: str, msg: dict[str, Any]) -> None:
    """메인 루프 스레드에서만 호출된다."""
    ch = _channels.get(task_id)
    if ch is None:
        return
    if _is_terminal(msg):
        ch.terminal = msg
        if ch.ended is None:
            ch.ended = time.monotonic()
    elif msg.get("type") == "progress" and not msg.get("scene_id"):
        ch.last_progress = msg
    if ch.subs:
        for q in list(ch.subs):
            q.put_nowait(msg)
        return
    # 구독자 없음 — backlog 에 보관. 한 번이라도 구독됐던 채널(=재연결 대기)에서는
    # 연속된 전체 진행 메시지를 마지막 것 하나로 접어 쌓이지 않게 한다.
    if (ch.ever_subscribed and ch.backlog and msg.get("type") == "progress"
            and not msg.get("scene_id")):
        prev = ch.backlog[-1]
        if prev.get("type") == "progress" and not prev.get("scene_id"):
            ch.backlog[-1] = msg
            return
    ch.backlog.append(msg)


async def push(task_id: str, msg: dict[str, Any]) -> None:
    _dispatch(task_id, msg)


def push_sync(task_id: str, msg: dict[str, Any]) -> None:
    """동기 컨텍스트(스레드)에서 호출 가능한 진행률 푸시.

    _do_render 는 run_in_executor 워커 스레드에서 돌기 때문에 그 스레드에는
    실행 중인 이벤트 루프가 없다(Python 3.11 에서 asyncio.get_event_loop() 실패).
    미리 잡아둔 메인 루프(_main_loop)로 call_soon_threadsafe 하고, 없을 때만
    현재 실행 루프를 폴백으로 시도한다.
    """
    if task_id not in _channels:
        return
    loop = _main_loop
    if loop is None:
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            loop = None
    if loop is not None:
        loop.call_soon_threadsafe(_dispatch, task_id, msg)


async def websocket_handler(websocket: WebSocket, task_id: str) -> None:
    await websocket.accept()
    ch = _channels.get(task_id)
    if ch is None:
        await websocket.send_json({"type": "error", "task_id": task_id, "code": "NOT_FOUND", "message": "태스크를 찾을 수 없습니다"})
        try:
            await websocket.close()
        except Exception:
            pass
        return

    q: asyncio.Queue = asyncio.Queue()
    if ch.backlog:
        # 아직 아무도 받지 못한 메시지 — 순서대로 넘긴다(기존 동작).
        for m in ch.backlog:
            q.put_nowait(m)
        ch.backlog.clear()
    elif ch.ever_subscribed:
        # 재연결·추가 탭 — 마지막 진행 메시지(또는 종료 메시지)부터.
        if ch.terminal is not None:
            q.put_nowait(ch.terminal)
        elif ch.last_progress is not None:
            q.put_nowait(ch.last_progress)
    ch.subs.add(q)
    ch.ever_subscribed = True

    try:
        # WS 연결 시점에 이미 태스크가 완료됐고 보낼 메시지가 없으면 즉시 complete 전송
        task = _tasks.get(task_id)
        if task and task.done() and q.empty():
            await websocket.send_json({"type": "complete", "task_id": task_id, "summary": {}})
            return

        while True:
            try:
                msg = await asyncio.wait_for(q.get(), timeout=2.0)
            except asyncio.TimeoutError:
                task = _tasks.get(task_id)
                if task and task.done():
                    # task 완료 후 queue에 남은 메시지를 모두 flush
                    await asyncio.sleep(0.1)
                    while not q.empty():
                        leftover = q.get_nowait()
                        await websocket.send_json(leftover)
                        if _is_terminal(leftover):
                            return
                    # flush 후에도 complete 없으면 자체 전송
                    await websocket.send_json({"type": "complete", "task_id": task_id, "summary": {}})
                    break
                await websocket.send_json({"type": "ping"})
                continue

            await websocket.send_json(msg)

            if _is_terminal(msg):
                break
    except Exception:
        pass
    finally:
        ch.subs.discard(q)
        # 태스크가 살아 있으면 채널을 유지한다(다른 화면에 갔다 와도 이어 보기).
        # 끝난 태스크 채널은 _prune 이 유예 시간 뒤 정리한다.
        # 클라이언트가 먼저 끊었거나(새로고침/네트워크) 이미 close 가 전송된 뒤면
        # starlette 이 RuntimeError("Cannot call send once a close message has been sent")
        # 를 던진다. finally 에서 이게 전파되면 handler 가 크래시해 이후 진행률 전달이
        # 막히므로 방어적으로 무시한다.
        try:
            await websocket.close()
        except Exception:
            pass


def discard_task(task_id: str) -> None:
    """쓰이지 않게 된 채널(시작 직전 거절 등)을 바로 버린다."""
    _channels.pop(task_id, None)
    _tasks.pop(task_id, None)


def register_bg_task(task_id: str, task: asyncio.Task) -> None:
    _tasks[task_id] = task


def cancel_task(task_id: str) -> bool:
    t = _tasks.pop(task_id, None)
    if t:
        t.cancel()
        return True
    return False
