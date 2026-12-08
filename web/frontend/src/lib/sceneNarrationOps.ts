/**
 * 씬 나레이션 편집 공용 동작 — 데스크톱 편집기(Editor.tsx)와 모바일 검토 모드(MobileReviewView)가
 * 같은 경로로 나레이션 저장 / 씬 TTS 재생성 / 영상 속도 자동 맞춤을 하도록 모아 둔 모듈(#432).
 *
 * ⚠ 여기 있는 함수의 동작을 바꾸면 데스크톱 씬 카드(대본 textarea · ♪/↻ · ⏱ 버튼)도 같이 바뀐다.
 */
import { useStore } from "../store";
import { ui } from "../store/ui";
import { api, patchScene, generateTts, getProject } from "../api/client";
import { invalidate as invalidatePrefetch } from "./prefetchStore";
import {
  computeAutoFootageSpeed,
  getSceneTtsDuration,
  getSceneRawFootageDuration,
  AUTO_SPEED_MARGIN_SEC,
  rescaleSceneOverlayTimingsForSpeed,
} from "./project";
import { getSceneSpeedSpec, speedOutputDuration } from "./speedRamp";
import type { SceneCard, FootageItem } from "../types";

/** 씬의 서버 preview-cache 를 삭제하면서 이어보기 프리페치분도 함께 무효화한다.
 *
 *  ⚠ 씬 편집 경로는 반드시 이 함수를 쓸 것. `api.delete` 를 직접 호출하면 서버 캐시만 지워지고
 *  브라우저에 미리 받아 둔 낡은 mp4 blob 이 남아, 이어보기 중 수정 전 영상이 재생되는
 *  회귀가 생긴다(적응형 프리페치 도입 시 신설한 불변식). */
export function invalidateScenePreview(projectId: string, sceneId: number): Promise<unknown> {
  invalidatePrefetch(projectId, sceneId);
  return api.delete(`/api/projects/${projectId}/scenes/${sceneId}/preview-cache`).catch(() => {});
}

/** 씬 한 개를 **IndexedDB 에만** 반영한다(네트워크 호출 없음).
 *
 *  ⚠ `lib/project.ts` 의 `updateScene` 을 쓰면 안 되는 자리에 쓴다.
 *  그 함수는 이름과 달리 로컬 전용이 아니다:
 *      getProject(서버 GET, 프로젝트 전체)
 *        → updateProject(또 getProject → pushProjectState = PUT /register)
 *  #413 에서 `getProject` 가 "서버 우선" 으로 바뀌며 로컬 함수가 아니게 됐는데, 호출부들은
 *  여전히 "로컬 저장" 으로 알고 쓰고 있었다. 그 결과 대본을 고칠 때마다 프로젝트 전체(80KB)를
 *  두 번 읽고 씬 전체를 되쓰는 요청이 나가, 타이핑이 멈추고 register 가 폭주했다.
 *
 *  서버 반영은 각 호출부가 이미 `patchScene`(해당 씬만 PATCH)으로 하고 있으므로,
 *  여기서는 오프라인 폴백용 로컬 캐시만 갱신하면 된다. */
export async function localUpdateScene(
  projectId: string,
  sceneId: number,
  patch: Record<string, unknown>,
): Promise<void> {
  try {
    const { dbGetProject, dbSaveProject } = await import("./db");
    const p = await dbGetProject(projectId);
    if (!p) return;  // 로컬 캐시가 아직 없으면 스킵(서버가 진실이므로 무해).
    const scenes = p.scenes.map((s) =>
      s.scene_id === sceneId ? { ...s, ...patch } : s
    );
    await dbSaveProject({ ...p, scenes });
  } catch {
    /* 로컬 캐시 갱신 실패는 무시 — 서버에는 patchScene 으로 이미 반영된다. */
  }
}

