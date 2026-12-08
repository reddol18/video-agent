"""비가시 워터마크 (내보내기 옵션, 기본 끔).

최종 합성(final_composer)의 마지막 영상 인코딩 직전 프레임에 Video Seal 워터마크를 1회 넣는다.
  muted_output.mp4 ─(디코딩)→ videoseal_filter.py ─(raw 프레임)→ libx264 → muted_output_wm.mp4
이후 최종 합성은 이 파일의 영상을 재인코딩 없이 복사(-c:v copy)하므로 워터마크 뒤 추가 압축이 없다.

PyTorch·Video Seal 은 프로젝트 venv 에 넣지 않고 별도 환경에서 실행한다.
  WATERMARK_PYTHON   : 그 환경의 python 실행 파일 (기본 ../../wm-lab/.venv/Scripts/python.exe)
  VIDEOSEAL_DIR      : facebookresearch/videoseal clone 경로 (기본 ../../wm-lab/videoseal)
  WATERMARK_CREATOR_ID: 페이로드로 넣을 제작자 ID 문자열 (기본 "video-agent")
  WATERMARK_MODEL    : 모델 카드 이름 pixelseal | videoseal (기본 pixelseal, 같은 clone 에 포함)
  WATERMARK_SECRET   : (#413) 서명용 비밀키. 32바이트 이상(64자 hex 권장). 생성: python -m src.watermark keygen

페이로드 (#413):
  signed — WATERMARK_SECRET 이 있을 때. 256비트 = 버전 8비트 ‖ 기록 번호 32비트 ‖ HMAC-SHA256(키, 버전‖기록 번호) 앞 216비트.
           기록 번호는 삽입마다 새로 발급해 삽입 기록에 남긴다. 키 없이는 유효한 페이로드를 만들 수 없다(위조 방지).
  legacy — 키가 없을 때. SHA-256(제작자 ID). 누구나 계산 가능(위조 방지 없음). 경고를 남기고 이 방식으로 넣는다.

검증(의심 파일 검사):
  uv run python -m src.watermark <파일> [--creator ID] [--model pixelseal|videoseal] [--json]
  읽은 비트에서 기록 번호를 직접 해석하지 않고, 기존 방식 페이로드 + 장부의 서명 기록마다 기대 페이로드를
  계산해 비트 일치율을 비교한다(서명 방식은 평문인 앞 40비트를 빼고 HMAC 216비트만). 0.70 이상이면 검출.
  키가 있는데 기존 방식으로만 검출되면 verdict=legacy_unprotected(경고 등급). 해시가 같은 기록도 표식으로
  확인돼야 same_file 로 인정한다. 검출되면 기록에 남은 내용 지문(dHash)과 의심 파일을
  비교해 "우리 영상(재압축·편집본 포함)" / "이식 의심" 을 가른다. 종료 코드: 검출 0, 미검출 1.
  uv run python -m src.watermark keygen          # 새 비밀키 출력(파일에 쓰지 않음)
  uv run python -m src.watermark ledger-verify   # 중앙 장부 체인 검증

삽입마다 output/watermark_log.json 과 중앙 장부 web/data/_watermark_ledger.jsonl(src/watermark_ledger.py)에
원본·결과 해시, 방식, 기록 번호(또는 기존 방식 페이로드), 내용 지문, 시각을 남긴다(출처 기록).
워터마크 전 원본은 muted_output.mp4 로 그대로 남는다(다음 렌더 때 갱신).
"""
from __future__ import annotations

import hashlib
import hmac
import json
import os
import secrets
import string
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

from . import watermark_ledger
from .utils.ffmpeg_utils import ffmpeg_bin, ffprobe_bin

_REPO = Path(__file__).resolve().parent.parent
_LAB = _REPO.parent.parent / "wm-lab"
FILTER_SCRIPT = _REPO / "scripts" / "watermark" / "videoseal_filter.py"
LOG_PATH = "output/watermark_log.json"
# 모델 카드 이름 → 기록용 방식 이름. 검출할 때도 삽입한 모델과 같은 모델을 써야 한다.
# 기본 pixelseal: #410 측정에서 슬라이드형(단색 면 91%) CRF32 재압축 비트 일치율이
# videoseal 0.770 → pixelseal 0.926, 실사 화질(PSNR)은 동급이었다.
METHODS = {
    "pixelseal": "pixelseal (256b)",
    "videoseal": "videoseal-1.0 (y_256b_img)",
}
DEFAULT_MODEL = "pixelseal"


def model_name() -> str:
    return os.environ.get("WATERMARK_MODEL") or DEFAULT_MODEL


def _python() -> str:
    return os.environ.get("WATERMARK_PYTHON") or str(_LAB / ".venv" / "Scripts" / "python.exe")


def _videoseal_dir() -> str:
    return os.environ.get("VIDEOSEAL_DIR") or str(_LAB / "videoseal")


def creator_id() -> str:
    return os.environ.get("WATERMARK_CREATOR_ID") or "video-agent"


def payload_hex(cid: str | None = None) -> str:
    """기존 방식(legacy) 페이로드 = SHA-256(제작자 ID)."""
    return hashlib.sha256((cid or creator_id()).encode("utf-8")).hexdigest()


# ── 서명 페이로드 (#413) ────────────────────────────────────────────────
SECRET_ENV = "WATERMARK_SECRET"
PAYLOAD_VERSION = 1
SECRET_MIN_BYTES = 32
NO_SECRET_WARNING = "비밀키 없음 — 기존 방식(위조 방지 없음)으로 삽입"
SHORT_SECRET_WARNING = "비밀키가 32바이트보다 짧음 — 기존 방식(위조 방지 없음)으로 삽입"


