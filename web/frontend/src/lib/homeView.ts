/**
 * #435 3단계 — 홈 보기 모델.
 *
 * 보기(view)·화면비(ratio)·상태(state)·정렬(sort) 4가지로 홈 목록을 고른다.
 * - selectHomeView: 순수 함수(입력 배열을 바꾸지 않음).
 * - 상태는 URL 쿼리(?view=&ratio=&state=&sort=)와 localStorage(home-view:v1)에 함께 남긴다.
 *   URL 에 하나라도 있으면 URL 이 우선, 없으면 localStorage, 그것도 없으면 기본값.
 *   기본값은 URL 에 쓰지 않는다(홈 URL 을 깔끔하게 유지).
 * - #435 4단계 — 검색어(?q=)는 URL 에만 둔다(readHomeQuery/writeHomeQuery). 있으면 selectHomeView 가
 *   보기와 무관하게 전체에서 찾는다(mode "search").
 * - #435 5단계 — buildSeriesNav: 사이드바/칩 목록(개수, 최근 만든 날짜순).
 */
import {
  groupProjectsBySeries,
  UNGROUPED_SERIES_LABEL,
  type SeriesGroup,
} from "./groupProjectsBySeries";
import { matchProjectQuery, normalizeSearchQuery } from "./matchProjectQuery";

export type HomeViewKey = "all" | "ungrouped" | `series:${string}`;
export type HomeRatioFilter = "all" | "landscape" | "portrait";
export type HomeStateFilter = "all" | "editable" | "matching";
export type HomeSort = "created" | "updated" | "name" | "scenes";

export interface HomeViewOptions {
  view: HomeViewKey;
  ratio: HomeRatioFilter;
  state: HomeStateFilter;
  sort: HomeSort;
}

/** 사용자 결정 — 기본 보기 "전체", 기본 정렬 "만든 날짜 최신순". */
export const DEFAULT_HOME_VIEW_OPTIONS: HomeViewOptions = {
  view: "all",
  ratio: "all",
  state: "all",
  sort: "created",
};

/** 보기 옵션(localStorage 에도 저장)이 쓰는 URL 쿼리 키. */
const HOME_VIEW_OPTION_KEYS = ["view", "ratio", "state", "sort"] as const;
/** #435 4단계 — 검색어 URL 쿼리 키(URL 에만 둔다. localStorage 에는 저장하지 않음). */
export const HOME_SEARCH_QUERY_KEY = "q";
/** 홈 URL 이 쓰는 쿼리 키 전체. App 라우팅이 홈 URL 을 다시 쓸 때 이 키들은 보존한다. */
export const HOME_VIEW_QUERY_KEYS = [...HOME_VIEW_OPTION_KEYS, HOME_SEARCH_QUERY_KEY] as const;

const STORAGE_KEY = "home-view:v1";
const RATIOS: HomeRatioFilter[] = ["all", "landscape", "portrait"];
const STATES: HomeStateFilter[] = ["all", "editable", "matching"];
const SORTS: HomeSort[] = ["created", "updated", "name", "scenes"];

/** 보기·필터·정렬 대상이 되는 최소 필드(ProjectSummary 가 만족). */
export interface HomeViewItem {
  name?: string;
  series?: string;
  created_at?: string;
  updated_at?: string;
  scene_count: number;
  editable: boolean;
  output_width?: number;
  output_height?: number;
}

export interface HomeViewResult<T extends HomeViewItem> {
  /**
   * grouped = "전체" 보기(시리즈 묶음), flat = 시리즈/미편성 보기(평면 목록),
   * search = 검색 결과(보기와 무관하게 전체에서 찾은 평면 목록).
   */
  mode: "grouped" | "flat" | "search";
  /** grouped 일 때 묶음 목록. flat 이면 빈 배열. */
  groups: SeriesGroup<T>[];
  /** 필터·정렬을 거친 프로젝트(grouped 면 묶음 순서대로 이어 붙인 것). */
  items: T[];
  /** 보기 제목. */
  title: string;
  /** 고른 보기의 시리즈명(series 보기만). */
  series?: string;
}

// ── 정규화 ─────────────────────────────────────────────────────────────────

function normView(v: unknown): HomeViewKey {
  if (v === "all" || v === "ungrouped") return v;
  if (typeof v === "string" && v.startsWith("series:") && v.slice(7).trim()) {
    return `series:${v.slice(7).trim()}`;
  }
  return DEFAULT_HOME_VIEW_OPTIONS.view;
}

