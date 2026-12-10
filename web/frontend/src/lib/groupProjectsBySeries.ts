import type { Project } from "../types";

/** 시리즈 미편성 그룹에 사용하는 표시명(항상 맨 아래로 정렬됨). */
export const UNGROUPED_SERIES_LABEL = "시리즈 미편성";

/** 그룹핑에 필요한 최소 필드. Project 와 홈 요약(ProjectSummary) 모두 만족한다. */
export interface SeriesGroupable {
  series?: string;
  updated_at?: string;
  created_at?: string;
}

export interface SeriesGroup<T extends SeriesGroupable = Project> {
  /** 시리즈명. 미편성 그룹은 UNGROUPED_SERIES_LABEL. */
  series: string;
  /** 미편성(빈 series) 그룹 여부. 정렬 시 항상 맨 아래로 보낸다. */
  ungrouped: boolean;
  /** 정렬 기준(기본 updated_at) 내림차순으로 정렬된 프로젝트 목록. */
  projects: T[];
}

export interface GroupProjectsOptions {
  /**
   * 정렬 기준 필드. 기본 "updated_at"(기존 동작 — 수정하면 위로 올라옴).
   * #435 — 홈은 "created_at" 을 넘겨 만든 날짜 최신순으로 고정한다(수정해도 자리 불변).
   */
  sortBy?: "updated_at" | "created_at";
  /**
   * 미편성 그룹을 맨 아래에 고정할지. 기본 true(기존 동작).
   * #435 7단계 — 홈 "전체" 보기는 false 를 넘겨 미편성도 다른 묶음과 같은 기준(묶음의 최신값)으로 정렬한다.
   */
  ungroupedLast?: boolean;
}

function timeMs(p: SeriesGroupable, field: "updated_at" | "created_at"): number {
  const t = Date.parse(p[field] || "");
  return Number.isNaN(t) ? 0 : t;
}

/**
 * 프로젝트 목록을 수동 series 필드로 그룹핑하고 정렬한다.
 *
 * 정렬 규칙(sortBy = 기본 updated_at):
 * - 그룹 내부: sortBy 내림차순(최신 먼저).
 * - 그룹 간: 그룹 내 최신 sortBy 내림차순.
 * - "시리즈 미편성"(빈/공백 series) 그룹은 항상 맨 아래.
 *
 * @param projects   프로젝트 목록.
 * @param seriesNames 서버에 저장된 "빈 시리즈"까지 포함한 시리즈명 목록(선택).
 *   여기 포함되지만 어느 프로젝트의 series 값에도 없는 이름은 프로젝트 0개의
 *   빈 그룹으로 렌더된다("먼저 시리즈 만들고 나중에 채우기"). 빈 그룹도 DnD
 *   드롭 대상이 된다.
 * @param options    정렬 기준 등(선택). 생략하면 기존 동작과 동일.
 *
 * 순수 함수 — 입력 배열을 변형하지 않는다.
 */
export function groupProjectsBySeries<T extends SeriesGroupable = Project>(
  projects: T[],
  seriesNames: string[] = [],
  options: GroupProjectsOptions = {},
): SeriesGroup<T>[] {
  const field = options.sortBy ?? "updated_at";
  const ungroupedLast = options.ungroupedLast ?? true;
  const byKey = new Map<string, T[]>();
  // 빈 시리즈까지 먼저 키로 등록해 프로젝트 0개 그룹이 생성되게 한다.
  for (const raw of seriesNames) {
    const key = (raw || "").trim();
    if (!key) continue; // 미편성은 빈 시리즈로 등록하지 않는다.
    if (!byKey.has(key)) byKey.set(key, []);
  }
  for (const p of projects) {
    const key = (p.series || "").trim();
    const arr = byKey.get(key);
    if (arr) arr.push(p);
    else byKey.set(key, [p]);
  }

  const groups: SeriesGroup<T>[] = [];
  for (const [key, arr] of byKey.entries()) {
    const sorted = [...arr].sort((a, b) => timeMs(b, field) - timeMs(a, field));
    const ungrouped = key === "";
    groups.push({
      series: ungrouped ? UNGROUPED_SERIES_LABEL : key,
      ungrouped,
      projects: sorted,
    });
  }

  groups.sort((a, b) => {
    // 미편성 그룹은 맨 아래(ungroupedLast=false 면 다른 묶음과 같은 기준으로 정렬).
    if (ungroupedLast && a.ungrouped !== b.ungrouped) return a.ungrouped ? 1 : -1;
    // 그룹 내 최신(정렬 기준 필드) 내림차순.
    const aLatest = a.projects.length ? timeMs(a.projects[0], field) : 0;
    const bLatest = b.projects.length ? timeMs(b.projects[0], field) : 0;
    return bLatest - aLatest;
  });

  return groups;
}
