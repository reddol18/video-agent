/**
 * #434 — 홈 목록 전용 가벼운 프로젝트 요약.
 *
 * 백엔드 `GET /api/projects/summary` 응답 항목과 같은 모양(web/backend/models.py ProjectSummary).
 * generated.ts 는 자동 생성 파일이라 건드리지 않고 여기서 수동 정의한다.
 */
import type { Project } from "../types";

export interface ProjectSummary {
  project_id: string;
  name: string;
  series?: string;
  created_at: string;
  updated_at: string;
  /** 씬 수 */
  scene_count: number;
  /** footage 가 지정된 씬 수 */
  matched_count: number;
  /** tts.status === "ready" 인 씬 수 */
  tts_ready_count: number;
  /** 씬 1개 이상 + 모든 씬에 footage 있음 → 홈 "편집 가능한 프로젝트" 구역 */
  editable: boolean;
  /** #435 2단계 — 출력 해상도(화면비 아이콘·필터). 옛 캐시·옛 서버 응답에는 없을 수 있다 → 1920×1080 으로 본다. */
  output_width?: number;
  output_height?: number;
  /** #436 — 유튜브 업로드 기록(올린 적 없으면 빈 문자열/없음). */
  youtube_video_id?: string;
  youtube_privacy_status?: string;
  youtube_uploaded_at?: string;
}

/** #435 — 세로(숏츠) 화면비 여부. 높이가 폭보다 크면 세로. 값이 없으면 기본 1920×1080(가로). */
export function isPortraitSummary(p: Pick<ProjectSummary, "output_width" | "output_height">): boolean {
  const w = p.output_width || 1920;
  const h = p.output_height || 1080;
  return h > w;
}

/** 전체 Project → 요약(로컬 IndexedDB 전용 항목·복제 결과 등 프론트에서 만들 때). 서버 계산과 같은 규칙. */
export function toProjectSummary(p: Project): ProjectSummary {
  const scenes = p.scenes ?? [];
  const matched = scenes.filter((s) => s.footage != null).length;
  const ttsReady = scenes.filter((s) => s.tts?.status === "ready").length;
  return {
    project_id: p.project_id,
    name: p.name ?? "",
    series: p.series ?? "",
    created_at: p.created_at ?? "",
    updated_at: p.updated_at ?? "",
    scene_count: scenes.length,
    matched_count: matched,
    tts_ready_count: ttsReady,
    editable: scenes.length > 0 && matched === scenes.length,
    output_width: p.output_width || 1920,
    output_height: p.output_height || 1080,
  };
}

// ── localStorage 캐시 ──────────────────────────────────────────────────────
// 홈 진입 즉시 직전 목록을 보여 주고, 서버 응답이 오면 갱신한다.
const CACHE_KEY = "home-project-summaries:v1";

export function readProjectSummaryCache(): ProjectSummary[] | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    // 최소 모양 검사 — 깨진 캐시는 버린다.
    const ok = parsed.every(
      (x) => x && typeof x === "object" && typeof x.project_id === "string" && typeof x.scene_count === "number",
    );
    return ok ? (parsed as ProjectSummary[]) : null;
  } catch {
    return null;
  }
}

export function writeProjectSummaryCache(list: ProjectSummary[]): void {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(list));
  } catch {
    /* 용량 초과·사생활 보호 모드 등 — 캐시는 없어도 동작한다 */
  }
}