function pick<T extends string>(v: unknown, allowed: T[], fallback: T): T {
  return typeof v === "string" && (allowed as string[]).includes(v) ? (v as T) : fallback;
}

/** 아무 값(URL·localStorage·select 값)이나 받아 올바른 옵션으로 맞춘다. 모르는 값은 기본값. */
export function normalizeHomeViewOptions(raw: Partial<Record<keyof HomeViewOptions, unknown>> | null | undefined): HomeViewOptions {
  const r = raw ?? {};
  return {
    view: normView(r.view),
    ratio: pick(r.ratio, RATIOS, DEFAULT_HOME_VIEW_OPTIONS.ratio),
    state: pick(r.state, STATES, DEFAULT_HOME_VIEW_OPTIONS.state),
    sort: pick(r.sort, SORTS, DEFAULT_HOME_VIEW_OPTIONS.sort),
  };
}

/** view 키 → 시리즈명(series 보기가 아니면 null). */
export function seriesOfView(view: HomeViewKey): string | null {
  return view.startsWith("series:") ? view.slice(7) : null;
}

// ── URL / localStorage ─────────────────────────────────────────────────────

/** URL(우선) → localStorage → 기본값 순으로 읽는다. */
export function readHomeViewOptions(search: string = typeof window !== "undefined" ? window.location.search : ""): HomeViewOptions {
  const params = new URLSearchParams(search);
  if (HOME_VIEW_OPTION_KEYS.some((k) => params.has(k))) {
    return normalizeHomeViewOptions({
      view: params.get("view") ?? undefined,
      ratio: params.get("ratio") ?? undefined,
      state: params.get("state") ?? undefined,
      sort: params.get("sort") ?? undefined,
    });
  }
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return normalizeHomeViewOptions(JSON.parse(raw));
  } catch {
    /* 깨진 값·접근 불가 → 기본값 */
  }
  return { ...DEFAULT_HOME_VIEW_OPTIONS };
}

/** localStorage 에 저장하고, 현재 URL 의 홈 보기 쿼리를 바꾼다(replaceState — 히스토리 누적 없음). */
export function writeHomeViewOptions(opts: HomeViewOptions): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(opts));
  } catch {
    /* 저장 실패해도 동작에는 지장 없음 */
  }
  try {
    const params = new URLSearchParams(window.location.search);
    for (const k of HOME_VIEW_OPTION_KEYS) {
      const v = opts[k];
      if (v === DEFAULT_HOME_VIEW_OPTIONS[k]) params.delete(k);
      else params.set(k, v);
    }
    replaceSearchParams(params);
  } catch {
    /* history 접근 불가 환경 무시 */
  }
}

function replaceSearchParams(params: URLSearchParams): void {
  const qs = params.toString();
  const url = qs ? `${window.location.pathname}?${qs}` : window.location.pathname;
  if (url !== `${window.location.pathname}${window.location.search}`) {
    window.history.replaceState(window.history.state, "", url);
  }
}

/** #435 4단계 — URL 의 검색어(?q=). 없으면 "". */
export function readHomeQuery(search: string = typeof window !== "undefined" ? window.location.search : ""): string {
  return new URLSearchParams(search).get(HOME_SEARCH_QUERY_KEY) ?? "";
}

/** #435 4단계 — 검색어를 URL(?q=)에만 남긴다(replaceState). 빈 값(공백뿐 포함)이면 지운다. */
export function writeHomeQuery(query: string): void {
  try {
    const params = new URLSearchParams(window.location.search);
    if (query.trim()) params.set(HOME_SEARCH_QUERY_KEY, query);
    else params.delete(HOME_SEARCH_QUERY_KEY);
    replaceSearchParams(params);
  } catch {
    /* history 접근 불가 환경 무시 */
  }
}

// ── 선택(순수) ─────────────────────────────────────────────────────────────

function timeMs(iso: string | undefined): number {
  const t = Date.parse(iso || "");
  return Number.isNaN(t) ? 0 : t;
}

/** 세로(숏츠) 여부. 값이 없으면 기본 1920×1080 → 가로. */
function isPortrait(p: HomeViewItem): boolean {
  return (p.output_height || 1080) > (p.output_width || 1920);
}

type Cmp = (a: HomeViewItem, b: HomeViewItem) => number;

