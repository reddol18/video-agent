import { useEffect, useRef } from "react";
import type { HomeViewKey, SeriesNav } from "../../lib/homeView";
import { homeStyles as styles } from "./homeStyles";

/**
 * #435 5단계 — 모바일 보기 칩 탭(가로 스크롤). 사이드바와 같은 순서:
 * 전체 N → 시리즈들 → 미편성 N → "+ 시리즈". 모바일은 드래그가 없어 드롭 대상은 두지 않는다.
 */
export default function SeriesChips({
  nav, activeView, onSelectView, onCreateSeries,
}: {
  nav: SeriesNav;
  /** 강조할 보기. 검색 중이면 null. */
  activeView: HomeViewKey | null;
  onSelectView: (view: HomeViewKey) => void;
  onCreateSeries: () => void;
}) {
  const activeRef = useRef<HTMLButtonElement>(null);

  // 고른 칩이 화면 밖이면 보이도록 가로로만 굴린다.
  useEffect(() => {
    const el = activeRef.current;
    const row = el?.parentElement;
    if (!el || !row) return;
    const left = el.offsetLeft - row.offsetLeft;
    if (left < row.scrollLeft || left + el.offsetWidth > row.scrollLeft + row.clientWidth) {
      row.scrollLeft = Math.max(0, left - 12);
    }
  }, [activeView]);

  const chip = (key: HomeViewKey, label: string, count: number, showZero = false) => {
    const active = activeView === key;
    return (
      <button
        key={key}
        ref={active ? activeRef : undefined}
        type="button"
        style={{ ...styles.chip, ...(active ? styles.chipActive : {}) }}
        onClick={() => onSelectView(key)}
        aria-pressed={active}
      >
        <span>{label}</span>
        <span style={styles.chipCount}>{count === 0 && showZero ? "(0)" : count}</span>
      </button>
    );
  };

  return (
    <div style={styles.chips} role="toolbar" aria-label="보기">
      {chip("all", "전체", nav.total)}
      {nav.series.map((s) => chip(`series:${s.name}`, s.name, s.count, true))}
      {chip("ungrouped", "미편성", nav.ungroupedCount)}
      <button
        type="button"
        style={{ ...styles.chip, ...styles.chipAdd }}
        onClick={onCreateSeries}
        title="빈 시리즈를 먼저 만들고 나중에 프로젝트를 넣기"
      >
        + 시리즈
      </button>
    </div>
  );
}
