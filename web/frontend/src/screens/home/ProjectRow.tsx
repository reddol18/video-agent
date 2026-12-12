import { useEffect, useRef, useState } from "react";
import { type ProjectSummary, isPortraitSummary } from "../../lib/projectSummary";
import { formatRelativeTime, formatFullDateTime } from "../../lib/formatRelativeTime";
import { homeStyles as styles, DND_PROJECT_MIME } from "./homeStyles";
import RowMenu, { type RowMenuItem } from "./RowMenu";
import { findQueryMatches } from "../../lib/matchProjectQuery";

/** 이름 한 번 클릭 → 열기를 이만큼 미룬다(그 사이 더블클릭이 오면 이름 바꾸기). */
const DBLCLICK_WAIT_MS = 250;
/** #435 8단계 — 모바일 길게 누르기 판정 시간·허용 이동 거리(이보다 움직이면 스크롤로 보고 취소). */
const LONG_PRESS_MS = 500;
const LONG_PRESS_MOVE_PX = 10;

/** #436 — 유튜브 업로드 표시. */
const YT_PRIVACY_LABEL: Record<string, string> = { private: "비공개", unlisted: "일부 공개", public: "공개" };
const ytBadgeStyle: React.CSSProperties = {
  flexShrink: 0,
  fontSize: 11,
  color: "#fca5a5",
  background: "#3b1212",
  border: "1px solid #5b1d1d",
  borderRadius: 999,
  padding: "1px 8px",
  textDecoration: "none",
  whiteSpace: "nowrap",
};

/** #435 4단계 — 검색어와 일치한 글자를 <mark> 로 감싼다(일치 없으면 원문 그대로). */
function renderHighlighted(text: string, query: string): React.ReactNode {
  if (!query) return text;
  const ranges = findQueryMatches(text, query);
  if (ranges.length === 0) return text;
  const out: React.ReactNode[] = [];
  let pos = 0;
  ranges.forEach(([s, e], i) => {
    if (s > pos) out.push(text.slice(pos, s));
    out.push(<mark key={i} style={styles.searchMark}>{text.slice(s, e)}</mark>);
    pos = e;
  });
  if (pos < text.length) out.push(text.slice(pos));
  return out;
}

/**
 * #435 2단계 — 홈 압축 행. 데스크톱 52px 한 줄, 모바일(768px 이하) 64px 두 줄.
 *
 * - 행 한 번 클릭 = 열기(편집 열기/이어서 매칭). 이름 더블클릭 = 이름 바꾸기(데스크톱).
 *   모바일은 행 전체 탭 = 열기. 선택 모드(하나라도 선택됨)에서는 데스크톱·모바일 모두 행 클릭 = 선택 토글.
 * - 주 버튼 1개 + ⋯ 메뉴(스튜디오·복제·이름 바꾸기·시리즈 이동…·선택 / 삭제…).
 * - 체크박스는 hover·focus-within·선택 중일 때만 보인다(HOME_ROW_CSS). 모바일은 선택 모드에서만 그린다.
 * - 드래그(데스크톱)로 시리즈 이동 — DND_PROJECT_MIME 에 project_id 를 담는다(기존 카드와 같은 규약).
 */