function compareBy(sort: HomeSort): Cmp {
  const byCreated: Cmp = (a, b) => timeMs(b.created_at) - timeMs(a.created_at);
  switch (sort) {
    case "updated":
      return (a, b) => timeMs(b.updated_at) - timeMs(a.updated_at) || byCreated(a, b);
    case "name":
      return (a, b) => {
        const an = (a.name || "").trim();
        const bn = (b.name || "").trim();
        // 이름 없음은 맨 뒤.
        if (!an !== !bn) return an ? -1 : 1;
        return an.localeCompare(bn, "ko", { numeric: true }) || byCreated(a, b);
      };
    case "scenes":
      return (a, b) => b.scene_count - a.scene_count || byCreated(a, b);
    case "created":
    default:
      return byCreated;
  }
}

/**
 * 홈 목록을 보기·필터·정렬에 맞춰 고른다.
 *
 * @param projects    전체 프로젝트 요약.
 * @param opts        보기 옵션.
 * @param seriesNames 서버 시리즈 목록(빈 시리즈 포함). #435 7단계부터 "전체" 보기 본문은 빈 묶음을
 *                    빼므로 결과에 영향이 없다(호출 호환용으로 남김). 빈 시리즈는 buildSeriesNav 가 다룬다.
 * @param query       #435 4단계 — 검색어. 비어 있지 않으면 보기(view)를 무시하고 전체에서
 *                    이름·시리즈 이름으로 찾아 평면 목록으로 돌려준다(필터·정렬은 그대로 적용).
 */
export function selectHomeView<T extends HomeViewItem>(
  projects: T[],
  opts: HomeViewOptions,
  seriesNames: string[] = [],
  query: string = "",
): HomeViewResult<T> {
  const filtered = projects.filter((p) => {
    if (opts.ratio === "portrait" && !isPortrait(p)) return false;
    if (opts.ratio === "landscape" && isPortrait(p)) return false;
    if (opts.state === "editable" && !p.editable) return false;
    if (opts.state === "matching" && p.editable) return false;
    return true;
  });
  const cmp = compareBy(opts.sort);

  if (normalizeSearchQuery(query)) {
    const items = filtered.filter((p) => matchProjectQuery(p, query) !== null).sort(cmp);
    return { mode: "search", groups: [], items, title: "검색 결과" };
  }

  const series = seriesOfView(opts.view);
  if (series !== null || opts.view === "ungrouped") {
    const items = filtered
      .filter((p) => {
        const s = (p.series || "").trim();
        return series !== null ? s === series : s === "";
      })
      .sort(cmp);
    return {
      mode: "flat",
      groups: [],
      items,
      title: series ?? UNGROUPED_SERIES_LABEL,
      ...(series !== null ? { series } : {}),
    };
  }

  // "전체" — 시리즈 묶음. 묶음끼리의 순서는 묶음 안 최신값 내림차순이고, 기준 시각은 정렬이 updated 면
  // 수정 시각, 그 밖에는 만든 날짜.
  // #435 7단계 — 미편성도 맨 아래 고정 없이 같은 기준으로 정렬(ungroupedLast: false).
  //   미편성 안에서는 이름 없음·test 같은 항목을 맨 끝으로 보낸다.
  //   빈 시리즈 "(0)" 묶음은 본문에서 뺀다(사이드바·칩이 빈 시리즈와 드롭 대상을 맡는다).
  //   리뷰 반영 — 묶음 순서는 여기서 다시 정한다. 기준 시각 = 묶음 안 max(정렬 필드)
  //   (이름순·씬 수 정렬에서는 projects[0] 이 최신이 아니므로 max 로 구함).
  //   미편성은 자리표시 이름이 아닌 항목들의 max(모두 자리표시면 전체 max) — 새 test 하나로 미편성이 올라오지 않게.
  const noFilter = opts.ratio === "all" && opts.state === "all";
  const field: "updated_at" | "created_at" = opts.sort === "updated" ? "updated_at" : "created_at";
  const groupLatest = (g: SeriesGroup<T>): number => {
    let pool = g.projects;
    if (g.ungrouped) {
      const real = pool.filter((p) => !isPlaceholderProjectName(p.name));
      if (real.length > 0) pool = real;
    }
    return pool.reduce((m, p) => Math.max(m, timeMs(p[field])), 0);
  };
  const groups = groupProjectsBySeries(filtered, noFilter ? seriesNames : [], {
    sortBy: field,
    ungroupedLast: false,
  })
    .filter((g) => g.projects.length > 0)
    .map((g) => (opts.sort === "name" || opts.sort === "scenes" ? { ...g, projects: [...g.projects].sort(cmp) } : g))
    .map((g) => (g.ungrouped ? { ...g, projects: sinkPlaceholders(g.projects) } : g))
    .map((g) => ({ g, latest: groupLatest(g) }))
    .sort((a, b) => b.latest - a.latest) // 안정 정렬 — 같으면 groupProjectsBySeries 순서 유지
    .map(({ g }) => g);
  return {
    mode: "grouped",
    groups,
    items: groups.flatMap((g) => g.projects),
    title: "전체",
  };
}

