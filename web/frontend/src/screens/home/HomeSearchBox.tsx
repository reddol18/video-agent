import { useEffect, useRef } from "react";
import { homeStyles as styles } from "./homeStyles";

/** 지금 포커스가 글을 입력받는 곳인지(그때는 "/" 단축키를 무시한다). */
function isTypingTarget(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName;
  if (tag === "INPUT") {
    const type = (el as HTMLInputElement).type;
    return !["checkbox", "radio", "button", "submit", "reset", "range", "color", "file"].includes(type);
  }
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  return (el as HTMLElement).isContentEditable === true;
}

/**
 * #435 4단계 — 홈 검색창.
 * - 데스크톱: "/" 키로 포커스(다른 입력 중이거나 Ctrl/Alt/Meta 조합이면 무시).
 * - Esc: 검색어가 있으면 지우고, 비어 있으면 포커스를 놓는다.
 */
export default function HomeSearchBox({
  value, onChange, isMobile, autoFocus = false,
}: {
  value: string;
  onChange: (q: string) => void;
  isMobile: boolean;
  /** #435 6단계 — 모바일 헤더 🔍 로 펼쳤을 때 바로 입력하도록. */
  autoFocus?: boolean;
}) {
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (autoFocus) inputRef.current?.focus();
    // 마운트 시 한 번만.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (isMobile) return;
    function onKey(e: KeyboardEvent) {
      if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey || e.isComposing || e.defaultPrevented) return;
      const active = document.activeElement;
      if (isTypingTarget(active)) return;
      // 모달(ui.confirm/prompt, 템플릿·효과음 모달 등) 안의 버튼에 포커스가 있으면 뒤쪽 홈 검색창으로
      // 포커스를 빼앗지 않는다 — 포커스가 없거나(body) 홈 본문([data-home-inner]) 안일 때만 받는다.
      if (active && active !== document.body && !active.closest("[data-home-inner]")) return;
      if (document.querySelector('[role="dialog"], [aria-modal="true"]')) return;
      e.preventDefault();
      inputRef.current?.focus();
      inputRef.current?.select();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isMobile]);

  return (
    <div style={{ ...styles.searchWrap, ...(isMobile ? styles.searchWrapMobile : {}) }} role="search">
      <span style={styles.searchIcon} aria-hidden="true">🔍</span>
      <input
        ref={inputRef}
        type="search"
        className="va-home-search"
        style={styles.searchInput}
        value={value}
        placeholder={isMobile ? "프로젝트 검색" : "프로젝트 검색 (이름·시리즈)"}
        aria-label="프로젝트 검색"
        autoComplete="off"
        spellCheck={false}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            if (value) onChange("");
            else inputRef.current?.blur();
          }
        }}
      />
      {value ? (
        <button
          type="button"
          style={styles.searchClearBtn}
          onClick={() => { onChange(""); inputRef.current?.focus(); }}
          aria-label="검색어 지우기"
          title="검색어 지우기 (Esc)"
        >
          ✕
        </button>
      ) : (
        !isMobile && <span style={styles.searchKeyHint} aria-hidden="true">/</span>
      )}
    </div>
  );
}
