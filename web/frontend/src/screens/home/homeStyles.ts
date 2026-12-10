import type { CSSProperties } from "react";

/** 홈 화면 스타일 — App.tsx 에서 분리(#435 0단계). 값은 기존과 동일. */
export const homeStyles: Record<string, CSSProperties> = {
  container: { minHeight: "100vh", background: "#0f0f0f", display: "flex", alignItems: "flex-start", justifyContent: "center", padding: "60px 24px" },
  inner: { width: "100%", maxWidth: 640 },
  title: { color: "#fff", fontSize: 28, marginBottom: 32 },
  topRow: { display: "flex", gap: 10, marginBottom: 32 },
  newBtn: { flex: 1, padding: "14px", background: "#6366f1", color: "#fff", border: "none", borderRadius: 10, fontSize: 16, cursor: "pointer" },
  studioBtn: { flex: 1, padding: "14px", background: "#1a2a1a", color: "#4ade80", border: "1px solid #2a4a2a", borderRadius: 10, fontSize: 16, cursor: "pointer" },
  settingsBtn: { padding: "14px 18px", background: "#252525", color: "#aaa", border: "1px solid #333", borderRadius: 10, fontSize: 18, cursor: "pointer" },
  studioCardBtn: { padding: "8px 12px", background: "#1a2a1a", color: "#4ade80", border: "1px solid #2a4a2a", borderRadius: 7, cursor: "pointer", fontSize: 12 },
  // #291 — 빈 상태 온보딩 카드
  emptyCard: { background: "#1a1a1a", border: "1px solid #262626", borderRadius: 14, padding: "40px 28px", marginTop: 24, display: "flex", flexDirection: "column", alignItems: "center", textAlign: "center", gap: 14 },
  emptyIcon: { fontSize: 44, lineHeight: 1 },
  emptyHeadline: { color: "#fff", fontSize: 20, fontWeight: 700 },
  emptySub: { color: "#999", fontSize: 14, lineHeight: 1.6, maxWidth: 440 },
  emptySteps: { display: "flex", alignItems: "center", flexWrap: "wrap" as const, justifyContent: "center", gap: 8, marginTop: 4 },
  emptyStepChip: { background: "#1e1b4b", color: "#a5b4fc", border: "1px solid #312e81", borderRadius: 999, padding: "5px 12px", fontSize: 12, fontWeight: 600 },
  emptyStepArrow: { color: "#555", fontSize: 13 },
  emptyCta: { marginTop: 10, padding: "13px 32px", background: "#6366f1", color: "#fff", border: "none", borderRadius: 10, fontSize: 16, fontWeight: 600, cursor: "pointer" },
  sectionTitle: { color: "#666", fontSize: 11, fontWeight: 700, textTransform: "uppercase" as const, letterSpacing: 1, marginBottom: 10 },
  // #434 — 캐시 없이 첫 로딩 중일 때의 스켈레톤 카드 / 캐시 표시 중 갱신 안내
  skeletonCard: { background: "#1a1a1a", borderRadius: 10, height: 96, marginBottom: 10, opacity: 0.6, animation: "va-home-pulse 1.2s ease-in-out infinite" },
  loadingText: { color: "#666", fontSize: 13, marginBottom: 12 },
  refreshingText: { color: "#555", fontSize: 11, marginBottom: 8, textAlign: "right" as const },
  // 시리즈 서브그룹 헤더 (시리즈명 + 개수)
  seriesHeader: { display: "flex", alignItems: "center", gap: 8, color: "#a5b4fc", fontSize: 13, fontWeight: 700, margin: "14px 0 8px 4px", padding: "4px 8px", borderRadius: 8, border: "1px dashed transparent" },
  seriesToggleBtn: { background: "transparent", color: "#a5b4fc", border: "none", cursor: "pointer", fontSize: 12, padding: 0, marginRight: 2, lineHeight: 1, width: 14, textAlign: "center" as const },
  seriesHeaderUngrouped: { color: "#666" },
  seriesHeaderDropOver: { border: "1px dashed #6366f1", background: "#1e1b4b" },
  seriesCount: { color: "#666", fontSize: 12, fontWeight: 500 },
  seriesDeleteBtn: { marginLeft: 4, background: "transparent", color: "#666", border: "none", cursor: "pointer", fontSize: 12, padding: "0 4px" },
  emptySeriesDrop: { color: "#555", fontSize: 12, fontStyle: "italic" as const, border: "1px dashed #333", borderRadius: 8, padding: "12px", textAlign: "center" as const, marginBottom: 10 },
  emptySeriesDropOver: { border: "1px dashed #6366f1", background: "#1e1b4b", color: "#a5b4fc" },
  // 멀티셀렉트 툴바
  selectBar: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, background: "#1e1b4b", border: "1px solid #312e81", borderRadius: 10, padding: "10px 16px", marginBottom: 16 },
  selectBarText: { color: "#a5b4fc", fontSize: 13, fontWeight: 600 },
  selectClearBtn: { background: "#252525", color: "#aaa", border: "1px solid #333", borderRadius: 7, padding: "6px 12px", cursor: "pointer", fontSize: 12 },
  cardCheckbox: { width: 18, height: 18, cursor: "pointer", flexShrink: 0, accentColor: "#6366f1" },
  cardSelected: { border: "1px solid #6366f1", background: "#181826" },
  // 카드 내 시리즈 표시/편집 행
  cardSeries: { display: "inline-flex", alignItems: "center", gap: 6, marginTop: 4, fontSize: 12 },
  cardSeriesChip: { color: "#a5b4fc", background: "#1a1a2a", border: "1px solid #2a2a4a", borderRadius: 6, padding: "1px 8px", cursor: "pointer" },
  cardSeriesEmpty: { color: "#555", cursor: "pointer", fontStyle: "italic" as const },
  cardSeriesInput: { color: "#fff", fontSize: 12, background: "#2a2a2a", border: "1px solid #555", borderRadius: 4, padding: "2px 6px", outline: "none", width: 160 },
  // #435 — 시리즈 그룹 안 카드: 시리즈 칩 대신 날짜 줄 옆의 작은 "시리즈 변경" 링크(F17 유지)
  cardSeriesChangeLink: { color: "#555", cursor: "pointer", background: "transparent", border: "none", padding: 0, fontSize: 12, textDecoration: "underline dotted" },
  card: { background: "#1a1a1a", borderRadius: 10, padding: "16px 20px", marginBottom: 10, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 16 },
  cardLeft: { flex: 1, minWidth: 0 },
  cardName: { color: "#fff", fontWeight: 700, fontSize: 16, marginBottom: 4, cursor: "text" },
  cardNameInput: { color: "#fff", fontWeight: 700, fontSize: 16, marginBottom: 4, background: "#2a2a2a", border: "1px solid #555", borderRadius: 4, padding: "2px 6px", outline: "none", width: "100%" },
  cardMeta: { color: "#888", fontSize: 13, marginBottom: 2 },
  cardDate: { color: "#555", fontSize: 12 },
  progressBar: { height: 4, background: "#333", borderRadius: 2, marginTop: 8, overflow: "hidden" },
  progressFill: { height: "100%", background: "#6366f1", borderRadius: 2 },
  cardActions: { display: "flex", gap: 8, flexShrink: 0 },
  duplicateBtn: { padding: "8px 12px", background: "#1a1a2a", color: "#a5b4fc", border: "1px solid #2a2a4a", borderRadius: 7, cursor: "pointer", fontSize: 12 },
  resumeBtn: { padding: "8px 16px", background: "#6366f1", color: "#fff", border: "none", borderRadius: 7, cursor: "pointer", fontSize: 13 },
  deleteBtn: { padding: "8px 12px", background: "#2a1a1a", color: "#f87171", border: "1px solid #3a1a1a", borderRadius: 7, cursor: "pointer", fontSize: 13 },
  // #427 — 모바일 폭(768px 이하) 전용 덧씌움 스타일.
  containerMobile: { padding: "20px 12px", overflowX: "hidden" },
  titleMobile: { fontSize: 22, marginBottom: 16 },
  topRowMobile: { flexWrap: "wrap", gap: 8, marginBottom: 20 },
  cardMobile: { flexWrap: "wrap", padding: "12px", gap: 10 },
  cardActionsMobile: { width: "100%", flexWrap: "wrap", flexShrink: 1 },
  cardBtnMobile: { flex: "1 1 0", minHeight: 40, minWidth: 0, padding: "8px 6px" },

  // ── #435 2단계 — 압축 행(ProjectRow) ────────────────────────────────────
  // 행 목록이 한 줄에 여러 정보를 담으므로 본문 폭을 넓힌다(사이드바가 생기는 5단계에서 다시 조정).
  innerWide: { maxWidth: 880 },
  row: { position: "relative", display: "flex", alignItems: "center", gap: 10, height: 52, padding: "0 10px 0 12px", marginBottom: 4, background: "#1a1a1a", border: "1px solid transparent", borderRadius: 8, cursor: "pointer", boxSizing: "border-box" },
  rowMobile: { height: 64, padding: "0 6px 0 10px", gap: 8 },
  rowSelected: { border: "1px solid #6366f1", background: "#181826" },
  rowMain: { flex: 1, minWidth: 0, display: "flex", alignItems: "center", gap: 10 },
  rowMainMobile: { flexDirection: "column", alignItems: "stretch", justifyContent: "center", gap: 4 },
  rowLine2: { display: "flex", alignItems: "center", gap: 8, minWidth: 0, color: "#777", fontSize: 12, whiteSpace: "nowrap" as const, overflow: "hidden" },
  rowNameWrap: { flex: 1, minWidth: 0, display: "flex", alignItems: "center", gap: 8 },
  rowName: { minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const, color: "#fff", fontWeight: 600, fontSize: 14 },
  rowNameEmpty: { color: "#555", fontStyle: "italic" as const, fontWeight: 400 },
  rowNameInput: { flex: 1, minWidth: 0, color: "#fff", fontWeight: 600, fontSize: 14, background: "#2a2a2a", border: "1px solid #555", borderRadius: 4, padding: "3px 6px", outline: "none" },
  rowSeriesInput: { flex: 1, minWidth: 0, color: "#fff", fontSize: 13, background: "#2a2a2a", border: "1px solid #6366f1", borderRadius: 4, padding: "3px 6px", outline: "none" },
  rowSeries: { flexShrink: 1, minWidth: 0, maxWidth: 180, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const, color: "#666", fontSize: 12 },
  rowMeta: { flexShrink: 0, color: "#888", fontSize: 12, whiteSpace: "nowrap" as const },
  rowTime: { flexShrink: 0, color: "#666", fontSize: 12, whiteSpace: "nowrap" as const, minWidth: 56, textAlign: "right" as const },
  rowCheckbox: { width: 16, height: 16, margin: 0, cursor: "pointer", flexShrink: 0, accentColor: "#6366f1" },
  // 화면비 아이콘(작은 테두리 상자) — 가로 16×10, 세로 10×16
  ratioBox: { flexShrink: 0, width: 16, height: 16, display: "inline-flex", alignItems: "center", justifyContent: "center" },
  ratioLandscape: { width: 16, height: 10, border: "1.5px solid #888", borderRadius: 2, boxSizing: "border-box" },
  ratioPortrait: { width: 10, height: 16, border: "1.5px solid #f59e0b", borderRadius: 2, boxSizing: "border-box" },
  // 상태 배지
  badgeReady: { flexShrink: 0, color: "#4ade80", background: "#14241a", border: "1px solid #1f3a26", borderRadius: 999, padding: "2px 8px", fontSize: 11, fontWeight: 600, whiteSpace: "nowrap" as const },
  badgeMatching: { flexShrink: 0, display: "inline-flex", alignItems: "center", gap: 6, color: "#a5b4fc", fontSize: 11, fontWeight: 600, whiteSpace: "nowrap" as const },
  miniBar: { width: 40, height: 4, background: "#333", borderRadius: 2, overflow: "hidden" },
  miniFill: { height: "100%", background: "#6366f1", borderRadius: 2 },
  rowPrimaryBtn: { flexShrink: 0, padding: "6px 12px", background: "#6366f1", color: "#fff", border: "none", borderRadius: 6, cursor: "pointer", fontSize: 12, whiteSpace: "nowrap" as const },
  rowPrimaryBtnSecondary: { background: "#252540", color: "#c7d2fe", border: "1px solid #312e81" },
  // ⋯ 메뉴
  menuWrap: { position: "relative", flexShrink: 0 },
  menuBtn: { width: 32, height: 32, display: "inline-flex", alignItems: "center", justifyContent: "center", background: "transparent", color: "#aaa", border: "1px solid transparent", borderRadius: 6, cursor: "pointer", fontSize: 18, lineHeight: 1 },
  menuBtnMobile: { width: 40, height: 40 },
  menu: { position: "absolute", right: 0, zIndex: 50, minWidth: 220, background: "#1f1f1f", border: "1px solid #333", borderRadius: 10, padding: "6px 0", boxShadow: "0 8px 24px rgba(0,0,0,0.5)", cursor: "default" },
  menuHeader: { padding: "6px 14px 8px", borderBottom: "1px solid #2a2a2a", marginBottom: 4, color: "#888", fontSize: 11, lineHeight: 1.6 },
  menuItem: { display: "block", width: "100%", textAlign: "left" as const, background: "transparent", color: "#ddd", border: "none", padding: "8px 14px", fontSize: 13, cursor: "pointer" },
  menuItemDanger: { color: "#f87171" },
  menuSep: { height: 1, background: "#2a2a2a", margin: "4px 0" },
  // 3단계 — 도구줄
  toolbar: { display: "flex", alignItems: "center", flexWrap: "wrap" as const, gap: 8, margin: "0 0 12px" },
  toolbarTitle: { color: "#fff", fontSize: 16, fontWeight: 700, marginRight: 2 },
  toolbarCount: { color: "#666", fontSize: 13, marginRight: "auto" },
  toolbarSelect: { background: "#1a1a1a", color: "#ccc", border: "1px solid #333", borderRadius: 7, padding: "6px 8px", fontSize: 12, cursor: "pointer", maxWidth: 200 },
  noResult: { color: "#777", fontSize: 13, textAlign: "center" as const, padding: "32px 12px", border: "1px dashed #2a2a2a", borderRadius: 10 },
  noResultBtn: { marginLeft: 8, background: "#252525", color: "#aaa", border: "1px solid #333", borderRadius: 7, padding: "4px 10px", cursor: "pointer", fontSize: 12 },

  // ── #435 4단계 — 검색 ──────────────────────────────────────────────────
  titleRow: { display: "flex", alignItems: "center", gap: 16, marginBottom: 24 },
  titleRowMobile: { flexDirection: "column", alignItems: "stretch", gap: 10, marginBottom: 14 },
  titleInRow: { margin: 0, flexShrink: 0 },
  searchWrap: { position: "relative", flex: 1, maxWidth: 420, marginLeft: "auto" },
  searchWrapMobile: { maxWidth: "none", marginLeft: 0 },
  searchIcon: { position: "absolute", left: 10, top: "50%", transform: "translateY(-50%)", color: "#666", fontSize: 13, pointerEvents: "none" },
  searchInput: { width: "100%", boxSizing: "border-box", background: "#1a1a1a", color: "#eee", border: "1px solid #333", borderRadius: 8, padding: "9px 34px 9px 32px", fontSize: 14, outline: "none" },
  searchKeyHint: { position: "absolute", right: 8, top: "50%", transform: "translateY(-50%)", color: "#666", fontSize: 11, border: "1px solid #333", borderRadius: 4, padding: "0 5px", lineHeight: "16px", pointerEvents: "none" },
  searchClearBtn: { position: "absolute", right: 4, top: "50%", transform: "translateY(-50%)", width: 28, height: 28, background: "transparent", color: "#888", border: "none", borderRadius: 6, cursor: "pointer", fontSize: 13 },
  searchMark: { background: "#4338ca", color: "#fff", borderRadius: 2, padding: 0 },

  // ── #435 5단계 — 사이드바(데스크톱) / 칩 탭(모바일) ───────────────────────
  // 본문 최대 폭 = 사이드바 240 + 간격 + 목록 약 960.
  innerSidebar: { maxWidth: 1200 },
  body: { display: "flex", alignItems: "flex-start", gap: 20 },
  main: { flex: 1, minWidth: 0 },
  sidebar: { width: 240, flexShrink: 0, alignSelf: "flex-start", position: "sticky", top: 16, maxHeight: "calc(100vh - 32px)", overflowY: "auto", boxSizing: "border-box", paddingRight: 4 },
  sideHeading: { display: "flex", alignItems: "center", justifyContent: "space-between", color: "#666", fontSize: 11, fontWeight: 700, letterSpacing: 1, margin: "14px 4px 6px 10px" },
  sideAddBtn: { width: 24, height: 24, background: "transparent", color: "#a5b4fc", border: "1px solid #312e81", borderRadius: 6, cursor: "pointer", fontSize: 14, lineHeight: 1, padding: 0 },
  sideItem: { position: "relative", display: "flex", alignItems: "center", borderRadius: 7, border: "1px dashed transparent", marginBottom: 2 },
  sideItemActive: { background: "#1e1b4b" },
  sideItemDropReady: { border: "1px dashed #3f3f7a" },
  sideItemDropOver: { border: "1px dashed #6366f1", background: "#26235e" },
  sideItemBtn: { flex: 1, minWidth: 0, display: "flex", alignItems: "center", gap: 8, background: "transparent", border: "none", color: "#ccc", cursor: "pointer", fontSize: 13, padding: "7px 10px", textAlign: "left" as const },
  sideItemBtnActive: { color: "#fff", fontWeight: 700 },
  sideItemName: { flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const },
  sideItemCount: { flexShrink: 0, color: "#666", fontSize: 12, fontWeight: 500 },
  sideDeleteBtn: { flexShrink: 0, width: 24, height: 24, marginRight: 4, background: "transparent", color: "#888", border: "none", borderRadius: 5, cursor: "pointer", fontSize: 12, padding: 0 },
  sideSep: { height: 1, background: "#222", margin: "8px 4px" },
  chips: { display: "flex", gap: 6, overflowX: "auto", padding: "2px 0 8px", marginBottom: 8, WebkitOverflowScrolling: "touch" },
  chip: { flexShrink: 0, display: "inline-flex", alignItems: "center", gap: 6, minHeight: 36, padding: "6px 12px", background: "#1a1a1a", color: "#ccc", border: "1px solid #333", borderRadius: 999, fontSize: 13, whiteSpace: "nowrap" as const, cursor: "pointer" },
  chipActive: { background: "#6366f1", color: "#fff", border: "1px solid #6366f1" },
  chipCount: { color: "inherit", opacity: 0.65, fontSize: 12 },
  chipAdd: { color: "#a5b4fc", border: "1px dashed #312e81", background: "transparent" },

  // ── #435 6단계 — 헤더 정리 ─────────────────────────────────────────────
  headerActions: { display: "flex", alignItems: "center", gap: 8, flexShrink: 0 },
  splitWrap: { display: "inline-flex", alignItems: "stretch", flexShrink: 0 },
  splitMain: { padding: "9px 14px", background: "#6366f1", color: "#fff", border: "none", borderRadius: "8px 0 0 8px", fontSize: 14, fontWeight: 600, cursor: "pointer", whiteSpace: "nowrap" as const },
  splitToggle: { width: 32, height: "100%", minHeight: 38, display: "inline-flex", alignItems: "center", justifyContent: "center", background: "#5458e0", color: "#fff", border: "none", borderLeft: "1px solid #4f46e5", borderRadius: "0 8px 8px 0", fontSize: 12, cursor: "pointer", padding: 0 },
  iconBtn: { width: 38, height: 38, display: "inline-flex", alignItems: "center", justifyContent: "center", background: "#1a1a1a", color: "#bbb", border: "1px solid #333", borderRadius: 8, fontSize: 16, cursor: "pointer", padding: 0, flexShrink: 0 },
  iconBtnActive: { background: "#26235e", border: "1px solid #6366f1", color: "#fff" },
  // 모바일 헤더: 제목 + 🔍 + ⋯ 한 줄, 검색창은 🔍 를 누르면 아래에 펼침
  mobileHeader: { display: "flex", alignItems: "center", gap: 6, marginBottom: 12 },
  mobileTitle: { color: "#fff", fontSize: 20, margin: 0, flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const },
  mobileSearchRow: { marginBottom: 12 },
  fab: { position: "fixed", right: 16, bottom: "calc(16px + env(safe-area-inset-bottom, 0px))", zIndex: 400, minHeight: 52, padding: "0 20px", background: "#6366f1", color: "#fff", border: "none", borderRadius: 999, fontSize: 15, fontWeight: 700, boxShadow: "0 6px 20px rgba(0,0,0,0.5)", cursor: "pointer" },
  // 모바일 FAB·고정 선택 막대가 마지막 행을 가리지 않게 하는 아래 여백
  mobileBottomSpacer: { height: 88 },
  // 바텀시트(공통)
  sheetBackdrop: { position: "fixed", inset: 0, zIndex: 1000, background: "rgba(0,0,0,0.55)", display: "flex", alignItems: "flex-end", justifyContent: "center" },
  sheet: { width: "100%", maxWidth: 560, maxHeight: "80vh", overflowY: "auto", boxSizing: "border-box", background: "#1c1c1c", borderTop: "1px solid #333", borderRadius: "16px 16px 0 0", padding: "8px 0 calc(12px + env(safe-area-inset-bottom, 0px))" },
  sheetGrip: { width: 40, height: 4, borderRadius: 2, background: "#444", margin: "4px auto 8px" },
  sheetTitle: { color: "#ddd", fontSize: 14, fontWeight: 700, padding: "4px 18px 10px" },
  sheetItem: { display: "flex", alignItems: "center", gap: 12, width: "100%", minHeight: 52, padding: "0 18px", background: "transparent", color: "#eee", border: "none", fontSize: 15, textAlign: "left" as const, cursor: "pointer" },
  sheetItemSub: { color: "#777", fontSize: 12, marginLeft: "auto" },

  // ── #435 7단계 — "더 보기" ───────────────────────────────────────────────
  showMoreBtn: { display: "block", width: "100%", margin: "0 0 8px", padding: "8px 12px", background: "transparent", color: "#8b8fd8", border: "1px dashed #2a2a3a", borderRadius: 8, fontSize: 12, cursor: "pointer", textAlign: "center" as const },

  // ── #435 8단계 — 시리즈로 이동 / 모바일 선택 모드 ─────────────────────────
  selectBarActions: { display: "flex", alignItems: "center", gap: 8, flexShrink: 0 },
  selectMoveBtn: { background: "#6366f1", color: "#fff", border: "none", borderRadius: 7, padding: "6px 12px", cursor: "pointer", fontSize: 12, fontWeight: 600, whiteSpace: "nowrap" as const },
  selectBarMobile: { position: "fixed", left: 8, right: 8, bottom: "calc(8px + env(safe-area-inset-bottom, 0px))", zIndex: 400, marginBottom: 0, padding: "10px 12px", boxShadow: "0 6px 20px rgba(0,0,0,0.5)" },
  popoverWrap: { position: "relative", display: "inline-flex" },
  popover: { position: "absolute", right: 0, top: "100%", marginTop: 6, zIndex: 60, width: 280, maxHeight: 380, overflowY: "auto", background: "#1f1f1f", border: "1px solid #333", borderRadius: 10, padding: "6px 0", boxShadow: "0 8px 24px rgba(0,0,0,0.5)" },
  moveList: { display: "flex", flexDirection: "column" },
  moveItem: { display: "flex", alignItems: "center", gap: 8, width: "100%", minHeight: 36, padding: "6px 14px", background: "transparent", color: "#ddd", border: "none", fontSize: 13, textAlign: "left" as const, cursor: "pointer" },
  moveItemMobile: { minHeight: 48, fontSize: 15, padding: "0 18px" },
  moveItemName: { flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const },
  moveItemCount: { flexShrink: 0, color: "#666", fontSize: 12 },
  moveNewRow: { display: "flex", gap: 6, padding: "8px 14px 6px" },
  moveNewInput: { flex: 1, minWidth: 0, background: "#2a2a2a", color: "#fff", border: "1px solid #444", borderRadius: 6, padding: "6px 8px", fontSize: 13, outline: "none" },
  moveNewBtn: { flexShrink: 0, background: "#6366f1", color: "#fff", border: "none", borderRadius: 6, padding: "6px 10px", fontSize: 12, cursor: "pointer" },
};