/** 나레이션 텍스트를 서버에 저장(patchScene)하고 로컬 캐시·narration_rev 를 맞춘다.
 *
 *  #stale-write — 서버가 돌려준 narration_rev 를 로컬에도 반영한다.
 *  이걸 안 하면 로컬 사본이 낡은 rev 를 계속 들고 있어, 주기적 전체 push 가
 *  "옛 리비전 + 새 텍스트" 로 서버에 거부당해 편집이 반영되지 않는다.
 *  서버는 narration_text 가 바뀌면 seg_0 텍스트도 함께 동기화한다(#406).
 *
 *  반환: 서버 저장 성공 여부. 실패해도 로컬에는 남겨 둔다(오프라인 편집 보호). */
export function persistSceneNarration(projectId: string, sceneId: number, text: string): Promise<boolean> {
  return patchScene(projectId, sceneId, { narration_text: text })
    .then((updated: any) => {
      const rev = updated?.narration_rev;
      // 로컬 캐시(IndexedDB)에도 최종 텍스트 + rev 를 한 번에 기록.
      const patch: Record<string, unknown> = { narration_text: text };
      if (typeof rev === "number") {
        patch.narration_rev = rev;
        useStore.getState().updateScene(sceneId, { narration_rev: rev } as any);
      }
      // 로컬 캐시만 갱신 — 서버는 바로 위 patchScene 이 이미 반영했다.
      void localUpdateScene(projectId, sceneId, patch);
      return true;
    })
    .catch(() => {
      void localUpdateScene(projectId, sceneId, { narration_text: text });
      return false;
    });
}

/** 세그먼트 또는 레거시 narration_text 중 하나라도 텍스트가 있으면 TTS 대상. */
export function sceneHasNarrationText(scene: SceneCard | null | undefined): boolean {
  return (
    (scene?.narration_segments || []).some((seg) => seg.text?.trim()) ||
    !!scene?.narration_text?.trim()
  );
}

/** 씬 하나의 TTS 재생성을 시작한다 — 서버 경로("서버가 진실의 원천").
 *  generateTts(force=true) 단일 씬 대상 → 서버가 서버 state 의 텍스트로 재합성한다.
 *  반환: task_id(진행/완료는 호출부가 useWs 로 구독). 대상 아님·시작 실패면 null. */
export async function startSceneTtsRegen(
  projectId: string,
  scene: SceneCard | null | undefined,
): Promise<string | null> {
  if (!scene || !sceneHasNarrationText(scene)) return null;
  const sceneId = scene.scene_id;
  const { updateSceneTts } = useStore.getState();
  updateSceneTts(sceneId, { audio_url: "", duration_sec: 0, status: "generating", synced: false });
  // 미리보기 캐시 무효화 — TTS 길이가 바뀌면 영상 길이도 다시 맞춰야 함.
  await invalidateScenePreview(projectId, sceneId);
  try {
    // voice_name 미전달 → 서버가 프로젝트 tts_voice 기본 + 세그먼트별 개별 voice 존중.
    return await generateTts(projectId, [sceneId], true);
  } catch (e: unknown) {
    updateSceneTts(sceneId, { audio_url: "", duration_sec: 0, status: "error", synced: false });
    ui.error(`TTS 생성 실패: ${(e as Error).message}`);
    return null;
  }
}

/** 서버에서 씬 하나의 최신 TTS 메타(narration_segments · tts)를 다시 읽어 store·로컬 캐시에 반영한다.
 *  반환: 병합된 최신 씬(서버에 씬이 없거나 조회 실패면 null). */
export async function refreshSceneTtsFromServer(projectId: string, sceneId: number): Promise<SceneCard | null> {
  try {
    const p = await getProject(projectId);
    const fresh = (p.scenes ?? []).find((s) => s.scene_id === sceneId);
    if (!fresh) return null;
    const patch: Partial<SceneCard> = { narration_segments: fresh.narration_segments, tts: fresh.tts };
    useStore.getState().updateScene(sceneId, patch);
    void localUpdateScene(projectId, sceneId, patch as Record<string, unknown>);
    return useStore.getState().project?.scenes.find((s) => s.scene_id === sceneId) ?? null;
  } catch {
    return null;
  }
}