export default function ProjectRow({
  project, selected, anySelected, onToggleSelect, onResume, onOpenStudio, onDuplicate, onRename, onSetSeries,
  onDelete, knownSeries, isMobile = false, showSeries = false, highlightQuery = "",
}: {
  project: ProjectSummary;
  selected: boolean;
  /** 하나라도 선택돼 있으면 모든 행의 체크박스를 보인다(선택 모드). */
  anySelected: boolean;
  onToggleSelect: () => void;
  onResume: () => void;
  onOpenStudio: () => void;
  onDuplicate: () => void;
  onRename: (newName: string) => void;
  onSetSeries: (series: string) => void;
  onDelete: () => void;
  knownSeries: string[];
  isMobile?: boolean;
  /** 시리즈 묶음 밖 보기에서만 true — 시리즈 이름을 흐린 글자로 보인다. */
  showSeries?: boolean;
  /** #435 4단계 — 검색어. 이름·시리즈 이름에서 일치한 글자를 강조한다. */
  highlightQuery?: string;
}) {
  const total = project.scene_count;
  const matched = project.matched_count;
  const ttsReady = project.tts_ready_count;
  const editable = project.editable;
  const portrait = isPortraitSummary(project);
  const w = project.output_width || 1920;
  const h = project.output_height || 1080;
  const relDate = formatRelativeTime(project.updated_at);
  const fullUpdated = formatFullDateTime(project.updated_at);
  const fullCreated = formatFullDateTime(project.created_at);
  const series = (project.series || "").trim();

  // 이름 바꾸기
  const [editing, setEditing] = useState(false);
  const [editValue, setEditValue] = useState(project.name);
  const cancelledRef = useRef(false);
  // 시리즈 이동(자동완성 입력, 비우면 해제)
  const [seriesEditing, setSeriesEditing] = useState(false);
  const [seriesValue, setSeriesValue] = useState(series);
  const seriesCancelledRef = useRef(false);
  const seriesListId = `series-options-${project.project_id}`;
  // 이름 한 번 클릭 → 지연 열기 타이머
  const openTimerRef = useRef<number | null>(null);
  // 인라인 편집이 blur 로 끝난 직후의 행 클릭 무시 기한(ms 시각).
  const suppressClickUntilRef = useRef(0);

  // #435 8단계 — 모바일 길게 누르기(약 500ms) → 선택 모드 진입. 손가락이 움직이면(스크롤) 취소.
  const longPressRef = useRef<{ timer: number; x: number; y: number } | null>(null);

  useEffect(() => () => {
    if (openTimerRef.current !== null) window.clearTimeout(openTimerRef.current);
    if (longPressRef.current) window.clearTimeout(longPressRef.current.timer);
  }, []);

  function cancelLongPress() {
    if (longPressRef.current) {
      window.clearTimeout(longPressRef.current.timer);
      longPressRef.current = null;
    }
  }

  function handleTouchStart(e: React.TouchEvent) {
    cancelLongPress();
    if (inlineEditing || e.touches.length !== 1) return;
    // ⋯ 메뉴 버튼·메뉴·입력칸 위에서는 길게 누르기를 쓰지 않는다.
    if ((e.target as HTMLElement).closest?.('[aria-haspopup], [role="menu"], input')) return;
    const t = e.touches[0];
    const timer = window.setTimeout(() => {
      longPressRef.current = null;
      // 손을 뗄 때 이어 오는 click 이 선택을 다시 토글(또는 열기)하지 않게 막는다.
      suppressClickUntilRef.current = Date.now() + 800;
      if (!selected) onToggleSelect();
      try { navigator.vibrate?.(15); } catch { /* 진동 미지원 무시 */ }
    }, LONG_PRESS_MS);
    longPressRef.current = { timer, x: t.clientX, y: t.clientY };
  }

  function handleTouchMove(e: React.TouchEvent) {
    const lp = longPressRef.current;
    if (!lp) return;
    const t = e.touches[0];
    if (!t || Math.abs(t.clientX - lp.x) > LONG_PRESS_MOVE_PX || Math.abs(t.clientY - lp.y) > LONG_PRESS_MOVE_PX) {
      cancelLongPress();
    }
  }

  function cancelPendingOpen() {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
  }

  function startEdit() {
    cancelPendingOpen();
    cancelledRef.current = false;
    setEditValue(project.name);
    setSeriesEditing(false);
    setEditing(true);
  }

  function commitEdit() {
    if (cancelledRef.current) {
      cancelledRef.current = false;
      return;
    }
    const trimmed = editValue.trim();
    if (trimmed && trimmed !== project.name) onRename(trimmed);
    setEditing(false);
  }

  function startSeriesEdit() {
    seriesCancelledRef.current = false;
    setSeriesValue(series);
    setEditing(false);
    setSeriesEditing(true);
  }

  function commitSeriesEdit() {
    if (seriesCancelledRef.current) {
      seriesCancelledRef.current = false;
      return;
    }
    const trimmed = seriesValue.trim();
    if (trimmed !== series) onSetSeries(trimmed);
    setSeriesEditing(false);
  }

  const inlineEditing = editing || seriesEditing;

  function handleRowClick(e: React.MouseEvent) {
    if (inlineEditing) return;
    // 입력칸 밖을 눌러 편집을 끝낸 바로 그 클릭은 "열기"로 치지 않는다(blur 가 click 보다 먼저 온다).
    if (Date.now() < suppressClickUntilRef.current) return;
    if (isMobile) {
      if (anySelected) onToggleSelect();
      else onResume();
      return;
    }
    if (e.detail > 1) return; // 더블클릭의 두 번째 클릭
    // #435 리뷰① — 선택 중(하나라도 선택됨)에는 데스크톱도 행 클릭 = 선택 토글(열지 않음).
    if (anySelected) {
      cancelPendingOpen();
      onToggleSelect();
      return;
    }
    const onName = (e.target as HTMLElement).closest?.("[data-row-name]");
    if (onName) {
      // 이름 위 클릭은 더블클릭(이름 바꾸기)일 수 있어 잠깐 기다렸다 연다.
      cancelPendingOpen();
      openTimerRef.current = window.setTimeout(() => {
        openTimerRef.current = null;
        onResume();
      }, DBLCLICK_WAIT_MS);
    } else {
      onResume();
    }
  }

  function handleDragStart(e: React.DragEvent) {
    cancelPendingOpen();
    e.dataTransfer.setData(DND_PROJECT_MIME, project.project_id);
    e.dataTransfer.effectAllowed = "move";
  }

  const stop = (e: React.SyntheticEvent) => e.stopPropagation();
  const primaryLabel = editable ? "편집 열기" : "이어서 매칭";

  const menuItems: RowMenuItem[] = [
    { label: "footage 스튜디오", onSelect: onOpenStudio },
    { label: "복제", onSelect: onDuplicate },
    { label: "이름 바꾸기", onSelect: startEdit },
    { label: "시리즈 이동…", onSelect: startSeriesEdit },
    { label: selected ? "선택 해제" : "선택", onSelect: onToggleSelect },
    { label: "삭제…", onSelect: onDelete, danger: true, separatorBefore: true },
  ];
  const menuHeader = (
    <>
      <div>씬 {total}개 · 매칭 {matched}/{total} · TTS {ttsReady}개</div>
      {fullCreated && <div>만든 날짜: {fullCreated}</div>}
      {fullUpdated && <div>수정: {fullUpdated}</div>}
    </>
  );

  // ── 조각 ──
  const showCheckbox = !isMobile || anySelected;
  const checkbox = showCheckbox && (
    <input
      type="checkbox"
      className="va-row-check"
      checked={selected}
      onChange={onToggleSelect}
      onClick={stop}
      draggable={false}
      style={styles.rowCheckbox}
      aria-label={`${project.name || "이름 없음"} 선택`}
      title="여러 프로젝트를 선택해 시리즈로 일괄 이동"
    />
  );

  const ratioIcon = (
    <span style={styles.ratioBox} title={`${portrait ? "세로" : "가로"} ${w}×${h}`} aria-label={portrait ? "세로 화면비" : "가로 화면비"}>
      <span style={portrait ? styles.ratioPortrait : styles.ratioLandscape} />
    </span>
  );

  const nameNode = editing ? (
    <input
      style={styles.rowNameInput}
      value={editValue}
      autoFocus
      aria-label="프로젝트 이름"
      onChange={(e) => setEditValue(e.target.value)}
      onBlur={() => { suppressClickUntilRef.current = Date.now() + 400; commitEdit(); }}
      onClick={stop}
      onDoubleClick={stop}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") {
          commitEdit();
          cancelledRef.current = true; // 입력칸이 사라지며 오는 blur 로 두 번 저장되지 않게
        }
        else if (e.key === "Escape") {
          cancelledRef.current = true;
          setEditing(false);
        }
      }}
    />
  ) : seriesEditing ? (
    <>
      <input
        style={styles.rowSeriesInput}
        value={seriesValue}
        autoFocus
        list={seriesListId}
        aria-label="시리즈 이름(비우면 미편성)"
        placeholder="시리즈명 (비우면 미편성으로)"
        onChange={(e) => setSeriesValue(e.target.value)}
        onBlur={() => { suppressClickUntilRef.current = Date.now() + 400; commitSeriesEdit(); }}
        onClick={stop}
        onDoubleClick={stop}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Enter") {
            commitSeriesEdit();
            seriesCancelledRef.current = true; // 입력칸이 사라지며 오는 blur 로 두 번 저장되지 않게
          }
          else if (e.key === "Escape") {
            seriesCancelledRef.current = true;
            setSeriesEditing(false);
          }
        }}
      />
      <datalist id={seriesListId}>
        {knownSeries.map((s) => <option key={s} value={s} />)}
      </datalist>
    </>
  ) : (
    <span
      data-row-name=""
      style={{ ...styles.rowName, ...(project.name ? {} : styles.rowNameEmpty) }}
      title={isMobile ? (project.name || "이름 없음") : `${project.name || "이름 없음"} — 더블클릭하여 이름 바꾸기`}
      onDoubleClick={(e) => {
        if (isMobile || anySelected) return; // 선택 중에는 클릭이 선택 토글이라 이름 바꾸기로 잇지 않는다
        e.stopPropagation();
        startEdit();
      }}
    >
      {project.name ? renderHighlighted(project.name, highlightQuery) : "이름 없음"}
    </span>
  );

  const seriesNode = showSeries && !inlineEditing && (
    <span style={styles.rowSeries} title={series ? `시리즈: ${series}` : "시리즈 미편성"}>
      {series ? renderHighlighted(series, highlightQuery) : "미편성"}
    </span>
  );

  const scenesNode = <span style={styles.rowMeta}>씬 {total}</span>;

  // #436 — 유튜브에 올린 프로젝트 표시. 누르면 스튜디오 편집 화면(행 열기와 분리).
  const ytId = project.youtube_video_id || "";
  const ytPrivacy = YT_PRIVACY_LABEL[project.youtube_privacy_status || ""] ?? "";
  const ytUploaded = formatFullDateTime(project.youtube_uploaded_at || "");
  const ytNode = ytId ? (
    <a
      href={`https://studio.youtube.com/video/${ytId}/edit`}
      target="_blank"
      rel="noreferrer"
      onClick={stop}
      draggable={false}
      style={ytBadgeStyle}
      title={`유튜브에 올림${ytPrivacy ? ` (${ytPrivacy})` : ""}${ytUploaded ? ` · ${ytUploaded}` : ""}\n누르면 유튜브 스튜디오에서 엽니다`}
    >
      ▶ 유튜브{ytPrivacy ? ` · ${ytPrivacy}` : ""}
    </a>
  ) : null;

  const badge = editable ? (
    <span style={styles.badgeReady} title={`모든 씬에 footage 지정됨 · TTS ${ttsReady}/${total}`}>✓ 편집 가능</span>
  ) : (
    <span style={styles.badgeMatching} title={`footage 매칭 ${matched}/${total} · TTS ${ttsReady}/${total}`}>
      매칭 {matched}/{total}
      <span style={styles.miniBar} aria-hidden="true">
        <span style={{ ...styles.miniFill, display: "block", width: `${total ? (matched / total) * 100 : 0}%` }} />
      </span>
    </span>
  );

  const timeNode = (
    <span style={styles.rowTime} title={[fullUpdated && `수정: ${fullUpdated}`, fullCreated && `만든 날짜: ${fullCreated}`].filter(Boolean).join("\n") || undefined}>
      {relDate}
    </span>
  );

  const menu = <RowMenu header={menuHeader} items={menuItems} label={`${project.name || "이름 없음"} 메뉴`} isMobile={isMobile} />;

  const rowClass = `va-home-row${anySelected ? " va-row-selecting" : ""}${selected ? " va-row-selected" : ""}`;
  const rowStyle: React.CSSProperties = {
    ...styles.row,
    ...(isMobile ? styles.rowMobile : {}),
    ...(selected ? styles.rowSelected : {}),
  };

  if (isMobile) {
    return (
      <div
        className={`${rowClass} va-home-row-touch`}
        style={rowStyle}
        onClick={handleRowClick}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={cancelLongPress}
        onTouchCancel={cancelLongPress}
        // 길게 누를 때 뜨는 브라우저 기본 메뉴(링크·이미지 메뉴 등)가 선택 모드 진입을 가리지 않게.
        // 단, 입력칸(이름·시리즈 편집)은 길게 눌러 붙여넣기 등을 써야 하므로 막지 않는다.
        onContextMenu={(e) => {
          const t = e.target as HTMLElement;
          if (t.closest?.('input, textarea, [contenteditable=""], [contenteditable="true"]')) return;
          e.preventDefault();
        }}
      >
        {checkbox}
        <div style={{ ...styles.rowMain, ...styles.rowMainMobile }}>
          <div style={styles.rowNameWrap}>
            {ratioIcon}
            {nameNode}
          </div>
          {!inlineEditing && (
            <div style={styles.rowLine2}>
              {seriesNode}
              {scenesNode}
              {badge}
              {ytNode}
              <span style={{ ...styles.rowTime, minWidth: 0, textAlign: "left" }}>{relDate}</span>
            </div>
          )}
        </div>
        {menu}
      </div>
    );
  }

  return (
    <div
      className={rowClass}
      style={rowStyle}
      draggable={!inlineEditing}
      onDragStart={handleDragStart}
      onClick={handleRowClick}
    >
      {checkbox}
      {ratioIcon}
      <div style={styles.rowMain}>
        <div style={styles.rowNameWrap}>{nameNode}</div>
        {seriesNode}
      </div>
      {!inlineEditing && (
        <>
          {scenesNode}
          {badge}
          {ytNode}
          {timeNode}
          <button
            type="button"
            style={{ ...styles.rowPrimaryBtn, ...(editable ? {} : styles.rowPrimaryBtnSecondary) }}
            onClick={(e) => {
              e.stopPropagation();
              cancelPendingOpen();
              onResume();
            }}
            title={editable ? "편집기 열기" : "footage 매칭 이어서 하기"}
          >
            {primaryLabel}
          </button>
        </>
      )}
      {menu}
    </div>
  );
}
