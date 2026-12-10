import { useEffect, useRef } from "react";
import { homeStyles as styles } from "./homeStyles";

const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), [href], select, textarea, [tabindex]:not([tabindex="-1"])';

/**
 * #435 6·8단계 — 모바일 바텀시트(공통).
 * - role="dialog" + aria-modal="true" → 홈 검색 "/" 단축키 차단 조건과 같은 규약을 따른다.
 * - Esc·바깥(어두운 배경) 누르기로 닫힘. 열리면 첫 항목에 포커스, 닫히면 열기 전 포커스로 복귀.
 * - Tab 은 시트 안에서만 돈다.
 */
export default function BottomSheet({
  open, onClose, title, children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: React.ReactNode;
}) {
  const sheetRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const prevFocus = document.activeElement as HTMLElement | null;
    const first = sheetRef.current?.querySelector<HTMLElement>(FOCUSABLE);
    first?.focus();
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (e.key === "Tab" && sheetRef.current) {
        const els = Array.from(sheetRef.current.querySelectorAll<HTMLElement>(FOCUSABLE));
        if (els.length === 0) return;
        const firstEl = els[0];
        const lastEl = els[els.length - 1];
        if (e.shiftKey && document.activeElement === firstEl) {
          e.preventDefault();
          lastEl.focus();
        } else if (!e.shiftKey && document.activeElement === lastEl) {
          e.preventDefault();
          firstEl.focus();
        }
      }
    }
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      // 닫힌 뒤 다른 모달(ui.prompt 등)이 포커스를 가져가지 않았을 때만 되돌린다.
      if (prevFocus && (document.activeElement === document.body || sheetRef.current?.contains(document.activeElement))) {
        prevFocus.focus?.();
      }
    };
  }, [open]);

  if (!open) return null;
  return (
    <div
      style={styles.sheetBackdrop}
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div ref={sheetRef} role="dialog" aria-modal="true" aria-label={title} style={styles.sheet}>
        <div style={styles.sheetGrip} aria-hidden="true" />
        <div style={styles.sheetTitle}>{title}</div>
        {children}
      </div>
    </div>
  );
}
