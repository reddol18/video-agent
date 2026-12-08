/**
 * MobileReviewView — 모바일(폭 768px 이하) 전용 "검토 모드" 화면.
 *
 * 모바일에서 하는 일은 하나로 정해져 있다: 씬을 하나씩 넘기며 → 미리보기를 확인하고 →
 * 편집 지시(코멘트)를 남긴다. 본격 편집(효과·텍스트·SFX·BGM·렌더)은 데스크톱 전용
 * (나레이션 수정·씬 TTS·자동 시간 맞춤만 예외 — 아래 #432 참고).
 *
 * 상태·API 는 데스크톱 편집기와 같은 것을 쓴다.
 *  - 선택 씬: zustand store 의 selectedSceneId / selectScene
 *  - 씬 미리보기: getScenePreview (서버 ffmpeg mp4). 다음 씬 1개만 prefetchStore 로 미리 받는다.
 *  - 편집 지시: SceneCommentEditor(모바일 배치 옵션) — 코멘트 API·이미지 첨부 흐름 그대로.
 *  - 서버의 바깥 변경 반영: 상위(Editor)가 넘겨 준 syncFromServer 로 주기 동기화.
 *
 * 미리보기는 데스크톱 미리보기 경로의 register/patchScene/footage 업로드 왕복 없이 서버에 있는 상태
 * 그대로 요청한다.
 *
 * 예외(#432): 나레이션을 길게 누르면 수정 다이얼로그가 열려 나레이션 저장 / TTS 다시 만들기 /
 * 자동 시간 맞춤 / 한 번에 하기를 할 수 있다. 이 세 동작은 데스크톱 씬 카드와 같은 공용 함수
 * (lib/sceneNarrationOps.ts)로 서버에 씬 단위(patchScene · generateTts)로만 반영한다.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "../store";
import { ui } from "../store/ui";
import type { SceneCard, SceneComment } from "../types";
import { getScenePreview, renderOutputUrl } from "../api/client";
import { useWs } from "../hooks/useWs";
import {
  invalidateScenePreview,
  persistSceneNarration,
  sceneHasNarrationText,
  startSceneTtsRegen,
  refreshSceneTtsFromServer,
  planSceneAutoFit,
  applySceneAutoFitPatch,
  fetchServerFootage,
} from "../lib/sceneNarrationOps";
import MobileNarrationEditDialog from "./MobileNarrationEditDialog";
import {
  take as takePrefetched,
  start as startPrefetch,
  has as hasPrefetch,
  retainOnly as retainPrefetch,
  clearAll as clearAllPrefetch,
} from "../lib/prefetchStore";
import SceneCommentEditor, { type MobileCommentOptions } from "./SceneCommentEditor";
import ServerFootageThumbnail from "./ServerFootageThumbnail";

interface Props {
  projectId: string;
  onBack?: () => void;
  /** "데스크톱 화면으로 보기" — 폭 분기를 무시하고 데스크톱 편집기로 강제 전환. */
  onSwitchToDesktop: () => void;
  /** 서버의 바깥 변경(에이전트 처리 결과 등)을 store 로 가져온다. 데스크톱과 같은 함수. */
  syncFromServer: (projectId: string) => Promise<unknown>;
  /** 코멘트가 서버에 반영된 뒤 로컬 상태(store + 로컬 캐시)를 맞춘다. 데스크톱과 같은 경로. */
  onCommentsChange: (sceneId: number, comments: SceneComment[]) => void;
}

const LAST_SCENE_KEY = (pid: string) => `mobile_review_last_scene:${pid}`;
const AUTO_NEXT_KEY = "mobile_review_auto_next";
// 미리보기 화질 — 기본은 저용량("low", 긴 변 640px). 고화질은 데스크톱과 같은 결과물.
const QUALITY_KEY = "mobile_review_preview_quality";
type PreviewQuality = "low" | "high";
function readQuality(): PreviewQuality {
  try { return localStorage.getItem(QUALITY_KEY) === "high" ? "high" : "low"; } catch { return "low"; }
}
const SWIPE_MIN_PX = 50;
const STRIP_BLOCK_MIN_PX = 8;
// 나레이션 길게 누르기(#432) — 이 시간 이상 누르면 수정 다이얼로그, 짧게 누르면 기존 펼치기/접기.
const LONG_PRESS_MS = 500;
// 누른 채 이만큼 움직이면(스크롤) 길게 누르기를 취소한다.
const LONG_PRESS_MOVE_PX = 10;