def _secret() -> tuple[bytes | None, str]:
    """(키 바이트, 경고). 키가 없거나 짧으면 (None, 경고). 키 값은 어디에도 출력하지 않는다."""
    raw = (os.environ.get(SECRET_ENV) or "").strip()
    if not raw:
        return None, NO_SECRET_WARNING
    if len(raw) % 2 == 0 and all(c in string.hexdigits for c in raw):
        key = bytes.fromhex(raw)
    else:
        key = raw.encode("utf-8")
    if len(key) < SECRET_MIN_BYTES:
        return None, SHORT_SECRET_WARNING
    return key, ""


def signing_status() -> tuple[str, str]:
    """삽입 방식과 경고. ("signed", "") 또는 ("legacy", 경고문)."""
    key, warn = _secret()
    return ("signed", "") if key else ("legacy", warn)


def signed_payload_hex(record_no: int, key: bytes, version: int = PAYLOAD_VERSION) -> str:
    """버전(1바이트) ‖ 기록 번호(4바이트, big-endian) ‖ HMAC-SHA256(키, 앞 5바이트)[:27] → 64자 hex."""
    head = bytes([version & 0xFF]) + int(record_no).to_bytes(4, "big")
    mac = hmac.new(key, head, hashlib.sha256).digest()[:27]  # 216비트
    return (head + mac).hex()


def _new_record_no() -> int:
    """기존 기록과 겹치지 않는 32비트 기록 번호(무작위)."""
    used = {r.get("record_no") for r in _all_logs()}
    while True:
        n = secrets.randbelow(2 ** 32 - 1) + 1
        if n not in used:
            return n


def _bit_acc(hex_a: str, hex_b: str) -> float:
    """256비트 두 값의 비트 일치율 (videoseal_detect.py 의 bit_acc 와 같은 정의)."""
    diff = (int(hex_a, 16) ^ int(hex_b, 16)) & ((1 << 256) - 1)
    return round(1 - diff.bit_count() / 256, 4)


SIGNED_MAC_BITS = 216
_MAC_MASK = (1 << SIGNED_MAC_BITS) - 1


def _mac_acc(hex_read: str, hex_expected: str) -> float:
    """서명 페이로드의 HMAC 216비트(하위 비트)만으로 본 일치율.
    앞 40비트(버전·기록 번호)는 평문이라 공격자가 맞출 수 있으므로 판정에 넣지 않는다(#413 실측 지적 4)."""
    diff = (int(hex_read, 16) ^ int(hex_expected, 16)) & _MAC_MASK
    return round(1 - diff.bit_count() / SIGNED_MAC_BITS, 4)


# ── 내용 지문 (#413) ────────────────────────────────────────────────────
# 삽입 결과 영상에서 FP_INTERVAL_SEC 마다 1장씩 64비트 dHash(9x8 회색조, 가로 이웃 밝기 비교)를 뽑아 기록한다.
# 검증 때 의심 파일도 같은 방식으로 뽑아, 배속(FP_SPEEDS)·시작 위치를 바꿔 가며 미끄러뜨려 맞춰 본다.
# 아래 기준값은 전부 "측정으로 정함" — 측정 담당이 실측 후 조정한다(현재 값은 잠정).
FP_INTERVAL_SEC = 1
DHASH_MARGIN = 2          # 측정으로 정함: 이웃 밝기 차가 이 값 이하면 0 (단색 면의 압축 잡음이 비트를 흔들지 않게)
# 프레임 1장이 "같다"고 볼 최대 해밍 거리(64비트 중).
# #413 실측(10→8): 비동류 오탐 6/5220→0, 같은 템플릿 슬라이드 오탐 132/230→48/230, 경미 변형 미탐 0 유지.
FP_HAMMING_MAX = 8
FP_MATCH_RATIO = 0.60     # 측정으로 정함: 겹친 프레임 중 같은 프레임 비율이 이 이상이면 내용 일치
# 판정에 필요한 최소 비교 프레임 수(정보 있는 프레임 기준). #413 실측 후 3→8: 짧은 클립 우연 일치 대비(근거 약함).
FP_MIN_FRAMES = 8
FP_FLAT_BITS = 4          # 측정으로 정함: 1(또는 0) 비트가 이보다 적은 해시는 단색 화면으로 보고 비교에서 뺀다
# 의심 파일 솎음 기준. 비교량(의심 프레임 × 기록 프레임)이 FP_MAX_SUSPECT × 600 을 넘을 때만 일정 간격으로 솎는다
# (10분 기록이면 종전과 같은 120장, 기록이 짧으면 덜 솎아 긴 의심 파일에서도 겹치는 프레임이 남게). 비교 1회 0.14s 이하 실측.
FP_MAX_SUSPECT = 120
FP_SPEEDS = (0.5, 0.75, 0.8, 1.0, 1.25, 1.5, 2.0)  # 의심 파일 1초가 원본 몇 초에 해당하는지(배속 후보)