/**
 * #435 2단계 — 인라인 스타일로 못 쓰는 :hover / :focus-within 규칙.
 * 체크박스는 마우스를 올렸을 때·키보드 포커스가 들어왔을 때·하나라도 선택됐을 때만 보인다.
 */
export const HOME_ROW_CSS = `
.va-home-row:not(.va-row-selected):hover { background: #202020 !important; }
.va-home-row.va-row-selected:hover { background: #1d1d33 !important; }
.va-home-row .va-row-check { opacity: 0; transition: opacity 0.12s; }
.va-home-row:hover .va-row-check,
.va-home-row:focus-within .va-row-check,
.va-home-row.va-row-selecting .va-row-check { opacity: 1; }
.va-row-menu-item:hover, .va-row-menu-item:focus { background: #2a2a2a; outline: none; }
.va-row-menu-btn:hover, .va-row-menu-btn[aria-expanded="true"] { background: #2a2a2a; border-color: #3a3a3a; }
.va-side-item:not(.va-side-active):hover { background: #1a1a1a; }
.va-side-item .va-side-del { opacity: 0; transition: opacity 0.12s; }
.va-side-item:hover .va-side-del, .va-side-item:focus-within .va-side-del { opacity: 1; }
.va-side-del:hover { background: #3a1a1a !important; color: #f87171 !important; }
.va-home-search::-webkit-search-cancel-button { display: none; }
.va-move-item:hover, .va-move-item:focus, .va-sheet-item:hover, .va-sheet-item:focus { background: #2a2a2a; outline: none; }
.va-icon-btn:hover { background: #242424 !important; color: #fff !important; }
.va-home-row-touch { -webkit-touch-callout: none; -webkit-user-select: none; user-select: none; }
.va-home-row-touch input { -webkit-user-select: text; user-select: text; }
`;

/** DnD dataTransfer 에 담는 project_id 의 MIME 키. drop 시 이 값으로 드래그 대상을 식별. */
export const DND_PROJECT_MIME = "application/x-va-project-id";