function readLastScene(pid: string): number | null {
  try {
    const raw = localStorage.getItem(LAST_SCENE_KEY(pid));
    const n = raw == null ? NaN : parseInt(raw, 10);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

function writeLastScene(pid: string, sceneId: number) {
  try { localStorage.setItem(LAST_SCENE_KEY(pid), String(sceneId)); } catch { /* ignore */ }
}

/** 초 → "m:ss" */
function fmtClock(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const s = Math.floor(sec);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function openCommentCount(s: SceneCard): number {
  return (s.comments ?? []).filter((c) => c.status === "open").length;
}

function footageFilename(s: SceneCard): string | null {
  const f = s.footage as unknown as Record<string, unknown> | null;
  if (!f) return null;
  if (typeof f.file === "string" && f.file) return f.file;
  if (typeof f.image === "string" && f.image) return f.image;
  return null;
}

export default function MobileReviewView({
  projectId,
  onBack,
  onSwitchToDesktop,
  syncFromServer,
  onCommentsChange,
}: Props) {
  const project = useStore((s) => s.project);
  const selectedSceneId = useStore((s) => s.selectedSceneId);
  const selectScene = useStore((s) => s.selectScene);
  const sceneCutDurations = useStore((s) => s.sceneCutDurations);
  const updateScene = useStore((s) => s.updateScene);
  const updateSceneTts = useStore((s) => s.updateSceneTts);

  const scenes = useMemo(
    () =>
      (project?.project_id === projectId ? project.scenes : [])
        .slice()
        .sort((a, b) => a.scene_id - b.scene_id),
    [project, projectId],
  );
  const curIdx = scenes.findIndex((s) => s.scene_id === selectedSceneId);
  const scene = curIdx >= 0 ? scenes[curIdx] : null;
  const sceneId = scene?.scene_id ?? null;

  const outW = project?.output_width ?? 1920;
  const outH = project?.output_height ?? 1080;

  // 브라우저 기본 body 여백(8px)이 검토 화면 둘레에 흰 테두리로 보이므로, 이 화면에 있는 동안만 없앤다.
  useEffect(() => {
    const prev = document.body.style.margin;
    document.body.style.margin = "0";
    return () => { document.body.style.margin = prev; };
  }, []);

  // ── 씬 선택 복원 — 마지막으로 본 씬부터 ──────────────────────────────
  const restoredRef = useRef(false);
  useEffect(() => {
    if (!scenes.length) return;
    if (!restoredRef.current) {
      restoredRef.current = true;
      const saved = readLastScene(projectId);
      if (saved != null && scenes.some((s) => s.scene_id === saved)) {
        if (saved !== selectedSceneId) selectScene(saved);
        return;
      }
    }
    if (!scenes.some((s) => s.scene_id === selectedSceneId)) {
      selectScene(scenes[0].scene_id);
    }
  }, [scenes, selectedSceneId, projectId, selectScene]);

  useEffect(() => {
    if (sceneId != null) writeLastScene(projectId, sceneId);
  }, [projectId, sceneId]);

  const goTo = useCallback(
    (idx: number) => {
      if (idx < 0 || idx >= scenes.length) return;
      selectScene(scenes[idx].scene_id);
    },
    [scenes, selectScene],
  );

  // ── 서버의 바깥 변경 반영(데스크톱과 같은 주기·같은 함수) ─────────────
  useEffect(() => {
    let stopped = false;
    let busy = false;
    const tick = async () => {
      if (stopped || busy || document.visibilityState !== "visible") return;
      busy = true;
      try { await syncFromServer(projectId); } catch { /* ignore */ } finally { busy = false; }
    };
    void tick();
    const timer = window.setInterval(tick, 5000);
    const onVisible = () => { if (document.visibilityState === "visible") void tick(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [projectId, syncFromServer]);

  // ── 씬 미리보기 ───────────────────────────────────────────────────────
  const videoRef = useRef<HTMLVideoElement>(null);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [previewState, setPreviewState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  // 미리보기가 준비된 씬 — 씬을 넘긴 직후 첫 렌더에서 previewState 가 이전 씬의 "ready" 로 남아
  // 선요청이 현재 씬 요청과 동시에 나가는 것을 막기 위해 씬 ID 로 게이트한다.
  //   화질 전환 때도 같은 경쟁이 생기므로 "씬:화질" 조합으로 기록한다.
  const [readyKey, setReadyKey] = useState<string | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [quality, setQuality] = useState<PreviewQuality>(() => readQuality());
  // 화질을 바꾸면 다른 화질로 받아 둔 선요청은 버린다(같은 씬 키라 섞이면 엉뚱한 화질이 나온다).
  const changeQuality = (q: PreviewQuality) => {
    if (q === quality) return;
    try { localStorage.setItem(QUALITY_KEY, q); } catch { /* ignore */ }
    clearAllPrefetch(projectId);
    setQuality(q);
  };

  useEffect(() => {
    if (sceneId == null) return;
    let cancelled = false;
    let ownedUrl: string | null = null;
    const ac = new AbortController();
    setVideoUrl(null);
    setReadyKey(null);
    setPreviewState("loading");
    setPreviewError(null);
    // 지금 씬 외의 선요청은 정리(건너뛴 씬의 요청이 남지 않도록).
    retainPrefetch(projectId, new Set([sceneId]));

    const adopt = (url: string) => {
      if (cancelled) {
        URL.revokeObjectURL(url);
        return;
      }
      ownedUrl = url;
      setVideoUrl(url);
      setPreviewState("ready");
      setReadyKey(`${sceneId}:${quality}`);
    };

    (async () => {
      // 선요청이 끝났으면 바로 쓰고, 진행 중이면 그 결과를 기다린다(같은 씬 중복 요청 방지).
      while (!cancelled && hasPrefetch(projectId, sceneId)) {
        const pre = takePrefetched(projectId, sceneId);
        if (pre) {
          adopt(pre);
          return;
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      if (cancelled) return;
      try {
        const blob = await getScenePreview(projectId, sceneId, ac.signal, quality);
        adopt(URL.createObjectURL(blob));
      } catch (e) {
        if (cancelled) return;
        setPreviewState("error");
        setPreviewError((e as Error)?.message || "미리보기 생성 실패");
      }
    })();

    return () => {
      cancelled = true;
      ac.abort();
      if (ownedUrl) URL.revokeObjectURL(ownedUrl);
    };
  }, [projectId, sceneId, reloadTick, quality]);

  // 다음 씬 미리보기 1개만 미리 받기 — 현재 씬이 준비된 뒤에 시작(현재 씬 요청과 경쟁하지 않게).
  //   실패는 prefetchStore 가 조용히 삼킨다.
  const nextSceneId = curIdx >= 0 && curIdx + 1 < scenes.length ? scenes[curIdx + 1].scene_id : null;
  useEffect(() => {
    if (sceneId == null || readyKey !== `${sceneId}:${quality}` || nextSceneId == null) return;
    retainPrefetch(projectId, new Set([nextSceneId]));
    if (hasPrefetch(projectId, nextSceneId)) return;
    startPrefetch(projectId, nextSceneId, (signal) => getScenePreview(projectId, nextSceneId, signal, quality));
  }, [readyKey, sceneId, nextSceneId, projectId, quality]);

  // 화면을 떠나면 남은 선요청 blob 전량 해제.
  useEffect(() => () => clearAllPrefetch(projectId), [projectId]);

  // ── 재생 상태 ─────────────────────────────────────────────────────────
  const [playing, setPlaying] = useState(false);
  const [curTime, setCurTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [mutedByPolicy, setMutedByPolicy] = useState(false);
  const [autoNext, setAutoNext] = useState<boolean>(() => {
    try { return localStorage.getItem(AUTO_NEXT_KEY) === "1"; } catch { return false; }
  });

  // 새 미리보기가 준비되면 자동 재생. 소리 재생이 막히면 음소거로 재생하고 "탭하여 소리 켜기" 안내.
  useEffect(() => {
    const v = videoRef.current;
    if (!v || !videoUrl) return;
    setCurTime(0);
    try { v.currentTime = 0; } catch { /* ignore */ }
    const p = v.play();
    if (p && typeof p.catch === "function") {
      p.catch(() => {
        if (v.muted) return;
        v.muted = true;
        setMutedByPolicy(true);
        v.play().catch(() => { /* 첫 재생은 탭이 필요할 수 있다 */ });
      });
    }
  }, [videoUrl]);

  const togglePlay = () => {
    const v = videoRef.current;
    if (!v || !videoUrl) return;
    if (mutedByPolicy) {
      v.muted = false;
      setMutedByPolicy(false);
      v.play().catch(() => { /* ignore */ });
      return;
    }
    if (v.paused) v.play().catch(() => { /* ignore */ });
    else v.pause();
  };

  const handleEnded = () => {
    setPlaying(false);
    if (autoNext && curIdx >= 0 && curIdx + 1 < scenes.length) goTo(curIdx + 1);
  };

  // 스와이프로 이전/다음 씬. 스와이프 직후의 click(탭=재생/정지)은 무시.
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const suppressClickRef = useRef(false);
  const onTouchStart = (e: React.TouchEvent) => {
    const t = e.touches[0];
    touchStartRef.current = t ? { x: t.clientX, y: t.clientY } : null;
  };
  const onTouchEnd = (e: React.TouchEvent) => {
    const start = touchStartRef.current;
    touchStartRef.current = null;
    const t = e.changedTouches[0];
    if (!start || !t) return;
    const dx = t.clientX - start.x;
    const dy = t.clientY - start.y;
    if (Math.abs(dx) >= SWIPE_MIN_PX && Math.abs(dx) > Math.abs(dy) * 1.5) {
      suppressClickRef.current = true;
      window.setTimeout(() => { suppressClickRef.current = false; }, 400);
      if (dx < 0) goTo(curIdx + 1);
      else goTo(curIdx - 1);
    }
  };
  const onPreviewClick = () => {
    if (suppressClickRef.current) return;
    togglePlay();
  };

  // ── 편집 지시 입력창 연결(⏱ · 📷) ─────────────────────────────────────
  const getCurrentTimeSec = useCallback((): number | null => {
    const v = videoRef.current;
    if (!v || !videoUrl) return null;
    return v.currentTime;
  }, [videoUrl]);

  const captureFrame = useCallback(async (): Promise<Blob | null> => {
    const v = videoRef.current;
    if (!v || !v.videoWidth || !v.videoHeight) return null;
    try {
      const canvas = document.createElement("canvas");
      canvas.width = v.videoWidth;
      canvas.height = v.videoHeight;
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;
      ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
      return await new Promise<Blob | null>((resolve) => canvas.toBlob((b) => resolve(b), "image/jpeg", 0.9));
    } catch {
      return null;
    }
  }, []);

  // 키보드가 올라오면 visualViewport 가 줄어든다 — 그만큼 하단 입력창을 띄운다.
  const [bottomInset, setBottomInset] = useState(0);
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const update = () => {
      setBottomInset(Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop)));
    };
    update();
    vv.addEventListener("resize", update);
    vv.addEventListener("scroll", update);
    return () => {
      vv.removeEventListener("resize", update);
      vv.removeEventListener("scroll", update);
    };
  }, []);
  const [inputBarHeight, setInputBarHeight] = useState(64);

  const mobileCommentOptions: MobileCommentOptions = useMemo(
    () => ({
      getCurrentTimeSec,
      captureFrame,
      bottomInset,
      onInputBarHeightChange: setInputBarHeight,
    }),
    [getCurrentTimeSec, captureFrame, bottomInset],
  );

  // ── 씬 띠 — 현재 씬이 항상 보이도록 자동 스크롤 ──────────────────────
  const stripRef = useRef<HTMLDivElement>(null);
  const stripItemRefs = useRef<Map<number, HTMLButtonElement>>(new Map());
  useEffect(() => {
    if (sceneId == null) return;
    const box = stripRef.current;
    const el = stripItemRefs.current.get(sceneId);
    if (!box || !el) return;
    const left = el.offsetLeft - box.offsetLeft;
    const target = left - box.clientWidth / 2 + el.offsetWidth / 2;
    box.scrollTo({ left: Math.max(0, target), behavior: "smooth" });
  }, [sceneId, scenes.length]);

  // ── 메뉴 · 씬 목록 시트 · 렌더 결과 보기 ──────────────────────────────
  const [menuOpen, setMenuOpen] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [renderViewUrl, setRenderViewUrl] = useState<string | null>(null);
  const [narrationExpanded, setNarrationExpanded] = useState(false);
  useEffect(() => { setNarrationExpanded(false); }, [sceneId]);

  const openRenderResult = async () => {
    setMenuOpen(false);
    try {
      const res = await fetch(`/api/projects/${projectId}/render/output-info`);
      const info = res.ok ? await res.json() : null;
      if (!info?.has_final_mp4) {
        ui.info("아직 렌더된 결과 영상이 없습니다");
        return;
      }
      videoRef.current?.pause();
      setRenderViewUrl(renderOutputUrl(projectId, info.mtime || undefined));
    } catch {
      ui.error("렌더 결과를 확인하지 못했습니다");
    }
  };

  const sheetCurrentRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!sheetOpen) return;
    requestAnimationFrame(() => sheetCurrentRef.current?.scrollIntoView({ block: "center" }));
  }, [sheetOpen]);

  // ── 나레이션 수정(#432) ───────────────────────────────────────────────
  //   길게 누르기 → 다이얼로그 → 저장 / TTS 다시 만들기 / 자동 시간 맞춤 / 한 번에 하기.
  //   서버 반영·판정 규칙은 데스크톱 씬 카드와 같은 공용 함수(lib/sceneNarrationOps.ts)를 쓴다.
  const [editSceneId, setEditSceneId] = useState<number | null>(null);
  const [narrBusy, setNarrBusy] = useState(false);
  const [narrStatus, setNarrStatus] = useState<string | null>(null);
  const narrBusyRef = useRef(false);
  // 진행 중인 씬 TTS 재생성. all=true 면 끝난 뒤 자동 시간 맞춤까지 이어서 한다("한 번에 하기").
  const [ttsTask, setTtsTask] = useState<{ taskId: string; sceneId: number; all: boolean } | null>(null);
  const [ttsProgress, setTtsProgress] = useState<string | null>(null);
  const ttsTaskRef = useRef(ttsTask);
  ttsTaskRef.current = ttsTask;
  const ttsResultRef = useRef<{ completed: boolean; failed: boolean; error: string | null }>({
    completed: false,
    failed: false,
    error: null,
  });
  // 비동기 작업이 끝났을 때 "지금 보고 있는 씬"인지 판정용(다른 씬으로 넘겼으면 미리보기 재요청 생략).
  const sceneIdRef = useRef<number | null>(sceneId);
  sceneIdRef.current = sceneId;

  const findScene = (id: number): SceneCard | undefined =>
    useStore.getState().project?.scenes.find((x) => x.scene_id === id);

  /** 서버 미리보기 캐시·선요청을 버리고, 지금 보고 있는 씬이면 미리보기를 다시 요청한다. */
  const refreshScenePreview = async (id: number) => {
    await invalidateScenePreview(projectId, id);
    if (sceneIdRef.current === id) setReloadTick((t) => t + 1);
  };

  /** 텍스트가 바뀌었으면 store 반영 + 서버 저장(데스크톱 대본 입력과 같은 경로). 실패면 false. */
  const saveNarration = async (id: number, text: string): Promise<boolean> => {
    const sc = findScene(id);
    if (!sc) return false;
    if (text === (sc.narration_text ?? "")) return true;
    updateScene(id, { narration_text: text });
    if (sc.tts) updateSceneTts(id, { ...sc.tts, synced: false });
    const ok = await persistSceneNarration(projectId, id, text);
    if (!ok) ui.error("나레이션을 서버에 저장하지 못했습니다. 연결을 확인하고 다시 시도해 주세요.");
    return ok;
  };

  /** 씬 하나 영상 속도를 TTS 길이에 맞춘다(데스크톱 ⏱ 과 같은 판정). 바꿨으면 true. */
  const autoFitScene = async (id: number): Promise<boolean> => {
    const sc = findScene(id);
    if (!sc) return false;
    const footage = await fetchServerFootage(projectId);
    const plan = planSceneAutoFit(sc, footage);
    if (plan.kind === "skip") {
      if (plan.level === "info") ui.info(plan.message);
      else ui.error(plan.message);
      return false;
    }
    await applySceneAutoFitPatch(projectId, id, plan.patch);
    ui.success(`영상 속도를 ${plan.oldSpeed.toFixed(2)}→${plan.speed.toFixed(2)}배로 맞췄습니다`);
    return true;
  };

  /** 다이얼로그 버튼 작업 하나를 잠금 상태로 실행(중복 실행 방지). */
  const runNarrOp = async (status: string, fn: () => Promise<void>) => {
    if (narrBusyRef.current || ttsTaskRef.current) return;
    narrBusyRef.current = true;
    setNarrBusy(true);
    setNarrStatus(status);
    try {
      await fn();
    } finally {
      narrBusyRef.current = false;
      setNarrBusy(false);
      setNarrStatus(null);
    }
  };

  /** 저장(바뀐 경우) 후 씬 TTS 재생성 시작. 진행·완료는 아래 useWs 가 이어받는다. */
  const startTts = async (id: number, text: string, all: boolean) => {
    if (!(await saveNarration(id, text))) return;
    const sc = findScene(id);
    if (!sceneHasNarrationText(sc)) {
      ui.error("나레이션이 비어 있어 TTS를 만들 수 없습니다.");
      return;
    }
    const taskId = await startSceneTtsRegen(projectId, sc);
    if (!taskId) return; // 실패 안내는 공용 함수가 띄운다.
    ttsResultRef.current = { completed: false, failed: false, error: null };
    setTtsProgress(null);
    setTtsTask({ taskId, sceneId: id, all });
    setEditSceneId(null);
    ui.info(
      all
        ? "TTS를 만드는 중입니다. 끝나면 시간을 맞추고 미리보기를 새로 만듭니다."
        : "TTS를 만드는 중입니다. 끝나면 미리보기를 새로 만듭니다.",
    );
  };

  /** TTS task 종료(완료·실패·연결 끊김 공통) — 최신 TTS 메타 반영 → (한 번에 하기면) 시간 맞춤 → 미리보기. */
  const finishTts = async () => {
    const task = ttsTaskRef.current;
    if (!task) return;
    const result = { ...ttsResultRef.current };
    ttsTaskRef.current = null;
    setTtsTask(null);
    setTtsProgress(null);
    narrBusyRef.current = true;
    setNarrBusy(true);
    try {
      await refreshSceneTtsFromServer(projectId, task.sceneId);
      if (result.failed) {
        ui.error(`TTS 생성 실패${result.error ? `: ${result.error}` : ""}`);
        return;
      }
      if (!result.completed) {
        ui.info("TTS 진행 상황 연결이 끊겼습니다. 잠시 뒤 결과를 확인해 주세요.");
        return;
      }
      ui.success("TTS를 다시 만들었습니다");
      if (task.all && findScene(task.sceneId)?.footage?.type === "clip") {
        await autoFitScene(task.sceneId);
      }
      await refreshScenePreview(task.sceneId);
    } finally {
      narrBusyRef.current = false;
      setNarrBusy(false);
    }
  };

  useWs(
    ttsTask?.taskId ?? null,
    (msg) => {
      const m = msg as any;
      if (msg.type === "progress") {
        setTtsProgress(m.message || null);
      } else if (msg.type === "complete") {
        ttsResultRef.current.completed = true;
        if ((m.summary?.failed ?? 0) > 0) ttsResultRef.current.failed = true;
      } else if (msg.type === "error") {
        ttsResultRef.current.failed = true;
        ttsResultRef.current.error = m.message ?? null;
      }
    },
    () => { void finishTts(); },
  );

  const handleDialogSave = (text: string) => {
    const id = editSceneId;
    if (id == null) return;
    void runNarrOp("저장하는 중…", async () => {
      if (!(await saveNarration(id, text))) return;
      ui.success("나레이션을 저장했습니다");
      setEditSceneId(null);
      await refreshScenePreview(id);
    });
  };

  const handleDialogRegenTts = (text: string) => {
    const id = editSceneId;
    if (id == null) return;
    void runNarrOp("TTS 요청하는 중…", () => startTts(id, text, false));
  };

  const handleDialogAutoFit = (text: string) => {
    const id = editSceneId;
    if (id == null) return;
    void runNarrOp("시간 맞추는 중…", async () => {
      if (!(await saveNarration(id, text))) return;
      if (await autoFitScene(id)) {
        setEditSceneId(null);
        await refreshScenePreview(id);
      }
    });
  };

  const handleDialogAll = (text: string) => {
    const id = editSceneId;
    if (id == null) return;
    void runNarrOp("저장하고 TTS 요청하는 중…", () => startTts(id, text, true));
  };

  // 길게 누르기 판정 — 짧게 누르면 click 이 펼치기/접기를 그대로 처리한다.
  const longPressTimerRef = useRef<number | null>(null);
  const longPressFiredRef = useRef(false);
  const pressStartRef = useRef<{ x: number; y: number } | null>(null);
  const cancelLongPress = () => {
    if (longPressTimerRef.current != null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    pressStartRef.current = null;
  };
  useEffect(() => () => {
    if (longPressTimerRef.current != null) window.clearTimeout(longPressTimerRef.current);
  }, []);
  useEffect(() => { cancelLongPress(); }, [sceneId]);

  const onNarrationPointerDown = (e: React.PointerEvent) => {
    if (sceneId == null) return;
    const id = sceneId;
    longPressFiredRef.current = false;
    cancelLongPress();
    pressStartRef.current = { x: e.clientX, y: e.clientY };
    longPressTimerRef.current = window.setTimeout(() => {
      longPressTimerRef.current = null;
      pressStartRef.current = null;
      longPressFiredRef.current = true;
      try { navigator.vibrate?.(15); } catch { /* ignore */ }
      setEditSceneId(id);
    }, LONG_PRESS_MS);
  };
  const onNarrationPointerMove = (e: React.PointerEvent) => {
    const st = pressStartRef.current;
    if (!st) return;
    if (Math.hypot(e.clientX - st.x, e.clientY - st.y) > LONG_PRESS_MOVE_PX) cancelLongPress();
  };
  const onNarrationClick = () => {
    if (longPressFiredRef.current) {
      // 길게 누르기로 다이얼로그를 연 직후의 click 은 펼치기/접기로 처리하지 않는다.
      longPressFiredRef.current = false;
      return;
    }
    setNarrationExpanded((v) => !v);
  };

  // ── 렌더 ─────────────────────────────────────────────────────────────
  if (project?.project_id !== projectId) {
    return <div style={s.centerMsg}>프로젝트 불러오는 중…</div>;
  }
  if (!scenes.length) {
    return (
      <div style={s.centerMsg}>
        씬이 없습니다.
        <button style={s.menuItem} onClick={onSwitchToDesktop}>데스크톱 화면으로 보기</button>
      </div>
    );
  }

  const narration = scene?.narration_text ?? "";

  return (
    <div style={{ ...s.root, paddingBottom: inputBarHeight + bottomInset + 12 }}>
      {/* 상단 바: 이전/다음, 씬 번호(→ 씬 목록), 더보기 */}
      <div style={s.topBar}>
        <div style={s.topRow}>
          <button style={s.navBtn} aria-label="이전 씬" onClick={() => goTo(curIdx - 1)} disabled={curIdx <= 0}>
            ‹
          </button>
          <button style={s.sceneNoBtn} onClick={() => setSheetOpen(true)} aria-label="씬 목록 열기">
            씬 {curIdx + 1} / {scenes.length}
          </button>
          <button
            style={s.navBtn}
            aria-label="다음 씬"
            onClick={() => goTo(curIdx + 1)}
            disabled={curIdx < 0 || curIdx >= scenes.length - 1}
          >
            ›
          </button>
          <button style={s.navBtn} aria-label="더보기" onClick={() => setMenuOpen((v) => !v)}>
            ⋯
          </button>
        </div>
        <div style={s.titleLine}>{scene?.title || `씬 ${sceneId ?? ""}`}</div>
        {menuOpen && (
          <>
            <div style={s.menuBackdrop} onClick={() => setMenuOpen(false)} />
            <div style={s.menu}>
              <button style={s.menuItem} onClick={() => void openRenderResult()}>렌더 결과 보기</button>
              <button
                style={s.menuItem}
                onClick={() => {
                  setMenuOpen(false);
                  changeQuality(quality === "high" ? "low" : "high");
                }}
              >
                {quality === "high" ? "미리보기 화질: 고화질 → 저용량으로" : "미리보기 화질: 저용량 → 고화질로"}
              </button>
              <button
                style={s.menuItem}
                onClick={() => {
                  setMenuOpen(false);
                  onSwitchToDesktop();
                }}
              >
                데스크톱 화면으로 보기
              </button>
              {onBack && (
                <button
                  style={s.menuItem}
                  onClick={() => {
                    setMenuOpen(false);
                    onBack();
                  }}
                >
                  프로젝트 목록으로
                </button>
              )}
            </div>
          </>
        )}
      </div>

      {/* 미리보기 — 탭 = 재생/정지, 좌우 스와이프 = 이전/다음 씬 */}
      <div
        style={{ ...s.previewBox, aspectRatio: `${outW} / ${outH}` }}
        onTouchStart={onTouchStart}
        onTouchEnd={onTouchEnd}
        onClick={onPreviewClick}
      >
        <video
          ref={videoRef}
          src={videoUrl ?? undefined}
          style={s.video}
          playsInline
          preload="auto"
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onEnded={handleEnded}
          onTimeUpdate={(e) => setCurTime(e.currentTarget.currentTime)}
          onLoadedMetadata={(e) => {
            const d = e.currentTarget.duration;
            setDuration(Number.isFinite(d) ? d : 0);
          }}
        />
        {previewState === "loading" && <div style={s.previewOverlay}>미리보기 만드는 중…</div>}
        {previewState === "error" && (
          <div style={s.previewOverlay}>
            <div style={{ marginBottom: 8 }}>{previewError}</div>
            <button
              style={s.retryBtn}
              onClick={(e) => {
                e.stopPropagation();
                setReloadTick((t) => t + 1);
              }}
            >
              다시 시도
            </button>
          </div>
        )}
        {previewState === "ready" && (!playing || mutedByPolicy) && (
          <div style={s.playHint}>{mutedByPolicy ? "🔇 탭하여 소리 켜기" : "▶"}</div>
        )}
      </div>

      {/* 씬 안 탐색 막대 + 시간 + 자동 넘김 토글 */}
      <div style={s.controls}>
        <input
          type="range"
          min={0}
          max={duration || 0}
          step={0.05}
          value={Math.min(curTime, duration || 0)}
          disabled={!videoUrl || !duration}
          onChange={(e) => {
            const t = parseFloat(e.target.value);
            setCurTime(t);
            const v = videoRef.current;
            if (v) {
              try { v.currentTime = t; } catch { /* ignore */ }
            }
          }}
          style={s.seek}
          aria-label="씬 안 재생 위치"
        />
        <div style={s.controlsRow}>
          <span style={s.timeText}>
            {fmtClock(curTime)} / {fmtClock(duration)}
          </span>
          <button
            style={{ ...s.autoNextBtn, ...(autoNext ? s.autoNextOn : {}) }}
            onClick={() => {
              setAutoNext((v) => {
                const next = !v;
                try { localStorage.setItem(AUTO_NEXT_KEY, next ? "1" : "0"); } catch { /* ignore */ }
                return next;
              });
            }}
            aria-pressed={autoNext}
          >
            {autoNext ? "✓ " : ""}끝나면 다음 씬
          </button>
          <button
            style={{ ...s.autoNextBtn, ...(quality === "high" ? s.autoNextOn : {}) }}
            onClick={() => changeQuality(quality === "high" ? "low" : "high")}
            aria-pressed={quality === "high"}
            aria-label={quality === "high" ? "고화질 미리보기 끄기" : "고화질 미리보기 켜기"}
          >
            {quality === "high" ? "✓ HD" : "HD"}
          </button>
        </div>
      </div>

      {/* 씬 띠 — 위치 표시 + 탭으로 점프, 열린 지시 있는 씬은 점 */}
      <div ref={stripRef} style={s.strip}>
        {scenes.map((sc, i) => {
          const dur = sceneCutDurations.get(sc.scene_id) ?? sc.duration_hint_sec ?? 3;
          const active = sc.scene_id === sceneId;
          const hasOpen = openCommentCount(sc) > 0;
          return (
            <button
              key={sc.scene_id}
              ref={(el) => {
                if (el) stripItemRefs.current.set(sc.scene_id, el);
                else stripItemRefs.current.delete(sc.scene_id);
              }}
              style={{ ...s.stripItem, flexGrow: Math.max(0.1, dur) }}
              onClick={() => goTo(i)}
              aria-label={`씬 ${i + 1}${hasOpen ? " (열린 지시 있음)" : ""}`}
            >
              <span style={s.stripDotRow}>{hasOpen && <span style={s.stripDot} />}</span>
              <span style={{ ...s.stripBlock, ...(active ? s.stripBlockActive : {}) }} />
            </button>
          );
        })}
      </div>

      {/* 나레이션(2줄 접힘) — 짧게 누르면 펼치기/접기, 길게 누르면 수정 다이얼로그(#432) */}
      {scene && (
        <div
          style={{
            ...s.narration,
            ...(narration ? {} : s.narrationEmpty),
            ...(narrationExpanded ? {} : s.narrationClamped),
          }}
          onClick={onNarrationClick}
          onPointerDown={onNarrationPointerDown}
          onPointerMove={onNarrationPointerMove}
          onPointerUp={cancelLongPress}
          onPointerCancel={cancelLongPress}
          onPointerLeave={cancelLongPress}
          onContextMenu={(e) => e.preventDefault()}
          aria-label="나레이션 — 길게 누르면 수정"
        >
          {narration || "나레이션 없음 — 길게 눌러 입력"}
        </div>
      )}
      {scene && ttsTask?.sceneId === scene.scene_id ? (
        <div style={s.narrationStatus}>TTS 만드는 중… {ttsProgress ?? ""}</div>
      ) : (
        scene && narration && <div style={s.narrationHint}>길게 눌러 나레이션 수정</div>
      )}

      {/* 편집 지시 — 열린 목록 + 하단 고정 입력창. 씬이 바뀌면 작성 중 내용도 초기화(key). */}
      {scene && (
        <div style={s.commentWrap}>
          <SceneCommentEditor
            key={scene.scene_id}
            projectId={projectId}
            sceneId={scene.scene_id}
            comments={scene.comments ?? []}
            onCommentsChange={(comments) => onCommentsChange(scene.scene_id, comments)}
            mobile={mobileCommentOptions}
          />
        </div>
      )}

      {/* 씬 목록 시트 */}
      {sheetOpen && (
        <div style={s.sheetBackdrop} onClick={() => setSheetOpen(false)}>
          <div style={s.sheet} onClick={(e) => e.stopPropagation()}>
            <div style={s.sheetHeader}>
              <span>씬 목록</span>
              <button style={s.navBtn} aria-label="닫기" onClick={() => setSheetOpen(false)}>
                ✕
              </button>
            </div>
            <div style={s.sheetList}>
              {scenes.map((sc, i) => {
                const active = sc.scene_id === sceneId;
                const n = openCommentCount(sc);
                const file = footageFilename(sc);
                return (
                  <button
                    key={sc.scene_id}
                    ref={active ? sheetCurrentRef : undefined}
                    style={{ ...s.sheetRow, ...(active ? s.sheetRowActive : {}) }}
                    onClick={() => {
                      goTo(i);
                      setSheetOpen(false);
                    }}
                  >
                    <span style={s.sheetNo}>{i + 1}</span>
                    {file ? (
                      <ServerFootageThumbnail projectId={projectId} filename={file} alt="" style={s.sheetThumb} />
                    ) : (
                      <span style={s.sheetThumb} />
                    )}
                    <span style={s.sheetTitle}>{sc.title || `씬 ${sc.scene_id}`}</span>
                    {n > 0 && <span style={s.sheetBadge}>{n}</span>}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* 렌더 결과 보기 */}
      {renderViewUrl && (
        <div style={s.renderOverlay}>
          <div style={s.renderHeader}>
            <span>렌더 결과</span>
            <button style={s.navBtn} aria-label="닫기" onClick={() => setRenderViewUrl(null)}>
              ✕
            </button>
          </div>
          <video src={renderViewUrl} style={s.renderVideo} controls playsInline autoPlay />
        </div>
      )}

      {/* 나레이션 수정 다이얼로그(#432) — 씬별로 다시 마운트해 입력 내용을 씬 단위로 초기화 */}
      {editSceneId != null && (() => {
        const editIdx = scenes.findIndex((x) => x.scene_id === editSceneId);
        const editScene = editIdx >= 0 ? scenes[editIdx] : null;
        if (!editScene) return null;
        const segCount = (editScene.narration_segments ?? []).filter((seg) => seg.text?.trim()).length;
        return (
          <MobileNarrationEditDialog
            key={editScene.scene_id}
            sceneLabel={`씬 ${editIdx + 1} / ${scenes.length}`}
            initialText={editScene.narration_text ?? ""}
            multiSegment={segCount > 1}
            canAutoFit={editScene.footage?.type === "clip"}
            busy={narrBusy || ttsTask != null}
            statusText={narrStatus ?? (ttsTask ? `TTS 만드는 중… ${ttsProgress ?? ""}` : null)}
            onClose={() => setEditSceneId(null)}
            onSave={handleDialogSave}
            onRegenTts={handleDialogRegenTts}
            onAutoFit={handleDialogAutoFit}
            onAll={handleDialogAll}
          />
        );
      })()}
    </div>
  );
}

const s: Record<string, React.CSSProperties> = {
  root: {
    minHeight: "100dvh",
    width: "100%",
    maxWidth: "100vw",
    overflowX: "hidden",
    boxSizing: "border-box",
    background: "#0f0f0f",
    color: "#e2e8f0",
    display: "flex",
    flexDirection: "column",
  },
  centerMsg: {
    minHeight: "100dvh",
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    gap: 12,
    color: "#94a3b8",
    background: "#0f0f0f",
    padding: 24,
    boxSizing: "border-box",
  },
  topBar: {
    position: "sticky",
    top: 0,
    zIndex: 15,
    background: "#121218",
    borderBottom: "1px solid #23232e",
    padding: "4px 4px 6px",
  },
  topRow: { display: "flex", alignItems: "center", gap: 4 },
  navBtn: {
    width: 44,
    height: 44,
    flexShrink: 0,
    background: "transparent",
    border: "none",
    color: "#e2e8f0",
    fontSize: 24,
    lineHeight: 1,
    cursor: "pointer",
    padding: 0,
  },
  sceneNoBtn: {
    flex: 1,
    minWidth: 0,
    height: 44,
    background: "transparent",
    border: "none",
    color: "#fff",
    fontSize: 16,
    fontWeight: 700,
    cursor: "pointer",
  },
  titleLine: {
    color: "#94a3b8",
    fontSize: 13,
    textAlign: "center",
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
    padding: "0 12px",
  },
  menuBackdrop: { position: "fixed", inset: 0, zIndex: 30 },
  menu: {
    position: "absolute",
    right: 6,
    top: 48,
    zIndex: 31,
    background: "#1a1a24",
    border: "1px solid #2f2f3d",
    borderRadius: 10,
    display: "flex",
    flexDirection: "column",
    minWidth: 200,
    maxWidth: "calc(100vw - 12px)",
    overflow: "hidden",
    boxShadow: "0 8px 24px rgba(0,0,0,0.5)",
  },
  menuItem: {
    minHeight: 44,
    padding: "0 16px",
    background: "transparent",
    border: "none",
    borderBottom: "1px solid #24242f",
    color: "#e2e8f0",
    fontSize: 15,
    textAlign: "left",
    cursor: "pointer",
  },
  previewBox: {
    position: "relative",
    width: "100%",
    maxHeight: "55vh",
    background: "#000",
    overflow: "hidden",
    touchAction: "pan-y",
    userSelect: "none",
    flexShrink: 0,
  },
  video: { width: "100%", height: "100%", objectFit: "contain", display: "block" },
  previewOverlay: {
    position: "absolute",
    inset: 0,
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    color: "#cbd5e1",
    fontSize: 14,
    background: "rgba(0,0,0,0.45)",
    textAlign: "center",
    padding: 16,
  },
  retryBtn: {
    minHeight: 40,
    padding: "0 16px",
    background: "#1d4ed8",
    border: "none",
    borderRadius: 8,
    color: "#fff",
    fontSize: 14,
    cursor: "pointer",
  },
  playHint: {
    position: "absolute",
    left: "50%",
    top: "50%",
    transform: "translate(-50%, -50%)",
    background: "rgba(0,0,0,0.55)",
    color: "#fff",
    borderRadius: 999,
    padding: "10px 16px",
    fontSize: 16,
    pointerEvents: "none",
  },
  controls: { padding: "0 12px", display: "flex", flexDirection: "column" },
  seek: { width: "100%", height: 32, margin: 0, accentColor: "#38bdf8" },
  controlsRow: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 },
  timeText: { color: "#94a3b8", fontSize: 13, fontVariantNumeric: "tabular-nums" },
  autoNextBtn: {
    minHeight: 40,
    padding: "0 12px",
    background: "transparent",
    border: "1px solid #2f2f3d",
    borderRadius: 999,
    color: "#94a3b8",
    fontSize: 13,
    cursor: "pointer",
  },
  autoNextOn: { borderColor: "#38bdf8", color: "#38bdf8" },
  strip: {
    display: "flex",
    width: "100%",
    overflowX: "auto",
    overflowY: "hidden",
    padding: "2px 12px",
    boxSizing: "border-box",
    gap: 2,
    scrollbarWidth: "none",
  },
  stripItem: {
    flexShrink: 0,
    flexBasis: 0,
    minWidth: STRIP_BLOCK_MIN_PX,
    height: 40,
    padding: 0,
    background: "transparent",
    border: "none",
    display: "flex",
    flexDirection: "column",
    alignItems: "stretch",
    cursor: "pointer",
  },
  stripDotRow: { height: 10, display: "flex", justifyContent: "center", alignItems: "center" },
  stripDot: { width: 6, height: 6, borderRadius: "50%", background: "#f59e0b" },
  stripBlock: { height: 28, background: "#2a2a3a", borderRadius: 2 },
  stripBlockActive: { background: "#38bdf8" },
  narration: {
    margin: "8px 12px 0",
    color: "#cbd5e1",
    fontSize: 14,
    lineHeight: 1.5,
    whiteSpace: "pre-wrap",
    wordBreak: "break-word",
    cursor: "pointer",
    // 길게 누르기(#432) 중 텍스트 선택·iOS 콜아웃 메뉴가 뜨지 않게.
    userSelect: "none",
    WebkitUserSelect: "none",
    WebkitTouchCallout: "none",
  },
  narrationEmpty: { color: "#64748b", fontStyle: "italic" },
  narrationHint: { margin: "2px 12px 0", color: "#64748b", fontSize: 11 },
  narrationStatus: { margin: "2px 12px 0", color: "#38bdf8", fontSize: 12 },
  narrationClamped: {
    display: "-webkit-box",
    WebkitLineClamp: 2,
    WebkitBoxOrient: "vertical",
    overflow: "hidden",
  },
  commentWrap: { padding: "4px 8px 0", minWidth: 0 },
  sheetBackdrop: {
    position: "fixed",
    inset: 0,
    zIndex: 40,
    background: "rgba(0,0,0,0.55)",
    display: "flex",
    alignItems: "flex-end",
  },
  sheet: {
    width: "100%",
    maxHeight: "75dvh",
    background: "#15151c",
    borderTopLeftRadius: 14,
    borderTopRightRadius: 14,
    display: "flex",
    flexDirection: "column",
    paddingBottom: "env(safe-area-inset-bottom, 0px)",
  },
  sheetHeader: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    padding: "4px 4px 4px 16px",
    color: "#fff",
    fontWeight: 700,
    fontSize: 15,
    borderBottom: "1px solid #24242f",
  },
  sheetList: { overflowY: "auto", display: "flex", flexDirection: "column" },
  sheetRow: {
    display: "flex",
    alignItems: "center",
    gap: 10,
    minHeight: 56,
    padding: "6px 12px",
    background: "transparent",
    border: "none",
    borderBottom: "1px solid #1f1f29",
    color: "#e2e8f0",
    textAlign: "left",
    cursor: "pointer",
  },
  sheetRowActive: { background: "#13253a" },
  sheetNo: { width: 28, flexShrink: 0, color: "#94a3b8", fontSize: 13, textAlign: "right" },
  sheetThumb: {
    width: 64,
    height: 36,
    flexShrink: 0,
    objectFit: "cover",
    background: "#1f1f29",
    borderRadius: 4,
    display: "block",
  },
  sheetTitle: {
    flex: 1,
    minWidth: 0,
    fontSize: 14,
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
  },
  sheetBadge: {
    flexShrink: 0,
    minWidth: 22,
    height: 22,
    borderRadius: 11,
    background: "#f59e0b",
    color: "#111",
    fontSize: 12,
    fontWeight: 700,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    padding: "0 6px",
  },
  renderOverlay: {
    position: "fixed",
    inset: 0,
    zIndex: 50,
    background: "#000",
    display: "flex",
    flexDirection: "column",
  },
  renderHeader: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    padding: "4px 4px 4px 16px",
    color: "#fff",
    fontWeight: 700,
  },
  renderVideo: { flex: 1, width: "100%", minHeight: 0, objectFit: "contain", background: "#000" },
};
