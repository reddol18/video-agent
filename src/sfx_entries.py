"""씬 단위 SFX 엔트리 수집 — 최종 렌더와 씬 미리보기가 같은 규칙을 쓰도록 한 곳에 둔다 (#440).

최종 렌더(web/backend/routers/render.py)는 씬마다 아래 세 종류의 소리를 ``sfx_entries``
로 모아 final_composer 에 넘긴다.

1. 오버레이 SFX — text/shape/graphic/image 오버레이의 ``sfx_asset_id``.
   트리거 시각 = 씬 시작 + 오버레이 ``start_sec``.
2. 씬 본체 SFX — ``SceneCard.sfx_asset_id``. 트리거 시각 = 씬 시작 + ``sfx_offset_sec``.
3. "삐 소리" — ``beep_on_narration_end``. 시작 시각은 ``compute_beep_start_sec``,
   나레이션 뮤트(``beep_mute``)·더킹 제외(``no_duck``) 플래그를 함께 싣는다.

씬 미리보기는 씬 시작 = 0, 나레이션 시작 = 0 인 로컬 타임라인으로 같은 함수를 호출한다.
"""
from __future__ import annotations

from pathlib import Path
from typing import Any, Callable, Mapping, Optional


def resolve_sfx_path(
    asset_id: str,
    asset_by_id: Mapping[str, Any],
    footage_dir_path: Optional[Path],
) -> Optional[str]:
    """sfx_asset_id를 파일 경로로 변환. 자산 없거나 파일 부재 시 None.

    두 가지 ID 체계를 지원한다.
    1) ``"preset:{preset_key}"`` — 앱 내장 기본 효과음 프리셋(#418).
       footage_dir 와 무관하게 절대 경로로 해석된다.
    2) studio_assets 의 ``asset_id``(uuid) — 기존 동작.
       footage_dir 가 없거나 audio 타입이 아니면 None.
    """
    if not asset_id:
        return None
    # 1) SFX 프리셋 분기 — footage_dir 의존성 없음.
    if asset_id.startswith("preset:"):
        from .sfx_presets import get_preset_file_path
        preset_key = asset_id[len("preset:"):]
        path = get_preset_file_path(preset_key)
        if not path:
            return None
        return path if Path(path).exists() else None
    # 2) 기존 studio_assets 해석.
    if not footage_dir_path:
        return None
    a = asset_by_id.get(asset_id)
    if not a or a.asset_type != "audio":
        return None
    src = Path(footage_dir_path) / a.filename
    return str(src) if src.exists() else None


def collect_scene_sfx_entries(
    scene: Any,
    scene_abs_start: float,
    scene_abs_end: Optional[float],
    narr_base: float,
    resolve: Callable[[str], Optional[str]],
    beep_dir: Path,
) -> list[dict]:
    """씬 하나의 sfx_entries(final_composer 형식)를 만든다.

    Args:
        scene: SceneCard.
        scene_abs_start: 출력 타임라인 기준 씬 영상 시작 시각.
        scene_abs_end: 씬 끝 시각. SFX 를 씬 경계에서 자르는 데 쓴다. None 이면 자르지 않음.
        narr_base: 나레이션 WAV 가 실제로 배치되는 시각(삐 소리 기준점).
        resolve: sfx_asset_id → 파일 경로(없으면 None).
        beep_dir: 비프 WAV 를 생성(캐시)할 디렉토리.
    """
    entries: list[dict] = []

    def _max_dur(abs_start: float) -> float | None:
        """씬 끝까지 남은 길이. 씬 끝을 모르면 None(자르지 않음)."""
        if scene_abs_end is None:
            return None
        return max(0.05, scene_abs_end - abs_start)

    def _collect(ovs):
        for ov in ovs or []:
            asset_id = getattr(ov, "sfx_asset_id", None)
            if not asset_id:
                continue
            path = resolve(asset_id)
            if not path:
                continue
            vol = float(getattr(ov, "sfx_volume", 0.7) or 0.7)
            ov_start = float(getattr(ov, "start_sec", 0.0) or 0.0)
            entries.append({
                "abs_start_sec": scene_abs_start + ov_start,
                "path": path,
                "volume": max(0.0, min(1.0, vol)),
                "max_duration_sec": _max_dur(scene_abs_start + ov_start),
            })

    _collect(getattr(scene, "text_overlays", None))
    _collect(getattr(scene, "shape_overlays", None))
    _collect(getattr(scene, "graphic_overlays", None))
    _collect(getattr(scene, "image_overlays", None))

    # 씬 본체 SFX — 트리거 시각 = 씬 시작 + sfx_offset_sec.
    scene_sfx_id = getattr(scene, "sfx_asset_id", None)
    if scene_sfx_id:
        scene_sfx_path = resolve(scene_sfx_id)
        if scene_sfx_path:
            scene_sfx_vol = float(getattr(scene, "sfx_volume", 0.7) or 0.7)
            scene_sfx_offset = float(getattr(scene, "sfx_offset_sec", 0.0) or 0.0)
            entries.append({
                "abs_start_sec": scene_abs_start + scene_sfx_offset,
                "path": scene_sfx_path,
                "volume": max(0.0, min(1.0, scene_sfx_vol)),
                "max_duration_sec": _max_dur(scene_abs_start + scene_sfx_offset),
            })

    # "삐 소리" 씬 단위 자동 효과 — 마지막 활성 TTS segment 끝에 이어붙임.
    # 비프 시작 시각 계산은 순수 함수(compute_beep_start_sec)에 위임하고,
    # 비프음 WAV 는 ffmpeg sine 으로 생성해 기존 SFX 트랙 경로로 믹싱한다.
    if getattr(scene, "beep_on_narration_end", False):
        from .beep_effect import (
            compute_beep_start_sec as _compute_beep_start,
            ensure_beep_wav as _ensure_beep_wav,
            DEFAULT_BEEP_DURATION_SEC as _BEEP_DUR,
            DEFAULT_BEEP_FREQ_HZ as _BEEP_FREQ,
        )
        # 비프 길이만큼 앞당겨 시작 → 나레이션 끝과 비프 끝이 함께 떨어진다.
        beep_start = _compute_beep_start(scene, narr_base, _BEEP_DUR)
        if beep_start is not None:
            beep_wav = _ensure_beep_wav(
                Path(beep_dir) / f"_beep_{_BEEP_FREQ}_{int(_BEEP_DUR * 1000)}ms.wav",
                freq_hz=_BEEP_FREQ,
                duration_sec=_BEEP_DUR,
            )
            if beep_wav is not None:
                beep_vol = float(getattr(scene, "beep_volume", 0.7) or 0.7)
                entries.append({
                    "abs_start_sec": beep_start,
                    "path": str(beep_wav),
                    "volume": max(0.0, min(1.0, beep_vol)),
                    # 비프는 나레이션 끝에 겹쳐 나므로 TTS 더킹 제외
                    # (더킹하면 정작 가려야 할 구간에서 비프가 작아진다).
                    "no_duck": True,
                    # 이 구간의 나레이션을 음소거해 실제로 "가려지게" 한다.
                    # 볼륨만으로는 말소리가 그대로 남아 검열음이 되지 않는다.
                    "beep_mute": True,
                    "duration_sec": _BEEP_DUR,
                })
    return entries
