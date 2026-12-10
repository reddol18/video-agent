import { useEffect, useId, useRef, useState } from "react";
import { homeStyles as styles } from "./homeStyles";

export interface RowMenuItem {
  label: string;
  onSelect: () => void;
  danger?: boolean;
  /** true 면 이 항목 위에 구분선. */
  separatorBefore?: boolean;
}

/**
 * #435 2단계 — 행의 ⋯ 오버플로 메뉴.
 * - 버튼: aria-haspopup="menu", aria-expanded, aria-controls.
 * - 열면 첫 항목에 포커스. ↑/↓/Home/End 로 이동, Esc 로 닫고 버튼으로 포커스 복귀, Tab·바깥 클릭으로 닫힘.
 * - 화면 아래쪽에 가까우면 위로 펼친다.
 * - 메뉴 안의 클릭·더블클릭·드래그가 행(열기·이름 바꾸기·드래그 이동)으로 번지지 않게 막는다.
 */
export default function RowMenu({
  header, items, label = "더 보기", isMobile = false, trigger, triggerStyle, title,
}: {
  header?: React.ReactNode;
  items: RowMenuItem[];
  label?: string;
  isMobile?: boolean;
  /** #435 6단계 — 버튼 안 내용(기본 "⋯"). 헤더 "+ 새로 만들기 ▾"의 ▾·모바일 헤더 ⋯ 에서 재사용. */
  trigger?: React.ReactNode;
  /** 버튼 스타일(기본 ⋯ 스타일 대신). */
  triggerStyle?: React.CSSProperties;
  /** 버튼 툴팁(기본 label). */
  title?: string;
}) {
  const [open, setOpen] = useState(false);
  const [dropUp, setDropUp] = useState(false);
  const wrapRef = useRef<HTMLSpanElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();

  function openMenu() {
    const r = btnRef.current?.getBoundingClientRect();
    // 메뉴 높이 대략 300px — 아래 공간이 모자라고 위 공간이 더 넓으면 위로.
    setDropUp(!!r && window.innerHeight - r.bottom < 300 && r.top > window.innerHeight - r.bottom);
    setOpen(true);
  }

  function close(focusButton: boolean) {
    setOpen(false);
    if (focusButton) btnRef.current?.focus();
  }

  // 열리면 첫 항목에 포커스 + 바깥 클릭 감지.
  useEffect(() => {
    if (!open) return;
    const first = menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]');
    first?.focus();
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

  function onMenuKeyDown(e: React.KeyboardEvent) {
    const els = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []);
    const idx = els.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close(true);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      els[(idx + 1) % els.length]?.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      els[(idx - 1 + els.length) % els.length]?.focus();
    } else if (e.key === "Home") {
      e.preventDefault();
      els[0]?.focus();
    } else if (e.key === "End") {
      e.preventDefault();
      els[els.length - 1]?.focus();
    } else if (e.key === "Tab") {
      setOpen(false);
    }
  }

  function onBtnKeyDown(e: React.KeyboardEvent) {
    if (e.key === "ArrowDown" && !open) {
      e.preventDefault();
      openMenu();
    } else if (e.key === "Escape" && open) {
      e.preventDefault();
      close(true);
    }
  }

  const stop = (e: React.SyntheticEvent) => e.stopPropagation();

  return (
    <span
      ref={wrapRef}
      style={styles.menuWrap}
      onClick={stop}
      onDoubleClick={stop}
      onKeyDown={stop}
      draggable={false}
      onDragStart={(e) => { e.preventDefault(); e.stopPropagation(); }}
    >
      <button
        ref={btnRef}
        type="button"
        className={triggerStyle ? undefined : "va-row-menu-btn"}
        style={triggerStyle ?? { ...styles.menuBtn, ...(isMobile ? styles.menuBtnMobile : {}) }}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={label}
        title={title ?? label}
        onClick={() => (open ? close(false) : openMenu())}
        onKeyDown={onBtnKeyDown}
      >
        {trigger ?? "⋯"}
      </button>
      {open && (
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-label={label}
          style={{ ...styles.menu, ...(dropUp ? { bottom: "100%", marginBottom: 4 } : { top: "100%", marginTop: 4 }) }}
          onKeyDown={onMenuKeyDown}
        >
          {header && <div style={styles.menuHeader}>{header}</div>}
          {items.map((it, i) => (
            <div key={i}>
              {it.separatorBefore && <div role="separator" style={styles.menuSep} />}
              <button
                type="button"
                role="menuitem"
                tabIndex={-1}
                className="va-row-menu-item"
                style={{ ...styles.menuItem, ...(it.danger ? styles.menuItemDanger : {}) }}
                onClick={() => {
                  setOpen(false);
                  it.onSelect();
                }}
              >
                {it.label}
              </button>
            </div>
          ))}
        </div>
      )}
    </span>
  );
}
