import { useEffect, useId, useRef, useState } from "react";
import type { SeriesNavEntry } from "../../lib/homeView";
import BottomSheet from "./BottomSheet";
import { homeStyles as styles } from "./homeStyles";

/**
 * 이동 대상 선택. target = 시리즈명(""이면 미편성). isNew = 목록에 없던 이름을 새로 입력함.
 */
export type MoveToSeriesPick = (target: string, isNew: boolean) => void;

/**
 * #435 8단계 — "시리즈로 이동" 공통 내용: 기존 시리즈 목록 + "미편성으로" + 새 시리즈 이름 입력.
 * 데스크톱 팝오버와 모바일 바텀시트가 함께 쓴다.
 */
function MoveToSeriesPanel({
  series, onPick, isMobile,
}: {
  series: SeriesNavEntry[];
  onPick: MoveToSeriesPick;
  isMobile: boolean;
}) {
  const [newName, setNewName] = useState("");
  const itemStyle = { ...styles.moveItem, ...(isMobile ? styles.moveItemMobile : {}) };

  function submitNew() {
    const name = newName.trim();
    if (!name) return;
    onPick(name, !series.some((s) => s.name === name));
  }

  return (
    <div style={styles.moveList}>
      {series.map((s) => (
        <button
          key={s.name}
          type="button"
          className="va-move-item"
          style={itemStyle}
          onClick={() => onPick(s.name, false)}
        >
          <span aria-hidden="true">📁</span>
          <span style={styles.moveItemName}>{s.name}</span>
          <span style={styles.moveItemCount}>{s.count}</span>
        </button>
      ))}
      <div role="separator" style={styles.menuSep} />
      <button type="button" className="va-move-item" style={itemStyle} onClick={() => onPick("", false)}>
        <span aria-hidden="true">📂</span>
        <span style={styles.moveItemName}>미편성으로</span>
      </button>
      <div role="separator" style={styles.menuSep} />
      <div style={styles.moveNewRow}>
        <input
          style={{ ...styles.moveNewInput, ...(isMobile ? { fontSize: 16, padding: "10px" } : {}) }}
          value={newName}
          placeholder="새 시리즈 이름"
          aria-label="새 시리즈 이름"
          onChange={(e) => setNewName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              submitNew();
            }
          }}
        />
        <button
          type="button"
          style={{ ...styles.moveNewBtn, ...(isMobile ? { padding: "10px 14px", fontSize: 14 } : {}) }}
          onClick={submitNew}
          disabled={!newName.trim()}
        >
          만들고 이동
        </button>
      </div>
    </div>
  );
}

/**
 * #435 8단계 — 데스크톱 선택 막대의 "시리즈로 이동 ▾" 버튼 + 팝오버(role="dialog", 비모달).
 * Esc(버튼으로 포커스 복귀)·바깥 클릭으로 닫힌다. 열리면 첫 항목에 포커스.
 */
export function MoveToSeriesPopover({
  series, onPick, count,
}: {
  series: SeriesNavEntry[];
  onPick: MoveToSeriesPick;
  /** 선택된 개수(라벨용). */
  count: number;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const panelId = useId();

  useEffect(() => {
    if (!open) return;
    panelRef.current?.querySelector<HTMLElement>("button, input")?.focus();
    function onDocDown(e: MouseEvent | TouchEvent) {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener("mousedown", onDocDown);
    document.addEventListener("touchstart", onDocDown);
    return () => {
      document.removeEventListener("mousedown", onDocDown);
      document.removeEventListener("touchstart", onDocDown);
    };
  }, [open]);

  return (
    <div
      ref={wrapRef}
      style={styles.popoverWrap}
      onKeyDown={(e) => {
        // 팝오버 안 키 입력이 홈 단축키("/")로 번지지 않게.
        e.stopPropagation();
        if (e.key === "Escape" && open) {
          e.preventDefault();
          setOpen(false);
          btnRef.current?.focus();
        }
      }}
    >
      <button
        ref={btnRef}
        type="button"
        style={styles.selectMoveBtn}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen((v) => !v)}
        title={`선택한 ${count}개를 시리즈로 이동`}
      >
        시리즈로 이동 ▾
      </button>
      {open && (
        <div ref={panelRef} id={panelId} role="dialog" aria-label="이동할 시리즈 고르기" style={styles.popover}>
          <MoveToSeriesPanel
            series={series}
            isMobile={false}
            onPick={(target, isNew) => {
              setOpen(false);
              onPick(target, isNew);
            }}
          />
        </div>
      )}
    </div>
  );
}

/** #435 8단계 — 모바일: 시리즈 고르기 바텀시트. */
export function MoveToSeriesSheet({
  open, onClose, series, onPick, count,
}: {
  open: boolean;
  onClose: () => void;
  series: SeriesNavEntry[];
  onPick: MoveToSeriesPick;
  count: number;
}) {
  return (
    <BottomSheet open={open} onClose={onClose} title={`${count}개를 시리즈로 이동`}>
      <MoveToSeriesPanel
        series={series}
        isMobile
        onPick={(target, isNew) => {
          onClose();
          onPick(target, isNew);
        }}
      />
    </BottomSheet>
  );
}