def fingerprint(path: str) -> dict:
    """영상의 내용 지문: FP_INTERVAL_SEC 간격 64비트 dHash 목록 + 길이·해상도."""
    proc = subprocess.run(
        [ffmpeg_bin(), "-v", "error", "-i", str(path), "-an",
         "-vf", f"fps=1/{FP_INTERVAL_SEC},scale=9:8:flags=area,format=gray",
         "-f", "rawvideo", "-"],
        capture_output=True,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"내용 지문 추출 실패: {(proc.stderr or b'').decode(errors='replace')[-300:]}")
    data = proc.stdout
    hashes = []
    for off in range(0, len(data) - 71, 72):
        px = data[off:off + 72]
        v = 0
        for r in range(8):
            row = r * 9
            for c in range(8):
                v = (v << 1) | (1 if px[row + c] > px[row + c + 1] + DHASH_MARGIN else 0)
        hashes.append(f"{v:016x}")
    try:
        w, h, _ = _probe(str(path))
        size = f"{w}x{h}"
    except Exception:
        size = None
    return {"algo": "dhash64", "interval_sec": FP_INTERVAL_SEC, "duration_sec": _duration(str(path)),
            "size": size, "hashes": hashes}


def _informative(h: int) -> bool:
    bc = h.bit_count()
    return min(bc, 64 - bc) >= FP_FLAT_BITS


