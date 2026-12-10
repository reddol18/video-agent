import type { HomeViewKey, SeriesNav } from "../../lib/homeView";
import { homeStyles as styles } from "./homeStyles";
import { useSeriesDropTarget } from "./useSeriesDropTarget";

/** 사이드바 항목 하나. dropSeries 가 있으면(시리즈명 또는 "" = 미편성) 행 드래그를 받는다. */
function SidebarItem({
  icon, label, count, active, onSelect, dropSeries, onDropProject, dragActive, onDelete,
}: {
  icon: string;
  label: string;
  count: number;
  active: boolean;
  onSelect: () => void;
  /** undefined 면 드롭 대상 아님("전체"). */
  dropSeries?: string;
  onDropProject: (draggedProjectId: string, targetSeries: string) => void;
  /** 행 드래그 중 — 드롭 대상 항목을 점선으로 강조. */
  dragActive: boolean;
  /** 등록된 시리즈만 — 마우스를 올리면 ✕ 가 나온다. */
  onDelete?: () => void;
}) {
  const droppable = dropSeries !== undefined;
  const { dragOver, dropProps } = useSeriesDropTarget(
    (id) => { if (dropSeries !== undefined) onDropProject(id, dropSeries); },
    droppable,
  );
  return (
    <div
      className={`va-side-item${active ? " va-side-active" : ""}`}
      style={{
        ...styles.sideItem,
        ...(active ? styles.sideItemActive : {}),
        ...(droppable && dragActive ? styles.sideItemDropReady : {}),
        ...(droppable && dragOver ? styles.sideItemDropOver : {}),
      }}
      {...(droppable ? dropProps : {})}
      title={droppable ? `${label} — 프로젝트 행을 여기로 드래그하면 이동` : undefined}
    >
      <button
        type="button"
        style={{ ...styles.sideItemBtn, ...(active ? styles.sideItemBtnActive : {}) }}
        onClick={onSelect}
        aria-current={active ? "page" : undefined}
      >
        <span aria-hidden="true">{icon}</span>
        <span style={styles.sideItemName}>{label}</span>
        <span style={styles.sideItemCount}>{count === 0 && dropSeries ? "(0)" : count}</span>
      </button>
      {onDelete && (
        <button
          type="button"
          className="va-side-del"
          style={styles.sideDeleteBtn}
          onClick={(e) => { e.stopPropagation(); onDelete(); }}
          aria-label={`${label} 시리즈 삭제`}
          title="이 시리즈 삭제(프로젝트는 미편성으로 이동)"
        >
          ✕
        </button>
      )}
    </div>
  );
}

/**
 * #435 5단계 — 데스크톱 시리즈 사이드바(240px, sticky, 넘치면 자체 스크롤).
 * 순서: 전체 N → "시리즈" 제목(+ 새 시리즈) → 시리즈별 이름·개수 → 미편성 N.
 * 시리즈 항목·미편성은 드롭 대상(행을 끌어 놓으면 그 시리즈로 이동).
 */
export default function SeriesSidebar({
  nav, activeView, onSelectView, onDropProject, dragActive, deletableSeriesId, onDeleteSeries, onCreateSeries,
}: {
  nav: SeriesNav;
  /** 강조할 보기. 검색 중이면 null(아무것도 강조하지 않음). */
  activeView: HomeViewKey | null;
  onSelectView: (view: HomeViewKey) => void;
  onDropProject: (draggedProjectId: string, targetSeries: string) => void;
  dragActive: boolean;
  /** 시리즈명 → 서버 시리즈 id(등록된 시리즈만 삭제 가능). */
  deletableSeriesId: (seriesName: string) => string | undefined;
  onDeleteSeries: (seriesId: string, seriesName: string) => void;
  onCreateSeries: () => void;
}) {
  return (
    <nav style={styles.sidebar} aria-label="시리즈">
      <SidebarItem
        icon="📚"
        label="전체"
        count={nav.total}
        active={activeView === "all"}
        onSelect={() => onSelectView("all")}
        onDropProject={onDropProject}
        dragActive={dragActive}
      />
      <div style={styles.sideHeading}>
        <span>시리즈</span>
        <button
          type="button"
          style={styles.sideAddBtn}
          onClick={onCreateSeries}
          title="빈 시리즈를 먼저 만들고 나중에 프로젝트를 넣기"
          aria-label="새 시리즈"
        >
          +
        </button>
      </div>
      {nav.series.map((s) => {
        const id = deletableSeriesId(s.name);
        return (
          <SidebarItem
            key={s.name}
            icon="📁"
            label={s.name}
            count={s.count}
            active={activeView === `series:${s.name}`}
            onSelect={() => onSelectView(`series:${s.name}`)}
            dropSeries={s.name}
            onDropProject={onDropProject}
            dragActive={dragActive}
            onDelete={id ? () => onDeleteSeries(id, s.name) : undefined}
          />
        );
      })}
      <div style={styles.sideSep} />
      <SidebarItem
        icon="📂"
        label="미편성"
        count={nav.ungroupedCount}
        active={activeView === "ungrouped"}
        onSelect={() => onSelectView("ungrouped")}
        dropSeries=""
        onDropProject={onDropProject}
        dragActive={dragActive}
      />
    </nav>
  );
}
