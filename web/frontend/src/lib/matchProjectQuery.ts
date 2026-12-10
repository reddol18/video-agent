/**
 * #435 4단계 — 홈 검색 매칭(순수 함수).
 *
 * 이름과 시리즈 이름에서 찾는다. 대소문자와 공백(띄어쓰기·탭·줄바꿈)은 무시한다.
 *
 * 1) 먼저 공백을 뺀 문자열끼리 부분 일치를 본다. "개발기5부" → "궁예전 개발기 5부".
 * 2) 그게 없으면 검색어를 앞에서부터 "가장 긴 조각"으로 나눠 순서대로 찾는다.
 *    "궁예전5부" → "궁예전" + "5부" → "궁예전 개발기 5부" 일치(사용자 예시).
 *    조각은 2글자 이상이어야 한다(숫자만으로 된 조각은 1글자도 허용 — "궁예전5" 같은 회차 검색).
 *    그래서 "ai" 처럼 짧은 검색어가 a…i 로 흩어진 이름까지 잡지는 않는다.
 *
 * 강조용으로 원문 기준 [시작, 끝) 범위 목록을 돌려준다(공백을 사이에 둔 일치는 공백까지 포함).
 */

/** [start, end) — 원문 문자열의 UTF-16 인덱스. */
export type MatchRange = [start: number, end: number];

export interface ProjectQueryMatch {
  /** 이름 일치 범위(없으면 빈 배열). */
  name: MatchRange[];
  /** 시리즈 이름 일치 범위(없으면 빈 배열). */
  series: MatchRange[];
}

/** 검색어 정규화 — 공백 제거 + 소문자. 빈 문자열이면 "검색 안 함". */
export function normalizeSearchQuery(query: string | null | undefined): string {
  return (query || "").replace(/\s+/g, "").toLowerCase();
}

/** 원문을 공백 제거·소문자로 접고, 접힌 글자마다 원문 인덱스를 기록한다. */
function fold(src: string): { text: string; map: number[] } {
  let text = "";
  const map: number[] = [];
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (/\s/.test(ch)) continue;
    const low = ch.toLowerCase();
    for (let k = 0; k < low.length; k++) {
      text += low[k];
      map.push(i);
    }
  }
  return { text, map };
}

const MIN_CHUNK = 2;
const isDigits = (s: string) => /^[0-9]+$/.test(s);

/** text 안에서 query 의 일치 범위 목록(원문 기준). 안 맞거나 검색어가 비면 빈 배열. */
export function findQueryMatches(text: string | null | undefined, query: string): MatchRange[] {
  const q = normalizeSearchQuery(query);
  if (!q || !text) return [];
  const f = fold(text);
  const toRange = (at: number, len: number): MatchRange => [f.map[at], f.map[at + len - 1] + 1];

  // 1) 공백 무시 부분 일치
  const idx = f.text.indexOf(q);
  if (idx >= 0) return [toRange(idx, q.length)];

  // 2) 순서대로 조각 일치(앞에서부터 가장 긴 조각)
  // 숫자만으로 된 검색어("15")는 쪼개면 "1"·"5"가 아무 데나 걸리므로 조각 일치를 하지 않는다.
  if (isDigits(q)) return [];
  const isDigitChar = (c: string | undefined) => c !== undefined && c >= "0" && c <= "9";
  // 조각이 숫자로 시작/끝나면 원문에서 그 숫자 바로 앞/뒤에 다른 숫자가 붙어 있으면 안 된다
  // (숫자 덩어리 전체 일치만 인정 — "5부"가 "15부"에 걸리지 않게).
  const findChunk = (chunk: string, from: number): number => {
    let at = f.text.indexOf(chunk, from);
    while (at >= 0) {
      const [s, e] = toRange(at, chunk.length);
      const okStart = !isDigitChar(chunk[0]) || !isDigitChar(text[s - 1]);
      const okEnd = !isDigitChar(chunk[chunk.length - 1]) || !isDigitChar(text[e]);
      if (okStart && okEnd) return at;
      at = f.text.indexOf(chunk, at + 1);
    }
    return -1;
  };
  const ranges: MatchRange[] = [];
  let pos = 0; // 접힌 text 에서 다음 조각을 찾기 시작할 위치
  let rest = q;
  while (rest.length > 0) {
    let found = false;
    for (let len = rest.length; len >= 1; len--) {
      const chunk = rest.slice(0, len);
      if (len < MIN_CHUNK && !isDigits(chunk)) break;
      const at = findChunk(chunk, pos);
      if (at >= 0) {
        ranges.push(toRange(at, len));
        pos = at + len;
        rest = rest.slice(len);
        found = true;
        break;
      }
    }
    if (!found) return [];
  }
  return ranges;
}

/**
 * 프로젝트가 검색어에 맞는지. 맞으면 이름·시리즈 각각의 일치 범위, 안 맞으면 null.
 * 검색어가 비어 있어도 null(호출 측에서 "검색 중 아님"으로 따로 처리).
 */
export function matchProjectQuery(
  project: { name?: string; series?: string },
  query: string,
): ProjectQueryMatch | null {
  const q = normalizeSearchQuery(query);
  if (!q) return null;
  const name = findQueryMatches(project.name, q);
  const series = findQueryMatches((project.series || "").trim(), q);
  return name.length || series.length ? { name, series } : null;
}
