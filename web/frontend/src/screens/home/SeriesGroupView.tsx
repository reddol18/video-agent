import { Children, useState } from "react";
import type { SeriesGroup, SeriesGroupable } from "../../lib/groupProjectsBySeries";
import {
  isSeriesCollapsed,
  setSeriesCollapsed,
  hasExplicitSeriesCollapseState,
  isSeriesShowAll,
  setSeriesShowAll,
} from "../../lib/seriesCollapse";
import { homeStyles as styles } from "./homeStyles";
import { useSeriesDropTarget } from "./useSeriesDropTarget";

// 시리즈 그룹 뷰 — 헤더가 드롭존이 되어 카드 드래그를 받는다. 빈 그룹도 드롭 대상.
// (#435 0단계 — App.tsx 에서 동작 그대로 분리)
export default function SeriesGroupView<T extends SeriesGroupable>({
  group, children, onDropProject, onDeleteSeries, defaultCollapsed = false, rowLimit,
}: {
  group: SeriesGroup<T>;
  children: React.ReactNode;
  onDropProject: (draggedProjectId: string) => void;
  onDeleteSeries?: () => void;
  /**
   * #435 7단계 — 사용자가 직접 접거나 펼친 기록이 없을 때의 접힘 상태
   * (호출 측 규칙: 최근 30일 안에 만든 프로젝트가 없으면 접힘).
   */
  defaultCollapsed?: boolean;
  /** #435 7단계 — 펼쳤을 때 처음 보여 줄 행 수. 넘치면 "나머지 N개 더 보기". 생략하면 전부. */
  rowLimit?: number;
}) {
  // #435 5단계 — DnD 처리는 사이드바 항목과 같은 공통 훅을 쓴다.
  const { dragOver, dropProps } = useSeriesDropTarget(onDropProject);
  // 접기/펼치기 — 사용자가 직접 누른 기록(localStorage)이 있으면 그것, 없으면 defaultCollapsed(null 로 표시).
  // 미편성(ungrouped) 그룹은 항상 펼침 유지(접기 대상 아님).
  const [explicitCollapsed, setExplicitCollapsed] = useState<boolean | null>(() =>
    !group.ungrouped && hasExplicitSeriesCollapseState(group.series) ? isSeriesCollapsed(group.series) : null
  );
  const collapsed = group.ungrouped ? false : (explicitCollapsed ?? defaultCollapsed);
  function toggleCollapsed() {
    const next = !collapsed;
    setExplicitCollapsed(next);
    setSeriesCollapsed(group.series, next);
  }
  // "더 보기"(세션 동안만 유지).
  const [showAll, setShowAllState] = useState(() => isSeriesShowAll(group.series));
  function showAllRows() {
    setShowAllState(true);
    setSeriesShowAll(group.series, true);
  }

  const rows = Children.toArray(children);
  const limited = rowLimit !== undefined && !showAll && rows.length > rowLimit;
  const visibleRows = limited ? rows.slice(0, rowLimit) : rows;
  const hiddenCount = rows.length - visibleRows.length;

  const empty = group.projects.length === 0;
  return (
    <div>
      <div
        style={{
          ...styles.seriesHeader,
          ...(group.ungrouped ? styles.seriesHeaderUngrouped : {}),
          ...(dragOver ? styles.seriesHeaderDropOver : {}),
        }}
        {...dropProps}
        title="여기로 프로젝트 행을 드래그해 이 시리즈로 이동"
      >
        {/* 접기/펼치기 토글 — 미편성 그룹에는 노출하지 않음. 접어도 헤더는 드롭존 유지. */}
        {!group.ungrouped && (
          <button
            style={styles.seriesToggleBtn}
            onClick={toggleCollapsed}
            title={collapsed ? "펼치기" : "접기"}
            aria-expanded={!collapsed}
            aria-label={`${group.series} ${collapsed ? "펼치기" : "접기"}`}
            // 토글 클릭이 카드 드래그로 오인되지 않도록.
            draggable={false}
          >
            {collapsed ? "▸" : "▾"}
          </button>
        )}
        <span>{group.ungrouped ? "📂 " : "📁 "}{group.series}</span>
        <span style={styles.seriesCount}>({group.projects.length})</span>
        {onDeleteSeries && (
          <button
            style={styles.seriesDeleteBtn}
            onClick={onDeleteSeries}
            title="이 시리즈 삭제(프로젝트는 미편성으로 이동)"
          >
            ✕
          </button>
        )}
      </div>
      {/* 접힌 그룹은 헤더만 남긴다(헤더 자체가 드롭존이라 접어도 이동 가능).
          빈 시리즈 안내와 카드 목록은 펼침 상태에서만 렌더. */}
      {!collapsed && empty && !group.ungrouped && (
        <div
          style={{ ...styles.emptySeriesDrop, ...(dragOver ? styles.emptySeriesDropOver : {}) }}
          {...dropProps}
        >
          비어 있는 시리즈 — 프로젝트 카드를 여기로 드래그하세요
        </div>
      )}
      {!collapsed && visibleRows}
      {!collapsed && hiddenCount > 0 && (
        <button type="button" style={styles.showMoreBtn} onClick={showAllRows}>
          나머지 {hiddenCount}개 더 보기
        </button>
      )}
    </div>
  );
}