/** 씬 하나 영상속도 자동 맞춤 판정 결과. */
export type SceneAutoFitPlan =
  | { kind: "skip"; level: "info" | "error"; message: string }
  | { kind: "apply"; oldSpeed: number; speed: number; patch: Partial<SceneCard> };

/** 씬 하나만 영상 재생속도를 TTS 길이에 자동으로 맞추는 계획을 세운다(순수 함수).
 *  일괄 자동 맞춤과 같은 computeAutoFootageSpeed 규칙("느리게만")을 쓴다. */
export function planSceneAutoFit(
  scene: SceneCard,
  footageItems: ReadonlyArray<FootageItem> | ReadonlyMap<string, FootageItem>,
): SceneAutoFitPlan {
  const speed = computeAutoFootageSpeed(scene, footageItems);
  if (speed === null) {
    // null 사유가 둘이라 구분해서 안내한다 — "이미 충분히 김"은 정상이므로 error 가 아니다.
    const ttsDur = getSceneTtsDuration(scene);
    const rawDur = getSceneRawFootageDuration(scene, footageItems);
    // 판정과 같은 기준(현재 배속 적용 후 재생 길이)으로 안내한다.
    const playDur = rawDur !== null ? speedOutputDuration(rawDur, getSceneSpeedSpec(scene)) : null;
    if (ttsDur > 0 && playDur !== null && playDur >= ttsDur + AUTO_SPEED_MARGIN_SEC) {
      return {
        kind: "skip",
        level: "info",
        message: `영상이 이미 나레이션보다 깁니다 (영상 ${playDur.toFixed(1)}초 / 나레이션 ${ttsDur.toFixed(1)}초). 그대로 둡니다.`,
      };
    }
    return { kind: "skip", level: "error", message: "이 씬은 자동 맞춤 대상이 아닙니다. TTS와 영상(clip)이 모두 있어야 합니다." };
  }
  const oldSpeed = scene.footage_speed ?? 1.0;
  if (oldSpeed === speed) {
    return { kind: "skip", level: "info", message: `이미 맞춰져 있습니다 (${speed.toFixed(2)}배).` };
  }
  // footage_speed 변경 시 오버레이 출력 타임라인도 함께 재조정(씬 밖 밀림 방지).
  const rescaled = rescaleSceneOverlayTimingsForSpeed(
    scene, { footage_speed: speed }, getSceneRawFootageDuration(scene, footageItems),
  );
  const patch: Partial<SceneCard> = {
    footage_speed: speed,
    text_overlays: rescaled.text_overlays,
    shape_overlays: rescaled.shape_overlays,
    graphic_overlays: rescaled.graphic_overlays,
    image_overlays: rescaled.image_overlays,
    mosaic_overlays: rescaled.mosaic_overlays,
  };
  return { kind: "apply", oldSpeed, speed, patch };
}

/** planSceneAutoFit 의 patch 를 store → 로컬 캐시 → 서버(patchScene) 순으로 반영한다. */
export async function applySceneAutoFitPatch(
  projectId: string,
  sceneId: number,
  patch: Partial<SceneCard>,
): Promise<void> {
  useStore.getState().updateScene(sceneId, patch);
  await localUpdateScene(projectId, sceneId, patch as Record<string, unknown>);
  await patchScene(projectId, sceneId, patch).catch(() => {});
}

/** 서버 footage 목록(영상 원본 길이 조회용). 실패하면 빈 배열. */
export function fetchServerFootage(projectId: string): Promise<FootageItem[]> {
  return api
    .get<FootageItem[]>(`/api/projects/${projectId}/footage`)
    .then((r) => r.data)
    .catch(() => [] as FootageItem[]);
}
