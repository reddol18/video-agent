/**
 * 시리즈 그룹 접기/펼치기 상태를 localStorage 에 저장/조회한다.
 *
 * 키는 시리즈명 기준(group 이 name 기반이므로). 새로고침해도 유지.
 * 값: "1" = 사용자가 접음, "0" = 사용자가 펼침(#435 7단계 — 명시적 펼침 기록).
 * 기록이 없으면 호출 측의 기본 규칙(최근 30일 안에 만든 프로젝트가 있으면 펼침)을 따른다.
 */

const KEY_PREFIX = "series-collapsed:";
/** #435 7단계 — "나머지 N개 더 보기"를 누른 시리즈(세션 동안만 유지). */
const SHOW_ALL_PREFIX = "series-show-all:";

function keyFor(seriesName: string): string {
  return KEY_PREFIX + seriesName;
}

/** 해당 시리즈가 접힌 상태인지 조회. 기록이 없으면 false. */
export function isSeriesCollapsed(seriesName: string): boolean {
  try {
    return localStorage.getItem(keyFor(seriesName)) === "1";
  } catch {
    return false;
  }
}

/** #435 7단계 — 사용자가 이 시리즈를 직접 접거나 펼친 기록이 있는지. */
export function hasExplicitSeriesCollapseState(seriesName: string): boolean {
  try {
    return localStorage.getItem(keyFor(seriesName)) !== null;
  } catch {
    return false;
  }
}

/**
 * 접기 상태 저장. collapsed=true 면 "1", false 면 "0"(명시적 펼침).
 * #435 7단계 — 예전에는 펼침이면 키를 지웠으나, 기본 접힘 규칙이 생기면서 "직접 펼친 기록"을 남긴다.
 */
export function setSeriesCollapsed(seriesName: string, collapsed: boolean): void {
  try {
    localStorage.setItem(keyFor(seriesName), collapsed ? "1" : "0");
  } catch {
    // localStorage 불가 환경(프라이빗 모드 등)에서는 조용히 무시.
  }
}

/** #435 7단계 — 이 묶음의 "더 보기"를 펼쳤는지(sessionStorage). */
export function isSeriesShowAll(seriesName: string): boolean {
  try {
    return sessionStorage.getItem(SHOW_ALL_PREFIX + seriesName) === "1";
  } catch {
    return false;
  }
}

/** #435 7단계 — "더 보기" 상태 저장(세션 동안만). */
export function setSeriesShowAll(seriesName: string, showAll: boolean): void {
  try {
    if (showAll) sessionStorage.setItem(SHOW_ALL_PREFIX + seriesName, "1");
    else sessionStorage.removeItem(SHOW_ALL_PREFIX + seriesName);
  } catch {
    /* 무시 */
  }
}
