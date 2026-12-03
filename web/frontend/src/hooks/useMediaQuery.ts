/**
 * useMediaQuery — CSS 미디어쿼리 일치 여부를 React 상태로 구독한다.
 *
 * 스타일이 전부 인라인이라 `@media` 를 쓸 수 없는 구조이므로, 화면 폭 분기는 이 훅 하나로 한다.
 * matchMedia 가 없는 환경(SSR/구형 브라우저)에서는 항상 false.
 */
import { useEffect, useState } from "react";

/** 모바일 검토 모드 분기점. 이 폭 이하이면 모바일 화면을 쓴다. */
export const MOBILE_MEDIA_QUERY = "(max-width: 768px)";

function readMatch(query: string): boolean {
  try {
    return typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(query).matches
      : false;
  } catch {
    return false;
  }
}

export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState<boolean>(() => readMatch(query));

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    let mql: MediaQueryList;
    try {
      mql = window.matchMedia(query);
    } catch {
      return;
    }
    const onChange = () => setMatches(mql.matches);
    onChange();
    // Safari 14 미만은 addEventListener 가 없어 addListener 로 폴백.
    if (typeof mql.addEventListener === "function") {
      mql.addEventListener("change", onChange);
      return () => mql.removeEventListener("change", onChange);
    }
    mql.addListener(onChange);
    return () => mql.removeListener(onChange);
  }, [query]);

  return matches;
}

/** 모바일 검토 모드 폭인지. */
export function useIsMobile(): boolean {
  return useMediaQuery(MOBILE_MEDIA_QUERY);
}
