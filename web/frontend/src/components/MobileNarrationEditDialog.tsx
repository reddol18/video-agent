/**
 * MobileNarrationEditDialog — 모바일 검토 모드에서 나레이션을 길게 눌렀을 때 뜨는 수정 다이얼로그(#432).
 *
 * 화면만 담당한다. 실제 저장 / TTS 다시 만들기 / 자동 시간 맞춤 / 한 번에 하기는
 * 상위(MobileReviewView)가 lib/sceneNarrationOps.ts 의 공용 함수로 처리한다(데스크톱과 같은 경로).
 * 씬이 바뀌면 상위가 key 로 다시 마운트하므로 입력 중 내용은 씬 단위로 초기화된다.
 */
import { useEffect, useRef, useState } from "react";

interface Props {
  /** 머리글에 보일 씬 이름(예: "씬 3 / 12"). */
  sceneLabel: string;
  /** 열릴 때의 나레이션 텍스트. */
  initialText: string;
  /** 구간이 여러 개인 씬 — 이 입력은 첫 구간(seg_0)만 바꾼다는 안내를 띄운다. */
  multiSegment: boolean;
  /** 영상(clip)이 있는 씬인지 — 아니면 자동 시간 맞춤 버튼을 비활성화한다. */
  canAutoFit: boolean;
  /** 저장·TTS 등 작업 중이면 버튼을 잠근다. */
  busy: boolean;
  /** 작업 중 안내 문구(없으면 숨김). */
  statusText: string | null;
  onClose: () => void;
  onSave: (text: string) => void;
  onRegenTts: (text: string) => void;
  onAutoFit: (text: string) => void;
  onAll: (text: string) => void;
}

export default function MobileNarrationEditDialog({
  sceneLabel,
  initialText,
  multiSegment,
  canAutoFit,
  busy,
  statusText,
  onClose,
  onSave,
  onRegenTts,
  onAutoFit,
  onAll,
}: Props) {
  const [text, setText] = useState(initialText);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const dirty = text !== initialText;

  // 열리면 바로 입력할 수 있게 커서를 끝에 둔다.
  useEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.focus();
    const n = ta.value.length;
    try { ta.setSelectionRange(n, n); } catch { /* ignore */ }
  }, []);

  const close = () => {
    if (busy) return;
    if (dirty && !window.confirm("저장하지 않은 수정 내용이 있습니다. 닫을까요?")) return;
    onClose();
  };

  const empty = !text.trim();

  return (
    <div style={s.backdrop} role="dialog" aria-modal="true" aria-label="나레이션 수정">
      <div style={s.panel}>
        <div style={s.header}>
          <span style={s.title}>나레이션 수정 · {sceneLabel}</span>
          <button style={s.closeBtn} aria-label="닫기" onClick={close} disabled={busy}>
            ✕
          </button>
        </div>

        <textarea
          ref={taRef}
          style={s.textarea}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="나레이션 텍스트를 입력하세요"
          disabled={busy}
          rows={6}
        />
        {multiSegment && (
          <div style={s.note}>이 씬은 나레이션 구간이 여러 개입니다. 여기서 고치면 첫 구간만 바뀝니다.</div>
        )}
        {statusText && <div style={s.status}>{statusText}</div>}

        <button
          style={{ ...s.primaryBtn, ...(busy || empty ? s.btnDisabled : {}) }}
          onClick={() => onAll(text)}
          disabled={busy || empty}
        >
          한 번에 하기
          <span style={s.btnSub}>저장 → TTS 다시 만들기 → 시간 맞춤 → 미리보기</span>
        </button>

        <div style={s.row}>
          <button
            style={{ ...s.btn, ...(busy || !dirty ? s.btnDisabled : {}) }}
            onClick={() => onSave(text)}
            disabled={busy || !dirty}
          >
            저장
          </button>
          <button
            style={{ ...s.btn, ...(busy || empty ? s.btnDisabled : {}) }}
            onClick={() => onRegenTts(text)}
            disabled={busy || empty}
          >
            TTS 다시 만들기
          </button>
          <button
            style={{ ...s.btn, ...(busy || !canAutoFit ? s.btnDisabled : {}) }}
            onClick={() => onAutoFit(text)}
            disabled={busy || !canAutoFit}
          >
            자동 시간 맞춤
          </button>
        </div>
        {!canAutoFit && <div style={s.note}>자동 시간 맞춤은 영상(clip) 씬에서만 쓸 수 있습니다.</div>}
      </div>
    </div>
  );
}

const s: Record<string, React.CSSProperties> = {
  backdrop: {
    position: "fixed",
    inset: 0,
    zIndex: 60,
    background: "rgba(0,0,0,0.6)",
    display: "flex",
    alignItems: "flex-start",
    justifyContent: "center",
  },
  panel: {
    width: "100%",
    maxHeight: "100dvh",
    overflowY: "auto",
    boxSizing: "border-box",
    background: "#15151c",
    borderBottomLeftRadius: 14,
    borderBottomRightRadius: 14,
    padding: "4px 12px 14px",
    display: "flex",
    flexDirection: "column",
    gap: 10,
    color: "#e2e8f0",
  },
  header: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 },
  title: {
    flex: 1,
    minWidth: 0,
    fontSize: 15,
    fontWeight: 700,
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
  },
  closeBtn: {
    width: 44,
    height: 44,
    flexShrink: 0,
    background: "transparent",
    border: "none",
    color: "#e2e8f0",
    fontSize: 22,
    cursor: "pointer",
  },
  textarea: {
    width: "100%",
    boxSizing: "border-box",
    minHeight: 120,
    background: "#0f0f14",
    border: "1px solid #2f2f3d",
    borderRadius: 8,
    color: "#e2e8f0",
    fontSize: 16, // 16px 미만이면 iOS 가 입력 시 화면을 확대한다.
    lineHeight: 1.5,
    padding: 10,
    resize: "vertical",
  },
  note: { color: "#94a3b8", fontSize: 12, lineHeight: 1.4 },
  status: { color: "#38bdf8", fontSize: 13 },
  primaryBtn: {
    minHeight: 52,
    padding: "6px 12px",
    background: "#1d4ed8",
    border: "none",
    borderRadius: 10,
    color: "#fff",
    fontSize: 16,
    fontWeight: 700,
    cursor: "pointer",
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    gap: 2,
  },
  btnSub: { fontSize: 11, fontWeight: 400, opacity: 0.85 },
  row: { display: "flex", gap: 6 },
  btn: {
    flex: 1,
    minHeight: 44,
    padding: "0 6px",
    background: "transparent",
    border: "1px solid #2f2f3d",
    borderRadius: 10,
    color: "#e2e8f0",
    fontSize: 13,
    cursor: "pointer",
  },
  btnDisabled: { opacity: 0.4, cursor: "default" },
};
