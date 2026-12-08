"""워터마크 삽입 중앙 장부 (#413).

web/data/_watermark_ledger.jsonl — 한 줄에 삽입 기록 하나. 프로젝트별 output/watermark_log.json 과 함께 남긴다.
각 줄에는 직전 줄(원문 그대로)의 SHA-256 을 넣어 체인을 만든다. 중간 줄을 고치거나 지우면
그 다음 줄의 prev_sha256 이 어긋나서 verify() 가 잡아낸다.
마지막 줄은 체인만으로는 보호되지 않으므로, 필요하면 head 해시를 외부에 고정(OpenTimestamps 등, README 6장)한다.

줄 형식(키 정렬·공백 없는 JSON):
  {"logged_at": ..., "prev_sha256": <직전 줄 SHA-256, 첫 줄은 0×64>, "record": {...}, "seq": 0부터}

web/data/ 는 .gitignore 대상이라 커밋되지 않는다. 동시에 두 렌더가 같은 순간 기록하는 경합은 고려하지 않았다
(렌더는 프로젝트마다 하나씩이고 기록은 렌더 끝에 1회라 드묾). 그런 일이 생기면 verify() 가 체인 끊김으로 알려 준다.
"""
from __future__ import annotations

import hashlib
import json
import os
from datetime import datetime, timezone
from pathlib import Path

_REPO = Path(__file__).resolve().parent.parent
# WATERMARK_LEDGER_PATH — 측정·시험 때 실제 장부를 더럽히지 않도록 다른 파일을 쓰게 한다(임포트 시 1회 결정).
LEDGER_PATH = Path(os.environ.get("WATERMARK_LEDGER_PATH")
                   or (_REPO / "web" / "data" / "_watermark_ledger.jsonl"))
GENESIS = "0" * 64


def _line_hash(line: str) -> str:
    return hashlib.sha256(line.encode("utf-8")).hexdigest()


def _raw_lines(path: Path = LEDGER_PATH) -> list[str]:
    if not path.exists():
        return []
    text = path.read_bytes().decode("utf-8", errors="replace")
    # 줄 끝 정규화 후 해시 — 편집기·git 이 CRLF 로 바꿔도 체인이 끊기지 않게(#413 실측 지적 3).
    # JSON 줄 안에는 날 \r 이 없으므로(json.dumps 가 이스케이프) 줄 내용은 바뀌지 않는다.
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    return [ln for ln in text.split("\n") if ln.strip()]


def append(record: dict, path: Path = LEDGER_PATH) -> dict:
    """기록 1건을 장부 끝에 체인으로 붙이고 그 줄(dict)을 반환."""
    path.parent.mkdir(parents=True, exist_ok=True)
    lines = _raw_lines(path)
    prev = _line_hash(lines[-1]) if lines else GENESIS
    seq = 0
    if lines:
        try:
            seq = int(json.loads(lines[-1]).get("seq", len(lines) - 1)) + 1
        except Exception:
            seq = len(lines)
    rec = {k: v for k, v in record.items() if not k.startswith("_")}
    entry = {
        "seq": seq,
        "prev_sha256": prev,
        "logged_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "record": rec,
    }
    line = json.dumps(entry, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    # 바이너리 모드로 쓰므로 줄 끝은 항상 "\n"(Windows 에서도 CRLF 변환 없음).
    # 파일 끝에 줄바꿈이 없으면(외부 편집) 새 줄이 앞 줄에 붙지 않도록 먼저 넣는다.
    lead = b""
    if path.exists() and path.stat().st_size > 0:
        with open(path, "rb") as f:
            f.seek(-1, os.SEEK_END)
            if f.read(1) not in (b"\n", b"\r"):
                lead = b"\n"
    with open(path, "ab") as f:
        f.write(lead + (line + "\n").encode("utf-8"))
    return entry


def records(path: Path = LEDGER_PATH) -> list[dict]:
    """장부의 기록(record) 목록. 깨진 줄은 건너뛴다. 각 항목에 _log_path, _ledger_seq 를 붙인다."""
    out = []
    for ln in _raw_lines(path):
        try:
            e = json.loads(ln)
            rec = dict(e["record"])
        except Exception:
            continue
        rec["_log_path"] = str(path)
        rec["_ledger_seq"] = e.get("seq")
        out.append(rec)
    return out


def verify(path: Path = LEDGER_PATH) -> dict:
    """체인 검증. 반환: {ok, entries, head_sha256, problems: [str]}."""
    lines = _raw_lines(path)
    problems: list[str] = []
    prev = GENESIS
    for i, ln in enumerate(lines):
        try:
            e = json.loads(ln)
        except Exception:
            problems.append(f"{i + 1}번째 줄: JSON 으로 읽을 수 없음")
            prev = _line_hash(ln)
            continue
        if e.get("prev_sha256") != prev:
            problems.append(f"{i + 1}번째 줄(seq {e.get('seq')}): 직전 줄 해시 불일치 — 앞 줄이 수정·삭제·삽입됨")
        if e.get("seq") != i:
            problems.append(f"{i + 1}번째 줄: seq {e.get('seq')} (기대 {i}) — 줄이 빠졌거나 끼어듦")
        prev = _line_hash(ln)
    return {
        "ok": not problems,
        "path": str(path),
        "entries": len(lines),
        "head_sha256": prev if lines else None,
        "problems": problems,
    }