// ── #435 7단계 — "전체" 보기 기본 접힘·미편성 정리(순수) ─────────────────────

/** 이름 없음·test 같은 자리표시 이름인지(미편성 묶음 안에서 맨 끝으로 보낸다). */
export function isPlaceholderProjectName(name: string | undefined): boolean {
  const n = (name || "").trim();
  if (!n) return true;
  return /^(test|테스트|untitled|이름\s*없음)(?![a-z])/i.test(n);
}

/** 자리표시 이름 항목을 맨 끝으로(나머지 순서는 그대로 — 안정 분할). */
function sinkPlaceholders<T extends HomeViewItem>(items: T[]): T[] {
  const normal = items.filter((p) => !isPlaceholderProjectName(p.name));
  if (normal.length === items.length) return items;
  return [...normal, ...items.filter((p) => isPlaceholderProjectName(p.name))];
}

/** "전체" 보기 기본 접힘 판단 기간(일). */
export const SERIES_RECENT_DAYS = 30;

/**
 * 최근 days 일 안에 **만든**(created_at) 프로젝트가 있는 시리즈명 집합(trim, 미편성 제외).
 * 기본 접힘 규칙: 여기 있으면 펼침, 없으면 접힘. 수정(updated_at)은 보지 않는다 — 수정해도 접힘이 바뀌지 않게.
 * 필터와 무관하게 전체 목록으로 판단한다(필터를 바꿔도 접힘이 흔들리지 않게).
 */
export function recentlyCreatedSeries<T extends HomeViewItem>(
  projects: T[],
  nowMs: number = Date.now(),
  days: number = SERIES_RECENT_DAYS,
): Set<string> {
  const since = nowMs - days * 24 * 60 * 60 * 1000;
  const out = new Set<string>();
  for (const p of projects) {
    const key = (p.series || "").trim();
    if (key && timeMs(p.created_at) >= since) out.add(key);
  }
  return out;
}

// ── 사이드바/칩 목록(순수) ─────────────────────────────────────────────────

export interface SeriesNavEntry {
  /** 시리즈명(trim). */
  name: string;
  /** 소속 프로젝트 수(필터 무관 전체 기준). 빈 등록 시리즈는 0. */
  count: number;
}

export interface SeriesNav {
  /** 전체 프로젝트 수. */
  total: number;
  /** 시리즈 목록 — 각 시리즈에서 가장 최근에 "만든" 프로젝트의 날짜 최신순(수정해도 순서 불변). */
  series: SeriesNavEntry[];
  /** 미편성 프로젝트 수. */
  ungroupedCount: number;
}

/**
 * #435 5단계 — 사이드바(데스크톱)·칩 탭(모바일)에 그릴 보기 목록.
 * 정렬: 시리즈마다 created_at 최댓값 내림차순 → 같으면(빈 시리즈끼리 등) 이름순. 빈 시리즈는 자연히 맨 뒤.
 *
 * @param seriesNames 서버 시리즈 목록(빈 시리즈 포함) — 프로젝트가 0개여도 "(0)" 항목으로 넣는다.
 */
export function buildSeriesNav<T extends HomeViewItem>(projects: T[], seriesNames: string[] = []): SeriesNav {
  const stats = new Map<string, { count: number; latest: number }>();
  for (const raw of seriesNames) {
    const key = (raw || "").trim();
    if (key && !stats.has(key)) stats.set(key, { count: 0, latest: 0 });
  }
  let ungroupedCount = 0;
  for (const p of projects) {
    const key = (p.series || "").trim();
    if (!key) {
      ungroupedCount += 1;
      continue;
    }
    const s = stats.get(key) ?? { count: 0, latest: 0 };
    s.count += 1;
    s.latest = Math.max(s.latest, timeMs(p.created_at));
    stats.set(key, s);
  }
  const series = Array.from(stats.entries())
    .sort((a, b) => b[1].latest - a[1].latest || a[0].localeCompare(b[0], "ko", { numeric: true }))
    .map(([name, s]) => ({ name, count: s.count }));
  return { total: projects.length, series, ungroupedCount };
}
