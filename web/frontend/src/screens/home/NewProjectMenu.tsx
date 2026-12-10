import { useState } from "react";
import RowMenu, { type RowMenuItem } from "./RowMenu";
import BottomSheet from "./BottomSheet";
import { homeStyles as styles } from "./homeStyles";

export interface NewProjectActions {
  /** F1 — 새 프로젝트(설정 마법사). */
  onNewProject: () => void;
  /** F3 — 템플릿으로 만들기(TemplatePickerModal 열기). */
  onFromTemplate: () => void;
  /** F2 — footage 스튜디오로 시작(이름 + 시리즈 입력). */
  onNewStudio: () => void;
}

/**
 * #435 6단계 — 데스크톱 헤더 "+ 새로 만들기 ▾" 분할 버튼.
 * 본체 = 새 프로젝트(F1). ▾ = role="menu"(키보드 ↑↓·Esc·바깥 클릭으로 닫힘 — RowMenu 재사용).
 * extraItems — 목록이 비어 사이드바가 없을 때 "새 시리즈"(F4)를 잃지 않도록 덧붙이는 항목.
 */
export function NewProjectSplitButton({
  onNewProject, onFromTemplate, onNewStudio, extraItems = [],
}: NewProjectActions & { extraItems?: RowMenuItem[] }) {
  const items: RowMenuItem[] = [
    { label: "새 프로젝트", onSelect: onNewProject },
    { label: "📐 템플릿으로 만들기", onSelect: onFromTemplate },
    { label: "footage 스튜디오로 시작", onSelect: onNewStudio },
    ...extraItems,
  ];
  return (
    <div style={styles.splitWrap}>
      <button type="button" style={styles.splitMain} onClick={onNewProject} title="새 영상 프로젝트 만들기">
        + 새로 만들기
      </button>
      <RowMenu
        items={items}
        label="새로 만들기 방법 고르기"
        title="새 프로젝트 / 템플릿 / footage 스튜디오"
        trigger={<span aria-hidden="true">▾</span>}
        triggerStyle={styles.splitToggle}
      />
    </div>
  );
}

/**
 * #435 6단계 — 모바일 오른쪽 아래 FAB "+ 새로 만들기" → 바텀시트(새 프로젝트 / 템플릿 / 스튜디오 프로젝트).
 * hidden — 선택 모드 등 아래 고정 막대가 있을 때 숨긴다.
 */
export function NewProjectFab({
  onNewProject, onFromTemplate, onNewStudio, hidden = false,
}: NewProjectActions & { hidden?: boolean }) {
  const [open, setOpen] = useState(false);
  // 시트를 먼저 닫고 동작 실행(ui.prompt·템플릿 모달이 시트 위에 겹치지 않게).
  const run = (fn: () => void) => () => {
    setOpen(false);
    fn();
  };
  return (
    <>
      {!hidden && (
        <button
          type="button"
          style={styles.fab}
          onClick={() => setOpen(true)}
          aria-haspopup="dialog"
          aria-expanded={open}
        >
          + 새로 만들기
        </button>
      )}
      <BottomSheet open={open} onClose={() => setOpen(false)} title="새로 만들기">
        <button type="button" className="va-sheet-item" style={styles.sheetItem} onClick={run(onNewProject)}>
          <span aria-hidden="true">🎬</span> 새 프로젝트
          <span style={styles.sheetItemSub}>설정 마법사</span>
        </button>
        <button type="button" className="va-sheet-item" style={styles.sheetItem} onClick={run(onFromTemplate)}>
          <span aria-hidden="true">📐</span> 템플릿으로 만들기
        </button>
        <button type="button" className="va-sheet-item" style={styles.sheetItem} onClick={run(onNewStudio)}>
          <span aria-hidden="true">🎞</span> 스튜디오 프로젝트
          <span style={styles.sheetItemSub}>footage 스튜디오</span>
        </button>
      </BottomSheet>
    </>
  );
}