def match_fingerprint(sus_hashes: list[str], ref: dict) -> dict:
    """의심 파일 해시 목록을 기록 지문(ref)에 배속·위치를 바꿔 가며 맞춘다.

    반환 status: match(내용 일치) | mismatch(겹치는 구간에서 같은 프레임이 기준 미만) | insufficient(판단 불가).
    """
    from bisect import bisect_left
    ref_h = [int(x, 16) for x in (ref.get("hashes") or [])]
    n_ref = len(ref_h)
    sus_all = [int(x, 16) for x in sus_hashes]
    # 비교량(의심 × 기록)이 예산을 넘을 때만 솎는다 — 기록이 짧으면 긴 의심 파일도 촘촘히 남긴다(#413 실측 지적 2).
    budget = FP_MAX_SUSPECT * 600
    stride = max(1, -(-(len(sus_all) * max(1, n_ref)) // budget))
    # 기록이 아주 길어도(1시간+) 짧은 의심 파일이 최소 프레임 밑으로 솎이지 않게 상한(이팀장 리뷰 L1).
    stride = min(stride, max(1, len(sus_all) // (FP_MIN_FRAMES * 2)))
    # 원본과 의심 파일의 추출 간격이 다르면(기준값 변경 전 기록) 시간 축을 맞춘다.
    scale = FP_INTERVAL_SEC / float(ref.get("interval_sec") or FP_INTERVAL_SEC)
    keep = [(t * scale, sus_all[t]) for t in range(0, len(sus_all), stride) if _informative(sus_all[t])]
    base = {"ref_duration_sec": ref.get("duration_sec"), "ref_size": ref.get("size"),
            "frames_informative": len(keep)}
    if len(keep) < FP_MIN_FRAMES or not ref_h:
        return {"status": "insufficient", "ratio": None, **base}
    dist = [[(h ^ r).bit_count() for r in ref_h] for _, h in keep]
    best = {"ratio": -1.0, "n": 0, "speed": None, "offset": None}
    for s in FP_SPEEDS:
        cs = [int(round(t * s)) for t, _ in keep]  # t 가 오름차순이라 cs 도 오름차순
        offsets = range(-cs[-1], n_ref - cs[0])
        # 위치 o 에서 원본 구간 [0, n_ref) 안에 들어오는 의심 프레임 = cs 가 [-o, n_ref-o) 인 구간
        spans = [(o, bisect_left(cs, -o), bisect_left(cs, n_ref - o)) for o in offsets]
        n_max = max((hi - lo for _, lo, hi in spans), default=0)
        # 두 쪽 중 짧은 쪽(이 배속에서 가능한 최대 겹침)의 절반 이상이 겹쳐야 한다.
        # 종전(의심 프레임 수의 절반)은 의심 파일이 기록보다 2배 이상 길면 항상 판단 불가였다.
        need = max(FP_MIN_FRAMES, (n_max + 1) // 2)
        for o, lo, hi in spans:
            n = hi - lo
            if n < need:
                continue
            m = sum(1 for i in range(lo, hi) if dist[i][o + cs[i]] <= FP_HAMMING_MAX)
            ratio = m / n
            if ratio > best["ratio"] or (ratio == best["ratio"] and n > best["n"]):
                best = {"ratio": ratio, "n": n, "speed": s, "offset": o}
    if best["speed"] is None:
        return {"status": "insufficient", "ratio": None, **base}
    return {
        "status": "match" if best["ratio"] >= FP_MATCH_RATIO else "mismatch",
        "ratio": round(best["ratio"], 3),
        "frames_compared": best["n"],
        "speed": best["speed"],
        "offset_sec": best["offset"] * FP_INTERVAL_SEC,
        **base,
    }


def sha256_file(path: str | Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def available() -> tuple[bool, str]:
    py, vs = _python(), _videoseal_dir()
    if not Path(py).exists():
        return False, f"워터마크용 파이썬이 없습니다: {py} (WATERMARK_PYTHON 설정)"
    if not Path(vs).exists():
        return False, f"Video Seal 경로가 없습니다: {vs} (VIDEOSEAL_DIR 설정)"
    if model_name() not in METHODS:
        return False, f"지원하지 않는 워터마크 모델: {model_name()} (WATERMARK_MODEL: {', '.join(METHODS)})"
    return True, ""


def _probe(path: str) -> tuple[int, int, str]:
    out = subprocess.run(
        [ffprobe_bin(), "-v", "error", "-select_streams", "v:0", "-show_entries",
         "stream=width,height,r_frame_rate", "-of", "csv=p=0", path],
        capture_output=True, text=True, encoding="utf-8", errors="replace",
    ).stdout.strip().split(",")
    return int(out[0]), int(out[1]), out[2]


def _duration(path: str) -> float | None:
    """영상 스트림 길이(초). 못 읽으면 None."""
    out = subprocess.run(
        [ffprobe_bin(), "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=duration",
         "-of", "csv=p=0", path],
        capture_output=True, text=True, encoding="utf-8", errors="replace",
    ).stdout.strip()
    try:
        return float(out)
    except ValueError:
        return None


def _total_frames(path: str, fps: str) -> int:
    """길이 × fps 로 전체 프레임 수 추정. 못 구하면 0."""
    try:
        from fractions import Fraction
        dur = _duration(path)
        if not dur:
            return 0
        return max(0, int(round(dur * float(Fraction(fps)))))
    except Exception:
        return 0


def _read_progress_frame(path: Path) -> int | None:
    """ffmpeg -progress 파일에서 마지막 frame= 값. 없으면 None."""
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    idx = text.rfind("frame=")
    if idx < 0:
        return None
    line = text[idx + 6:].split("\n", 1)[0].strip()
    try:
        return int(line)
    except ValueError:
        return None


def embed_video(src: str, dst: str, *, vf: str | None = None,
                out_size: tuple[int, int] | None = None,
                progress_cb=None) -> dict:
    """src 영상 프레임에 워터마크를 넣어 dst(영상만)로 인코딩. 기록용 dict 반환.

    vf: 디코딩 단계에 적용할 필터(해상도 맞춤 scale/pad). 이 경우 out_size 필수.
    progress_cb: (#430) ``progress_cb(done_frames, total_frames)`` — 인코더 ffmpeg 의
        ``-progress`` 파일을 1초마다 읽어 호출한다. 콜백 예외는 무시.
    """
    ok, why = available()
    if not ok:
        raise RuntimeError(why)
    w, h, fps = _probe(src)
    if vf:
        assert out_size, "vf 를 쓰면 out_size 가 필요합니다"
        w, h = out_size
    cid = creator_id()
    key, sign_warn = _secret()
    record_no: int | None = None
    if key is not None:
        record_no = _new_record_no()
        phex = signed_payload_hex(record_no, key)
    else:
        phex = payload_hex(cid)  # 기존 방식 그대로
    t0 = time.time()

    dec_cmd = [ffmpeg_bin(), "-v", "error", "-i", src]
    if vf:
        # 가변 fps 입력도 고정 fps 로 맞춰야 인코더(-r fps)에서 시각이 어긋나지 않는다.
        dec_cmd += ["-vf", f"{vf},fps={fps}"]
    dec_cmd += ["-f", "rawvideo", "-pix_fmt", "rgb24", "-"]
    flt_cmd = [_python(), str(FILTER_SCRIPT), "--width", str(w), "--height", str(h),
               "--payload-hex", phex, "--videoseal-dir", _videoseal_dir(), "--model", model_name()]
    enc_cmd = [ffmpeg_bin(), "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24",
               "-s", f"{w}x{h}", "-r", fps, "-i", "-",
               "-c:v", "libx264", "-crf", "18", "-preset", "fast", "-pix_fmt", "yuv420p", dst]

    # #430 — 진행률: 인코더가 처리한 프레임 수를 -progress 파일로 받아 주기적으로 읽는다.
    #   (화질·인코딩 옵션은 그대로. -progress 는 보고만 추가한다.)
    prog_path = Path(dst).with_suffix(".progress.txt")
    total_frames = 0
    if progress_cb is not None:
        total_frames = _total_frames(src, fps)
        try:
            prog_path.unlink(missing_ok=True)
        except OSError:
            pass
        enc_cmd = [*enc_cmd[:-1], "-progress", str(prog_path.resolve()), "-nostats", enc_cmd[-1]]

    flt_log = Path(dst).with_suffix(".filter.log")
    with open(flt_log, "w", encoding="utf-8") as flt_err:
        if vf:
            # 해상도 맞춤이 필요하면 ffmpeg 가 scale/pad 해서 파이프로 넘긴다(드문 경우).
            dec = subprocess.Popen(dec_cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            flt = subprocess.Popen(flt_cmd, stdin=dec.stdout, stdout=subprocess.PIPE, stderr=flt_err)
            dec.stdout.close()  # flt 가 끝나면 dec 가 종료되도록
        else:
            # 보통은 필터가 파일을 직접 디코딩한다(Windows 파이프 입력이 병목이라).
            dec = None
            flt = subprocess.Popen([*flt_cmd, "--input", str(Path(src).resolve()), "--fps", fps],
                                   stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=flt_err)
        enc = subprocess.Popen(enc_cmd, stdin=flt.stdout, stderr=subprocess.PIPE)
        flt.stdout.close()
        if progress_cb is None:
            _, enc_err = enc.communicate()
        else:
            # stderr 는 별도 스레드로 비워 파이프 막힘을 막고, 본 스레드는 진행 파일을 폴링한다.
            import threading
            _err_box: list = [b""]

            def _drain() -> None:
                try:
                    _err_box[0] = enc.stderr.read() or b""
                except Exception:
                    pass

            _t = threading.Thread(target=_drain, daemon=True)
            _t.start()
            _last = -1
            while True:
                try:
                    enc.wait(timeout=1.0)
                    break
                except subprocess.TimeoutExpired:
                    pass
                try:
                    done = _read_progress_frame(prog_path)
                    if total_frames > 0 and done is not None and done != _last:
                        _last = done
                        progress_cb(done, total_frames)
                except Exception:
                    pass
            _t.join(timeout=5.0)
            enc_err = _err_box[0]
            try:
                prog_path.unlink(missing_ok=True)
            except OSError:
                pass
        flt_rc = flt.wait()
        dec_err, dec_rc = b"", 0
        if dec is not None:
            dec_err = dec.stderr.read()  # stdout 은 위에서 닫았으므로 communicate() 를 쓰지 않는다
            dec_rc = dec.wait()
    if dec_rc or flt_rc or enc.returncode:
        raise RuntimeError(
            "워터마크 삽입 실패 "
            f"(decode={dec_rc}, filter={flt_rc}, encode={enc.returncode})\n"
            f"filter log: {flt_log}\n{(enc_err or b'').decode(errors='replace')[-400:]}"
            f"{(dec_err or b'').decode(errors='replace')[-400:]}"
        )
    elapsed = time.time() - t0
    src_dur, dst_dur = _duration(src), _duration(dst)
    if src_dur and dst_dur and abs(src_dur - dst_dur) > 0.5:
        raise RuntimeError(
            f"워터마크 결과 영상 길이가 원본과 다릅니다 ({src_dur:.2f}s → {dst_dur:.2f}s). "
            f"오디오와 어긋나므로 중단합니다. filter log: {flt_log}"
        )
    # #413 내용 지문 — 실패해도 삽입 자체는 유효하므로 렌더를 멈추지 않고 사유만 남긴다.
    fp, fp_err = None, None
    try:
        fp = fingerprint(dst)
    except Exception as e:  # noqa: BLE001
        fp_err = str(e)[:300]
    rec = {
        "created_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "project_dir": Path.cwd().name,
        "method": METHODS[model_name()],
        "model": model_name(),
        "nbits": 256,
        "creator_id": cid,
    }
    if key is not None:
        # 서명 방식은 페이로드 자체를 기록하지 않는다(검증 때 키 + 기록 번호로 다시 계산).
        rec.update({"payload_kind": "signed", "payload_version": PAYLOAD_VERSION, "record_no": record_no})
    else:
        rec.update({"payload_kind": "legacy", "payload_hex": phex, "warning": sign_warn})
    return {
        **rec,
        "src_file": src,
        "src_sha256": sha256_file(src),
        "wm_file": dst,
        "wm_sha256": sha256_file(dst),
        "size": f"{w}x{h}",
        "fps": fps,
        "elapsed_sec": round(elapsed, 1),
        "filter_log": flt_log.read_text(encoding="utf-8", errors="replace").strip()[-300:],
        "fingerprint": fp,
        **({"fingerprint_error": fp_err} if fp_err else {}),
    }


DETECT_SCRIPT = _REPO / "scripts" / "watermark" / "videoseal_detect.py"
# 비트 일치율 판정 기준 (#409·#410 측정: 무워터마크 124구간 최대 0.582).
# 이론 오탐률: 256비트(legacy) ≈3e-11, 서명 방식 HMAC 216비트 ≈1e-9 (기록 1건당).
THRESHOLD = 0.70


def _all_logs() -> list[dict]:
    """web/data/*/output/watermark_log.json 전부 + 현재 폴더 기록. 각 항목에 _log_path 를 붙인다."""
    paths = set((_REPO / "web" / "data").glob("*/output/watermark_log.json"))
    if Path(LOG_PATH).exists():
        paths.add(Path(LOG_PATH).resolve())
    out = []
    for p in sorted(paths):
        try:
            for rec in json.loads(p.read_text(encoding="utf-8")):
                rec["_log_path"] = str(p)
                rec.setdefault("model", "videoseal")  # model 필드 도입 전 기록은 videoseal
                out.append(rec)
        except Exception:
            continue
    # #413 중앙 장부: 프로젝트 기록에 없는 항목만 덧붙인다(프로젝트 폴더가 지워진 경우 등).
    seen = {(r.get("created_at"), r.get("wm_sha256")) for r in out}
    try:
        for rec in watermark_ledger.records():
            if (rec.get("created_at"), rec.get("wm_sha256")) in seen:
                continue
            rec.setdefault("model", "videoseal")
            out.append(rec)
    except Exception:
        pass
    return out


def detect_video(path: str, *, creator: str | None = None, models: list[str] | None = None,
                 max_frames: int = 300) -> dict:
    """의심 파일 검사. 반환: 검출 결과 + 판정 + 일치하는 삽입 기록."""
    ok, why = available()
    if not ok:
        raise RuntimeError(why)
    cid = creator or creator_id()
    phex = payload_hex(cid)
    fhash = sha256_file(path)
    logs = _all_logs()
    # 해시만 같은 기록. 기록은 누구나 끼워 넣을 수 있으므로 표식으로 확인된 것만 아래에서 exact 로 인정한다.
    exact_all = [r for r in logs if fhash in (r.get("final_sha256"), r.get("wm_sha256"))]
    if not models:
        # 파일이 기록과 똑같으면 그 기록들의 모델만, 아니면 지원 모델 전부로 검사한다.
        models = sorted({r["model"] for r in exact_all}) if exact_all else list(METHODS)
    proc = subprocess.run(
        [_python(), str(DETECT_SCRIPT), "--input", str(Path(path).resolve()), "--videoseal-dir", _videoseal_dir(),
         "--models", ",".join(models), "--payload-hex", phex, "--max-frames", str(max_frames)],
        capture_output=True, text=True, encoding="utf-8", errors="replace",
    )
    if proc.returncode != 0:
        raise RuntimeError(f"검출 실패 (rc={proc.returncode})\n{proc.stderr[-800:]}")
    res = json.loads(proc.stdout.strip().splitlines()[-1])
    # 기존 방식(제작자 ID) — 검출 스크립트가 이 페이로드로 bit_acc 를 계산해 왔다(종전과 동일).
    best = max(res["models"].items(), key=lambda kv: kv[1]["bit_acc"])
    kind, best_model, bit_acc = "legacy", best[0], best[1]["bit_acc"]

    # #413 서명 방식 — 읽은 비트에서 기록 번호를 해석하지 않고, 장부의 서명 기록마다 기대 페이로드를 계산해 비교.
    key, _ = _secret()
    warnings: list[str] = []
    decoded = {name: m.get("decoded_hex") for name, m in res["models"].items() if m.get("decoded_hex")}
    signed_recs = [r for r in logs if r.get("payload_kind") == "signed" and r.get("record_no") is not None]
    signed_hits: list[tuple[float, str, dict]] = []
    if signed_recs and key is None:
        warnings.append(f"{SECRET_ENV} 없음(또는 짧음) — 서명 방식 기록 {len(signed_recs)}건은 검증하지 못했습니다")
    elif signed_recs:
        for r in signed_recs:
            try:
                exp = signed_payload_hex(int(r["record_no"]), key, int(r.get("payload_version", PAYLOAD_VERSION)))
            except Exception:
                continue
            accs = {m: _mac_acc(h, exp) for m, h in decoded.items() if m == r.get("model")}
            if accs:
                m_best = max(accs, key=accs.get)
                signed_hits.append((accs[m_best], m_best, r))
        signed_hits.sort(key=lambda x: x[0], reverse=True)
        if signed_hits and signed_hits[0][0] > bit_acc:
            kind, bit_acc, best_model = "signed", signed_hits[0][0], signed_hits[0][1]
    detected = bit_acc >= THRESHOLD

    # 해시가 같은 기록은 표식으로 확인됐을 때만 인정한다(#413 실측 지적 1 — 장부·프로젝트 기록에
    # 해시만 끼워 넣거나 키 없이 검증해도 "똑같은 파일"이 나오던 문제).
    if detected and kind == "signed":
        ok_ids = {id(r) for acc, _m, r in signed_hits if acc >= THRESHOLD}
        exact = [r for r in exact_all if id(r) in ok_ids]
    elif detected:
        exact = [r for r in exact_all if r.get("payload_kind") != "signed"
                 and r.get("payload_hex") in (phex, None) and r.get("model") == best_model]
    else:
        exact = []
    hash_only = [r for r in exact_all if not any(r is e for e in exact)]
    if hash_only and detected:
        warnings.append(f"파일 해시가 같은 기록 {len(hash_only)}건은 표식으로 확인되지 않아 인정하지 않았습니다")

    # 종합 판정. 키가 있는데 기존 방식 표식으로 검출되면 누구나 만들 수 있는 표식이므로 ✅ 와 구분한다(지적 5).
    if not detected:
        verdict = "not_detected"
    elif kind == "signed":
        verdict = "signed"
    elif key is not None:
        verdict = "legacy_unprotected"
        warnings.append("옛 방식 표식(제작자 ID 해시) — 누구나 만들 수 있어 위조 방지가 되지 않습니다")
    else:
        verdict = "legacy"

    if exact:
        candidates: list[dict] = []
    elif kind == "signed":
        # 서명 페이로드가 맞은 기록(일치율 높은 순). 기록 번호가 곧 특정 삽입이다.
        candidates = [r for acc, _m, r in signed_hits if acc >= THRESHOLD][:5]
    else:
        # 해시가 다르면(재압축·편집본) 같은 페이로드·모델의 기록을 후보로 최신순 제시 (종전과 동일)
        candidates = sorted(
            (r for r in logs if r.get("payload_hex") == phex and r.get("model") == best_model),
            key=lambda r: r.get("created_at", ""), reverse=True)[:5]

    res.update({
        "file_sha256": fhash,
        "creator_id": cid,
        "payload_hex": phex,
        "threshold": THRESHOLD,
        "payload_kind": kind,
        "best_model": best_model,
        "bit_acc": bit_acc,
        # signed 는 HMAC 216비트만, legacy 는 256비트 전체 기준 일치율
        "bit_acc_bits": SIGNED_MAC_BITS if kind == "signed" else 256,
        "detected": detected,
        "verdict": verdict,
        "signed_records_checked": len(signed_hits),
        "exact_records": exact,
        "hash_only_records": hash_only,
        "candidate_records": candidates,
        "warnings": warnings,
    })

    # #413 이식 감지 — 표식이 맞을 때 기록된 내용 지문과 의심 파일 내용을 비교한다.
    content = None
    if exact and verdict == "legacy_unprotected":
        content = {"verdict": "same_file_legacy",
                   "message": "파일 해시가 옛 방식 기록과 같습니다 — 옛 방식 표식이라 기록·표식 위조를 배제할 수 없음"}
    elif exact:
        content = {"verdict": "same_file", "message": "파일이 삽입 기록과 똑같습니다(해시·표식 일치)"}
    elif hash_only and not detected:
        content = {"verdict": "hash_only",
                   "message": "해시는 삽입 기록과 같지만 표식이 확인되지 않았습니다 — 같은 파일로 인정하지 않음"
                              "(기록이 끼워 넣어졌거나 비밀키 없이 검증)"}
    elif detected:
        if kind == "signed":
            pool = candidates
        else:
            # 기존 방식은 모든 영상의 페이로드가 같으므로 같은 페이로드·모델 기록 전부와 비교한다.
            pool = [r for r in logs if r.get("payload_hex") == phex and r.get("model") == best_model]
        with_fp = [r for r in pool if (r.get("fingerprint") or {}).get("hashes")]
        if not with_fp:
            content = {"verdict": "no_fingerprint",
                       "message": "비교할 내용 지문이 없습니다(#413 도입 전 기록) — 이식 여부 판단 불가"}
        else:
            try:
                sus = fingerprint(path)
            except Exception as e:  # noqa: BLE001
                content = {"verdict": "error", "message": f"의심 파일 지문 추출 실패: {str(e)[:200]}"}
            else:
                matches = []
                for r in with_fp:
                    m = match_fingerprint(sus["hashes"], r["fingerprint"])
                    m.update({"record_no": r.get("record_no"), "created_at": r.get("created_at"),
                              "project_dir": r.get("project_dir")})
                    matches.append(m)
                hit = [m for m in matches if m["status"] == "match"]
                judged = [m for m in matches if m["status"] != "insufficient"]
                if hit:
                    content = {"verdict": "match",
                               "message": "우리 영상(또는 재압축·편집본) — 표식·내용 모두 일치",
                               "best": max(hit, key=lambda m: m["ratio"])}
                elif judged and len(with_fp) < len(pool):
                    # 지문 없는 기록(#413 이전·지문 추출 실패)이 후보에 있으면, 그 영상의 재압축본일 수
                    # 있으므로 이식으로 단정하지 않는다(이팀장 리뷰 — 기존 방식에서 옛 영상 오판 방지).
                    content = {"verdict": "unknown",
                               "message": "내용 판단 불가 — 지문 있는 기록과는 다르지만, 지문 없는 옛 기록과 같은 영상일 수 있습니다",
                               "best": max(judged, key=lambda m: m["ratio"]),
                               "records_without_fingerprint": len(pool) - len(with_fp)}
                elif judged:
                    content = {"verdict": "transplant_suspected",
                               "message": "이식 의심 — 표식은 맞는데 내용이 삽입 기록과 다릅니다",
                               "best": max(judged, key=lambda m: m["ratio"])}
                else:
                    content = {"verdict": "insufficient",
                               "message": "내용 판단 불가 — 비교할 만한 프레임이 부족합니다(단색 화면 위주이거나 너무 짧음)"}
                b = content.get("best")
                if b and not b.get("ratio"):
                    # 같은 프레임이 하나도 없으면 고른 배속·위치는 의미가 없으므로 남기지 않는다.
                    content["best"] = {k: v for k, v in b.items() if k not in ("speed", "offset_sec")}
                content["suspect"] = {"duration_sec": sus.get("duration_sec"), "size": sus.get("size"),
                                      "frames": len(sus["hashes"])}
    res["content"] = content
    return res


def _print_report(r: dict) -> None:
    print(f"파일        : {r['input']}")
    print(f"해상도/샘플 : {r['size']}, 전체 {r['frames_total']}프레임 중 {r['frames_used']}장 검사")
    print(f"제작자 ID   : {r['creator_id']}  (페이로드 {r['payload_hex'][:16]}…)")
    for name, m in r["models"].items():
        print(f"  {name:<10} 비트 일치율 {m['bit_acc']:.4f}")
    if r.get("signed_records_checked"):
        print(f"  서명 기록  {r['signed_records_checked']}건과 비교")
    v = r.get("verdict")
    if v == "legacy_unprotected":
        verdict = "⚠️ 옛 방식 표식 — 위조 방지 안 됨"
    elif v == "signed":
        verdict = "✅ 워터마크 있음 — 서명 일치"
    elif r["detected"]:
        verdict = "✅ 워터마크 있음 — 페이로드 일치"
    else:
        verdict = "❌ 검출 안 됨"
    bits = f", 서명 {r['bit_acc_bits']}비트 기준" if r.get("payload_kind") == "signed" else ""
    print(f"판정        : {verdict} (최고 {r['bit_acc']:.4f} / 기준 {r['threshold']}{bits}, 모델 {r['best_model']})")
    if r["detected"]:
        kind_txt = ("signed — 비밀키 서명 일치(위조 방지)" if r.get("payload_kind") == "signed"
                    else "legacy — 제작자 ID 해시(위조 방지 없음)")
        print(f"방식        : {kind_txt}")
    if r["exact_records"]:
        recs, kind = r["exact_records"], "파일 해시가 똑같은 기록(표식 확인됨)"
    elif r.get("payload_kind") == "signed":
        recs, kind = r["candidate_records"], "서명이 일치한 기록(기록 번호로 특정)"
    else:
        recs, kind = r["candidate_records"], "같은 제작자·모델의 최근 기록(후보 — 파일이 편집·재압축돼 해시로는 특정 불가)"
    if r["detected"] or r["exact_records"]:
        print(f"삽입 기록   : {kind} {len(recs)}건")
        for rec in recs:
            no = f"  기록 #{rec['record_no']}" if rec.get("record_no") is not None else ""
            print(f"  - {rec.get('created_at')}  프로젝트 {rec.get('project_dir')}  {rec.get('size')}  "
                  f"{rec.get('method')}{no}  ({rec['_log_path']})")
    c = r.get("content")
    if c:
        mark = {"match": "✅", "same_file": "✅", "transplant_suspected": "⚠️",
                "same_file_legacy": "⚠️", "hash_only": "⚠️"}.get(c["verdict"], "－")
        line = f"내용 대조   : {mark} {c['message']}"
        if r.get("verdict") == "legacy_unprotected" and mark == "✅":
            # 옛 방식 표식은 기록과 함께 위조될 수 있으므로 내용 일치만으로 ✅ 를 주지 않는다(이팀장 리뷰 L2).
            line = f"내용 대조   : ⚠️ {c['message']} (옛 방식 표식이라 위조 가능성 배제 못 함)"
        b = c.get("best")
        if b and b.get("ratio"):  # ratio 0 이면 의미 없는 정렬이므로 생략
            line += (f" (같은 프레임 {b['ratio']:.0%} / {b.get('frames_compared')}장, "
                     f"배속 {b.get('speed')}, 원본 {b.get('offset_sec')}초 지점부터)")
        print(line)
    for w in r.get("warnings") or []:
        print(f"주의        : {w}")


def _load_secret_from_env_file() -> None:
    """CLI 전용: 저장소 .env 의 WATERMARK_SECRET 만 읽어 온다(이미 설정돼 있으면 그대로).
    다른 항목(WATERMARK_CREATOR_ID 등)은 건드리지 않아 기존 검증 동작이 바뀌지 않는다."""
    if os.environ.get(SECRET_ENV):
        return
    try:
        from dotenv import dotenv_values
        val = dotenv_values(_REPO / ".env").get(SECRET_ENV)
    except Exception:
        return
    if val:
        os.environ[SECRET_ENV] = val


def _cmd_keygen() -> int:
    print("새 워터마크 비밀키 (32바이트, hex). 아래 한 줄을 .env 에 직접 넣고, 안전한 곳에 따로 백업하세요.")
    print("이 명령은 키를 파일에 기록하지 않습니다. 키를 잃으면 서명 방식 기록을 검증할 수 없습니다.")
    print()
    print(f"{SECRET_ENV}={secrets.token_hex(32)}")
    return 0


def _cmd_ledger_verify(argv: list[str]) -> int:
    import argparse
    ap = argparse.ArgumentParser(prog="python -m src.watermark ledger-verify",
                                 description="중앙 워터마크 장부의 해시 체인을 검증합니다.")
    ap.add_argument("--path", default=str(watermark_ledger.LEDGER_PATH))
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args(argv)
    r = watermark_ledger.verify(Path(a.path))
    if a.json:
        print(json.dumps(r, ensure_ascii=False, indent=2))
    else:
        print(f"장부        : {r['path']}")
        print(f"항목 수     : {r['entries']}")
        print(f"마지막 해시 : {r['head_sha256'] or '-'}  (외부에 고정해 두면 마지막 줄 변조도 잡을 수 있음)")
        if r["ok"]:
            print("판정        : ✅ 체인 정상")
        else:
            print("판정        : ❌ 체인 끊김")
            for p in r["problems"]:
                print(f"  - {p}")
    return 0 if r["ok"] else 1


def main(argv: list[str] | None = None) -> int:
    import argparse
    argv = list(sys.argv[1:] if argv is None else argv)
    if argv and argv[0] == "keygen":
        return _cmd_keygen()
    if argv and argv[0] in ("ledger-verify", "verify-ledger"):
        return _cmd_ledger_verify(argv[1:])
    _load_secret_from_env_file()
    ap = argparse.ArgumentParser(prog="python -m src.watermark",
                                 description="의심 파일에 우리 비가시 워터마크가 있는지 검사합니다. "
                                             "다른 명령: keygen(비밀키 생성), ledger-verify(장부 체인 검증)")
    ap.add_argument("file")
    ap.add_argument("--creator", help="검사할 제작자 ID (기본 WATERMARK_CREATOR_ID)")
    ap.add_argument("--model", choices=list(METHODS), help="검출 모델 고정 (기본: 기록에서 찾거나 전부 시도)")
    ap.add_argument("--max-frames", type=int, default=300)
    ap.add_argument("--json", action="store_true", help="결과를 JSON 으로 출력")
    a = ap.parse_args(argv)
    r = detect_video(a.file, creator=a.creator, models=[a.model] if a.model else None, max_frames=a.max_frames)
    if a.json:
        print(json.dumps(r, ensure_ascii=False, indent=2))
    else:
        _print_report(r)
    return 0 if r["detected"] else 1


def append_log(record: dict, log_path: str = LOG_PATH) -> None:
    """프로젝트 기록(output/watermark_log.json)과 중앙 장부(#413)에 함께 남긴다.
    장부 기록이 실패해도 프로젝트 기록은 남긴다(렌더를 멈추지 않음)."""
    try:
        entry = watermark_ledger.append(record)
        record["ledger_seq"] = entry["seq"]
    except Exception as e:  # noqa: BLE001
        record["ledger_error"] = str(e)[:200]
    p = Path(log_path)
    items = []
    if p.exists():
        try:
            items = json.loads(p.read_text(encoding="utf-8"))
        except Exception:
            items = []
    items.append(record)
    p.write_text(json.dumps(items, ensure_ascii=False, indent=2), encoding="utf-8")


if __name__ == "__main__":
    raise SystemExit(main())
