/**
 * SceneCommentEditor — 씬 편집 지시 코멘트 UI
 *
 * 김감독이 씬에 "여기 컷 더 짧게" 같은 편집 지시를 남기면 서버에 저장되고,
 * 나중에 클로드 에이전트가 open 코멘트를 읽어 수정한 뒤 완료 처리한다.
 * 완료된 코멘트는 삭제되지 않고 접힌 이력으로 남는다.
 *
 * 구성:
 *  - 입력창 (Enter 저장 / Shift+Enter 줄바꿈)
 *  - 열린 코멘트 목록 (수정 · 삭제)
 *  - "완료된 코멘트 N건" 접기 토글 → 펼치면 처리 메모 + 처리 시각
 *
 * 서버가 진실의 원천이다. 이 컴포넌트는 자체 API 호출로 코멘트를 CRUD 하고,
 * 결과를 onCommentsChange 로 올려보내 상위(zustand/IndexedDB)와 동기화한다.
 * 코멘트는 렌더 결과에 영향을 주지 않으므로 preview-cache 무효화가 필요 없다.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { CommentImage, FootageAsset, SceneComment } from "../types";
import {
  createSceneComment,
  deleteSceneComment,
  getStudioAssets,
  reopenSceneComment,
  resolveSceneComment,
  updateSceneComment,
  uploadCommentImage,
} from "../api/client";

interface Props {
  projectId: string;
  sceneId: number;
  comments: SceneComment[];
  /** 서버 반영 후 최신 목록을 상위로 전달 (zustand + IndexedDB 동기화용). */
  onCommentsChange: (comments: SceneComment[]) => void;
  /** 모바일 검토 모드 전용 옵션. 주어지면 하단 고정 입력창 배치로 렌더한다(데스크톱은 미지정). */
  mobile?: MobileCommentOptions;
  /**
   * #429 — 레퍼런스로 첨부할 수 있는 이미지 자산 목록(Alt+I / 🖼 자산 버튼).
   * 미지정이면 선택 팝업을 열 때 studio assets API 로 받아 asset_type==="image" 만 쓴다.
   */
  imageAssets?: FootageAsset[];
}

/** 모바일 검토 모드에서 입력창 옆 버튼(⏱ 현재 시각 · 📷 현재 프레임)이 쓰는 연결 고리. */
export interface MobileCommentOptions {
  /** 미리보기 현재 재생 위치(초). 미리보기가 없으면 null. */
  getCurrentTimeSec: () => number | null;
  /** 미리보기 현재 프레임 캡처. 실패 시 null. */
  captureFrame: () => Promise<Blob | null>;
  /** 화면 하단에서 입력창을 띄울 거리(px) — 키보드 높이 보정용. */
  bottomInset: number;
  /** 하단 고정 입력창 높이가 바뀌면 알린다(상위가 본문 아래 여백을 맞추도록). */
  onInputBarHeightChange?: (heightPx: number) => void;
}

/** 초 → "[m:ss.s]" 형태의 시각 표기. */
export function formatTimeTag(sec: number): string {
  const t = Math.max(0, Math.round(sec * 10) / 10);
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  return `[${m}:${s.toFixed(1).padStart(4, "0")}]`;
}

/** ISO8601 → "3월 5일 14:22" 형태의 짧은 로컬 표기. */
function formatWhen(iso?: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getMonth() + 1}월 ${d.getDate()}일 ${String(d.getHours()).padStart(2, "0")}:${String(
    d.getMinutes(),
  ).padStart(2, "0")}`;
}

export default function SceneCommentEditor({
  projectId,
  sceneId,
  comments,
  onCommentsChange,
  mobile,
  imageAssets,
}: Props) {
  const [draft, setDraft] = useState("");
  const [historyOpen, setHistoryOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 수정 중인 코멘트 id + 편집 텍스트
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState("");
  // 아직 저장되지 않은(작성 중) 코멘트에 붙인 이미지들. 저장 시 함께 올라간다.
  const [draftImages, setDraftImages] = useState<CommentImage[]>([]);
  const [uploading, setUploading] = useState(false);
  const draftRef = useRef<HTMLTextAreaElement>(null);
  // ── 모바일 검토 모드 전용 상태(데스크톱에서는 쓰이지 않는다) ──
  const [openListExpanded, setOpenListExpanded] = useState(true);
  const [capturing, setCapturing] = useState(false);
  const mobileBarRef = useRef<HTMLDivElement>(null);
  const galleryInputRef = useRef<HTMLInputElement>(null);
  const onBarHeightChange = mobile?.onInputBarHeightChange;
  const isMobile = !!mobile;

  // 하단 고정 입력창 높이를 상위에 알린다 — 본문이 입력창 뒤로 숨지 않도록.
  useEffect(() => {
    if (!isMobile || !onBarHeightChange) return;
    const el = mobileBarRef.current;
    if (!el) return;
    onBarHeightChange(el.offsetHeight);
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => onBarHeightChange(el.offsetHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, [isMobile, onBarHeightChange]);

  const open = useMemo(() => comments.filter((c) => c.status === "open"), [comments]);
  const done = useMemo(() => comments.filter((c) => c.status === "done"), [comments]);

  /** API 호출을 감싸 busy/error 를 일관되게 처리한다. */
  async function run(fn: () => Promise<SceneComment[]>) {
    setBusy(true);
    setError(null);
    try {
      onCommentsChange(await fn());
    } catch (e) {
      const detail = (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail;
      setError(detail || "코멘트 처리에 실패했습니다");
    } finally {
      setBusy(false);
    }
  }

  /** 커서 위치에 자리표시자를 끼워 넣는다. 커서를 못 읽으면 끝에 덧붙인다. */
  function insertPlaceholder(token: string) {
    const el = draftRef.current;
    setDraft((prev) => {
      if (!el) return prev ? `${prev} ${token}` : token;
      const start = el.selectionStart ?? prev.length;
      const end = el.selectionEnd ?? prev.length;
      const before = prev.slice(0, start);
      const after = prev.slice(end);
      // 앞뒤로 공백을 한 칸씩 보장해 "짧게[이미지1]처럼" 붙는 것을 막는다.
      const lead = before && !/\s$/.test(before) ? " " : "";
      const tail = after && !/^\s/.test(after) ? " " : "";
      const next = `${before}${lead}${token}${tail}${after}`;
      const caret = before.length + lead.length + token.length;
      requestAnimationFrame(() => {
        el.focus();
        try { el.setSelectionRange(caret, caret); } catch { /* ignore */ }
      });
      return next;
    });
  }

  /** 클립보드/드롭으로 들어온 이미지들을 업로드하고 본문에 자리표시자를 넣는다. */
  async function attachImages(files: (File | Blob)[]) {
    if (!files.length || uploading) return;
    setUploading(true);
    setError(null);
    try {
      for (const f of files) {
        const img = await uploadCommentImage(projectId, sceneId, f);
        setDraftImages((prev) => [...prev, img]);
        insertPlaceholder(`[이미지${img.index}]`);
      }
    } catch (e) {
      const detail = (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail;
      setError(detail || "이미지 업로드에 실패했습니다");
    } finally {
      setUploading(false);
    }
  }

  // ── #429 이미지 자산을 레퍼런스로 첨부 (Alt+I / 🖼 자산 버튼) ──
  const [pickerOpen, setPickerOpen] = useState(false);
  const [fetchedAssets, setFetchedAssets] = useState<FootageAsset[] | null>(null);
  const [pickerLoading, setPickerLoading] = useState(false);

  const pickerList = useMemo(
    () => (imageAssets ?? fetchedAssets ?? []).filter((a) => a.asset_type === "image"),
    [imageAssets, fetchedAssets],
  );

  async function openAssetPicker() {
    if (busy || uploading) return;
    setPickerOpen(true);
    if (imageAssets) return;
    setPickerLoading(true);
    try {
      const all = await getStudioAssets(projectId);
      setFetchedAssets(all.filter((a) => a.asset_type === "image"));
    } catch {
      setError("이미지 자산 목록을 불러오지 못했습니다");
      setFetchedAssets([]);
    } finally {
      setPickerLoading(false);
    }
  }

  function closeAssetPicker() {
    setPickerOpen(false);
    requestAnimationFrame(() => draftRef.current?.focus());
  }

  /** 자산 원본 이미지를 받아 기존 첨부 경로(attachImages → uploadCommentImage)로 넘긴다. */
  async function attachAsset(a: FootageAsset) {
    setPickerOpen(false);
    setError(null);
    try {
      const res = await fetch(`/api/projects/${projectId}/footage/${encodeURIComponent(a.filename)}/stream`);
      if (!res.ok) throw new Error(String(res.status));
      const blob = await res.blob();
      await attachImages([new File([blob], a.filename, { type: blob.type || "image/jpeg" })]);
    } catch {
      setError(`이미지 자산을 불러오지 못했습니다: ${a.label || a.filename}`);
    }
  }

  /** 입력창 키 처리 — Alt+I 로 자산 선택 팝업. Mac Option+I 데드키 입력도 막기 위해 code 로 판별. */
  function handleAssetShortcut(e: React.KeyboardEvent<HTMLTextAreaElement>): boolean {
    if (e.altKey && !e.ctrlKey && !e.metaKey && e.code === "KeyI") {
      e.preventDefault();
      void openAssetPicker();
      return true;
    }
    return false;
  }

  const assetPicker = pickerOpen ? (
    <ImageAssetPopup
      projectId={projectId}
      assets={pickerList}
      loading={pickerLoading}
      onPick={(a) => void attachAsset(a)}
      onClose={closeAssetPicker}
    />
  ) : null;

  function handlePaste(e: React.ClipboardEvent<HTMLTextAreaElement>) {
    const items = Array.from(e.clipboardData?.items || []);
    const imgs = items
      .filter((it) => it.kind === "file" && it.type.startsWith("image/"))
      .map((it) => it.getAsFile())
      .filter((f): f is File => !!f);
    if (!imgs.length) return; // 순수 텍스트 붙여넣기는 기본 동작 유지
    e.preventDefault();
    void attachImages(imgs);
  }

  async function handleAdd() {
    const text = draft.trim();
    if (!text || busy) return;
    await run(async () => {
      const created = await createSceneComment(projectId, sceneId, text, draftImages);
      setDraft("");
      setDraftImages([]);
      return [...comments, created];
    });
  }

  async function handleSaveEdit(id: string) {
    const text = editingText.trim();
    if (!text || busy) return;
    await run(async () => {
      const updated = await updateSceneComment(projectId, sceneId, id, text);
      setEditingId(null);
      return comments.map((c) => (c.id === id ? updated : c));
    });
  }

  async function handleResolve(id: string) {
    await run(async () => {
      const updated = await resolveSceneComment(projectId, sceneId, id, { resolvedBy: "user" });
      return comments.map((c) => (c.id === id ? updated : c));
    });
  }

  async function handleReopen(id: string) {
    await run(async () => {
      const updated = await reopenSceneComment(projectId, sceneId, id);
      return comments.map((c) => (c.id === id ? updated : c));
    });
  }

  async function handleDelete(id: string) {
    if (!window.confirm("이 코멘트를 삭제할까요? 처리 이력도 함께 사라집니다.")) return;
    await run(async () => {
      await deleteSceneComment(projectId, sceneId, id);
      return comments.filter((c) => c.id !== id);
    });
  }

  // ── 모바일 검토 모드 — 같은 상태/API 핸들러를 쓰고 배치만 다르다 ──
  if (mobile) {
    const insertTimeTag = () => {
      const sec = mobile.getCurrentTimeSec();
      if (sec == null) {
        setError("미리보기가 아직 준비되지 않았습니다");
        return;
      }
      const tag = formatTimeTag(sec);
      setDraft((prev) => (prev ? `${tag} ${prev}` : `${tag} `));
      const el = draftRef.current;
      requestAnimationFrame(() => {
        if (!el) return;
        el.focus();
        const end = el.value.length;
        try { el.setSelectionRange(end, end); } catch { /* ignore */ }
      });
    };
    const attachCurrentFrame = async () => {
      if (capturing || uploading) return;
      setCapturing(true);
      setError(null);
      try {
        const blob = await mobile.captureFrame();
        if (!blob) {
          setError("현재 프레임을 캡처하지 못했습니다");
          return;
        }
        await attachImages([blob]);
      } finally {
        setCapturing(false);
      }
    };
    const draftRows = Math.min(4, Math.max(1, draft.split("\n").length));
    const canSend = !!draft.trim() && !busy && !uploading;

    return (
      <div style={m.container}>
        {/* 열린 편집 지시 — 접고 펼 수 있다 */}
        <button style={m.sectionToggle} onClick={() => setOpenListExpanded((v) => !v)}>
          <span style={styles.caret}>{openListExpanded ? "▾" : "▸"}</span>
          열린 편집 지시 {open.length}건
        </button>
        {openListExpanded && open.length === 0 && (
          <div style={m.emptyHint}>아직 남긴 지시가 없습니다. 아래 입력창에 적어 보내세요.</div>
        )}
        {openListExpanded &&
          open.map((c) =>
            editingId === c.id ? (
              <div key={c.id} style={styles.editRow}>
                <textarea
                  style={{ ...styles.input, ...m.textInput }}
                  value={editingText}
                  onChange={(e) => setEditingText(e.target.value)}
                  rows={3}
                  autoFocus
                />
                <div style={styles.editActions}>
                  <button style={{ ...styles.btnPrimary, ...m.touchBtn }} onClick={() => handleSaveEdit(c.id)} disabled={busy}>
                    저장
                  </button>
                  <button style={{ ...styles.btnGhost, ...m.touchBtn }} onClick={() => setEditingId(null)} disabled={busy}>
                    취소
                  </button>
                </div>
              </div>
            ) : (
              <div key={c.id} style={{ ...styles.openItem, ...m.openItem }}>
                <span style={{ ...styles.openBody, ...m.openBody }}>
                  {c.body}
                  {(c.images?.length ?? 0) > 0 && (
                    <span style={styles.savedThumbRow}>
                      {c.images!.map((img) => (
                        <a key={img.id} href={img.url} target="_blank" rel="noreferrer" style={styles.thumbWrap}>
                          <img src={img.url} alt={`이미지${img.index}`} style={styles.thumb} />
                          <span style={styles.thumbBadge}>{img.index}</span>
                        </a>
                      ))}
                    </span>
                  )}
                </span>
                <span style={styles.itemActions}>
                  <button style={m.iconBtn} title="완료 처리" aria-label="완료 처리" onClick={() => handleResolve(c.id)} disabled={busy}>
                    ✓
                  </button>
                  <button
                    style={m.iconBtn}
                    title="수정"
                    aria-label="수정"
                    onClick={() => {
                      setEditingId(c.id);
                      setEditingText(c.body);
                    }}
                    disabled={busy}
                  >
                    ✎
                  </button>
                  <button style={m.iconBtn} title="삭제" aria-label="삭제" onClick={() => handleDelete(c.id)} disabled={busy}>
                    ✕
                  </button>
                </span>
              </div>
            ),
          )}

        {/* 완료 이력 — 기본 숨김 */}
        {done.length > 0 && (
          <>
            <button style={m.sectionToggle} onClick={() => setHistoryOpen((v) => !v)}>
              <span style={styles.caret}>{historyOpen ? "▾" : "▸"}</span>
              완료된 지시 {done.length}건
            </button>
            {historyOpen &&
              done.map((c) => (
                <div key={c.id} style={styles.doneItem}>
                  <div style={styles.doneBodyRow}>
                    <span style={{ ...styles.doneBody, fontSize: 13 }}>{c.body}</span>
                    <span style={styles.itemActions}>
                      <button style={m.iconBtn} title="다시 열기" aria-label="다시 열기" onClick={() => handleReopen(c.id)} disabled={busy}>
                        ↩
                      </button>
                    </span>
                  </div>
                  <div style={styles.doneMeta}>
                    {c.resolved_by === "agent" ? "🤖 에이전트" : "👤 직접"} 처리 · {formatWhen(c.resolved_at)}
                  </div>
                  {c.resolution_note && <div style={styles.doneNote}>↳ {c.resolution_note}</div>}
                </div>
              ))}
          </>
        )}

        {/* 하단 고정 입력창 — bottomInset 으로 키보드 위에 붙는다 */}
        <div ref={mobileBarRef} style={{ ...m.bar, bottom: mobile.bottomInset }}>
          {(draftImages.length > 0 || uploading || capturing) && (
            <div style={styles.thumbRow}>
              {draftImages.map((img) => (
                <div key={img.id} style={styles.thumbWrap}>
                  <img src={img.url} alt={`이미지${img.index}`} style={{ ...styles.thumb, width: 44, height: 44 }} />
                  <span style={styles.thumbBadge}>{img.index}</span>
                  <button
                    style={{ ...styles.thumbRemove, ...m.thumbRemove }}
                    aria-label="이미지 빼기"
                    onClick={() => {
                      setDraftImages((prev) => prev.filter((x) => x.id !== img.id));
                      setDraft((prev) => prev.replace(new RegExp(`\\s*\\[이미지${img.index}\\]`, "g"), ""));
                    }}
                    disabled={busy || uploading}
                  >
                    ✕
                  </button>
                </div>
              ))}
              {(uploading || capturing) && <span style={styles.uploadingHint}>올리는 중…</span>}
            </div>
          )}
          {error && <div style={styles.error}>{error}</div>}
          <div style={m.barRow}>
            <button style={m.barBtn} title="현재 프레임 첨부" aria-label="현재 프레임 첨부" onClick={() => void attachCurrentFrame()} disabled={busy || uploading || capturing}>
              📷
            </button>
            <button style={m.barBtn} title="사진첩에서 고르기" aria-label="사진첩에서 고르기" onClick={() => galleryInputRef.current?.click()} disabled={busy || uploading}>
              🖼
            </button>
            <button
              style={m.barBtn}
              title="이미지 자산에서 고르기 (Alt+I)"
              aria-label="이미지 자산에서 고르기"
              onClick={() => void openAssetPicker()}
              disabled={busy || uploading}
            >
              🗂
            </button>
            <button style={m.barBtn} title="현재 시각 넣기" aria-label="현재 시각 넣기" onClick={insertTimeTag} disabled={busy}>
              ⏱
            </button>
            <textarea
              ref={draftRef}
              style={{ ...styles.input, ...m.textInput, ...m.barInput }}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onPaste={handlePaste}
              onKeyDown={(e) => { handleAssetShortcut(e); }}
              rows={draftRows}
              placeholder="편집 지시 입력…"
              disabled={busy}
            />
            <button
              style={{ ...m.sendBtn, ...(canSend ? {} : m.sendBtnDisabled) }}
              aria-label="보내기"
              onClick={() => void handleAdd()}
              disabled={!canSend}
            >
              ↑
            </button>
          </div>
          <input
            ref={galleryInputRef}
            type="file"
            accept="image/*"
            multiple
            style={{ display: "none" }}
            onChange={(e) => {
              const imgs = Array.from(e.target.files || []).filter((f) => f.type.startsWith("image/"));
              e.target.value = "";
              if (imgs.length) void attachImages(imgs);
            }}
          />
        </div>
        {assetPicker}
      </div>
    );
  }

  return (
    <div
      style={styles.container}
      // dnd-kit 이 카드 전체 드래그를 가로채지 않도록 자체 영역에서 stopPropagation
      onClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div style={styles.header}>
        <span style={styles.headerLabel}>편집 지시</span>
        <span style={styles.headerHint}>
          {open.length > 0 ? `처리 대기 ${open.length}건` : "Enter 저장 · Shift+Enter 줄바꿈"}
        </span>
      </div>

      {/* 열린 코멘트 — 에이전트가 처리할 작업 목록 */}
      {open.map((c) =>
        editingId === c.id ? (
          <div key={c.id} style={styles.editRow}>
            <textarea
              style={styles.input}
              value={editingText}
              onChange={(e) => setEditingText(e.target.value)}
              rows={2}
              autoFocus
            />
            <div style={styles.editActions}>
              <button style={styles.btnPrimary} onClick={() => handleSaveEdit(c.id)} disabled={busy}>
                저장
              </button>
              <button style={styles.btnGhost} onClick={() => setEditingId(null)} disabled={busy}>
                취소
              </button>
            </div>
          </div>
        ) : (
          <div key={c.id} style={styles.openItem}>
            <span style={styles.bullet}>●</span>
            <span style={styles.openBody}>
              {c.body}
              {(c.images?.length ?? 0) > 0 && (
                <span style={styles.savedThumbRow}>
                  {c.images!.map((img) => (
                    <a
                      key={img.id}
                      href={img.url}
                      target="_blank"
                      rel="noreferrer"
                      style={styles.thumbWrap}
                      title={`[이미지${img.index}] — 새 탭으로 열기`}
                    >
                      <img src={img.url} alt={`이미지${img.index}`} style={styles.thumb} />
                      <span style={styles.thumbBadge}>{img.index}</span>
                    </a>
                  ))}
                </span>
              )}
            </span>
            <span style={styles.itemActions}>
              <button
                style={styles.iconBtn}
                title="완료 처리"
                onClick={() => handleResolve(c.id)}
                disabled={busy}
              >
                ✓
              </button>
              <button
                style={styles.iconBtn}
                title="수정"
                onClick={() => {
                  setEditingId(c.id);
                  setEditingText(c.body);
                }}
                disabled={busy}
              >
                ✎
              </button>
              <button style={styles.iconBtn} title="삭제" onClick={() => handleDelete(c.id)} disabled={busy}>
                ✕
              </button>
            </span>
          </div>
        ),
      )}

      {/* 새 코멘트 입력 — 이미지 붙여넣기(Ctrl/Cmd+V)·드롭, Alt+I 이미지 자산 첨부 지원 */}
      <div style={styles.inputRow}>
      <textarea
        ref={draftRef}
        style={{ ...styles.input, flex: 1, minWidth: 0 }}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onPaste={handlePaste}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          const imgs = Array.from(e.dataTransfer?.files || []).filter((f) => f.type.startsWith("image/"));
          if (!imgs.length) return;
          e.preventDefault();
          void attachImages(imgs);
        }}
        onKeyDown={(e) => {
          if (handleAssetShortcut(e)) return;
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            void handleAdd();
          }
        }}
        rows={2}
        placeholder="편집 지시 남기기 (예: 컷을 더 짧게 / 이미지 붙여넣기 Ctrl+V · Alt+I: 이미지 자산)"
        disabled={busy}
      />
      <button
        style={styles.assetBtn}
        title="이미지 자산에서 고르기 (Alt+I)"
        onClick={() => void openAssetPicker()}
        disabled={busy || uploading}
      >
        🖼 자산
      </button>
      </div>
      {assetPicker}

      {/* 작성 중 붙임 이미지 — 번호가 본문의 [이미지N] 과 대응 */}
      {(draftImages.length > 0 || uploading) && (
        <div style={styles.thumbRow}>
          {draftImages.map((img) => (
            <div key={img.id} style={styles.thumbWrap} title={`[이미지${img.index}] — ${img.filename}`}>
              <img src={img.url} alt={`이미지${img.index}`} style={styles.thumb} />
              <span style={styles.thumbBadge}>{img.index}</span>
              <button
                style={styles.thumbRemove}
                title="이 이미지 빼기 (본문의 자리표시자도 지워집니다)"
                onClick={() => {
                  setDraftImages((prev) => prev.filter((x) => x.id !== img.id));
                  setDraft((prev) => prev.replace(new RegExp(`\\s*\\[이미지${img.index}\\]`, "g"), ""));
                }}
                disabled={busy || uploading}
              >
                ✕
              </button>
            </div>
          ))}
          {uploading && <span style={styles.uploadingHint}>올리는 중…</span>}
        </div>
      )}

      {error && <div style={styles.error}>{error}</div>}

      {/* 완료 이력 — 기본 접힘 */}
      {done.length > 0 && (
        <div style={styles.historyWrap}>
          <div style={styles.historyToggle} onClick={() => setHistoryOpen((v) => !v)}>
            <span style={styles.caret}>{historyOpen ? "▾" : "▸"}</span>
            완료된 코멘트 {done.length}건
          </div>
          {historyOpen &&
            done.map((c) => (
              <div key={c.id} style={styles.doneItem}>
                <div style={styles.doneBodyRow}>
                  <span style={styles.doneBody}>{c.body}</span>
                  <span style={styles.itemActions}>
                    <button
                      style={styles.iconBtn}
                      title="다시 열기"
                      onClick={() => handleReopen(c.id)}
                      disabled={busy}
                    >
                      ↩
                    </button>
                    <button
                      style={styles.iconBtn}
                      title="삭제"
                      onClick={() => handleDelete(c.id)}
                      disabled={busy}
                    >
                      ✕
                    </button>
                  </span>
                </div>
                <div style={styles.doneMeta}>
                  {c.resolved_by === "agent" ? "🤖 에이전트" : "👤 직접"} 처리 · {formatWhen(c.resolved_at)}
                </div>
                {c.resolution_note && <div style={styles.doneNote}>↳ {c.resolution_note}</div>}
              </div>
            ))}
        </div>
      )}
    </div>
  );
}

/**
 * #429 — 코멘트 레퍼런스용 이미지 자산 선택 팝업.
 * YouTube 썸네일(youtube_role==="thumbnail")을 맨 위 묶음으로, 나머지는 "이미지 오버레이 자산".
 * 클릭/Enter 로 선택, ↑↓ 이동, Esc 닫기.
 */
function ImageAssetPopup({
  projectId,
  assets,
  loading,
  onPick,
  onClose,
}: {
  projectId: string;
  assets: FootageAsset[];
  loading: boolean;
  onPick: (a: FootageAsset) => void;
  onClose: () => void;
}) {
  const yt = assets.filter((a) => a.youtube_role === "thumbnail");
  const rest = assets.filter((a) => a.youtube_role !== "thumbnail");
  const ordered = [...yt, ...rest];
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    listRef.current?.focus();
  }, []);

  useEffect(() => {
    if (active >= ordered.length) setActive(Math.max(0, ordered.length - 1));
  }, [ordered.length, active]);

  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-idx="${active}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [active]);

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((i) => Math.min(ordered.length - 1, i + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => Math.max(0, i - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const a = ordered[active];
      if (a) onPick(a);
    }
  }

  const item = (a: FootageAsset, idx: number) => (
    <button
      key={a.asset_id}
      data-idx={idx}
      style={{ ...pop.item, ...(idx === active ? pop.itemActive : {}) }}
      onMouseEnter={() => setActive(idx)}
      onClick={() => onPick(a)}
      title={a.filename}
    >
      <img
        src={`/api/projects/${projectId}/footage/${encodeURIComponent(a.filename)}/thumbnail?w=160`}
        alt=""
        style={pop.thumb}
        onError={(e) => { (e.currentTarget as HTMLImageElement).style.visibility = "hidden"; }}
      />
      <span style={pop.label}>{a.label || a.filename}</span>
    </button>
  );

  return (
    <div
      style={pop.backdrop}
      onClick={(e) => { e.stopPropagation(); onClose(); }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div style={pop.card} onClick={(e) => e.stopPropagation()}>
        <div style={pop.header}>
          <span>이미지 자산 첨부</span>
          <button style={pop.close} onClick={onClose} aria-label="닫기" title="닫기 (Esc)">✕</button>
        </div>
        <div ref={listRef} tabIndex={0} style={pop.list} onKeyDown={onKeyDown} data-local-shortcuts="true">
          {loading ? (
            <div style={pop.empty}>불러오는 중…</div>
          ) : ordered.length === 0 ? (
            <div style={pop.empty}>footage 스튜디오에 등록된 이미지 자산이 없습니다.</div>
          ) : (
            <>
              {yt.length > 0 && <div style={pop.group}>YouTube 썸네일</div>}
              {yt.map((a, i) => item(a, i))}
              {rest.length > 0 && yt.length > 0 && <div style={pop.group}>이미지 오버레이 자산</div>}
              {rest.map((a, i) => item(a, yt.length + i))}
            </>
          )}
        </div>
        <div style={pop.hint}>클릭 또는 ↑↓ · Enter 로 첨부 · Esc 닫기</div>
      </div>
    </div>
  );
}

const pop: Record<string, React.CSSProperties> = {
  backdrop: {
    position: "fixed",
    inset: 0,
    zIndex: 10000,
    background: "rgba(0,0,0,0.5)",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    padding: 12,
  },
  card: {
    width: 360,
    maxWidth: "100%",
    maxHeight: "70vh",
    background: "#0f0f14",
    border: "1px solid #2a2a3a",
    borderRadius: 8,
    display: "flex",
    flexDirection: "column",
    overflow: "hidden",
  },
  header: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    padding: "8px 10px",
    color: "#38bdf8",
    fontSize: 12,
    fontWeight: 700,
    borderBottom: "1px solid #2a2a3a",
  },
  close: { background: "transparent", border: "none", color: "#94a3b8", fontSize: 14, cursor: "pointer", minWidth: 32, minHeight: 32 },
  list: { overflowY: "auto", padding: 6, display: "flex", flexDirection: "column", gap: 2, outline: "none" },
  group: { color: "#64748b", fontSize: 10, fontWeight: 700, padding: "6px 4px 2px" },
  item: {
    display: "flex",
    alignItems: "center",
    gap: 8,
    background: "transparent",
    border: "1px solid transparent",
    borderRadius: 6,
    padding: 4,
    cursor: "pointer",
    color: "#e2e8f0",
    textAlign: "left",
    minHeight: 44,
  },
  itemActive: { background: "#12202e", borderColor: "#1e3a5f" },
  thumb: { width: 64, height: 36, objectFit: "cover", background: "#000", borderRadius: 3, flexShrink: 0 },
  label: { fontSize: 12, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 },
  empty: { color: "#64748b", fontSize: 12, padding: 16, textAlign: "center" },
  hint: { color: "#475569", fontSize: 10, padding: "6px 10px", borderTop: "1px solid #2a2a3a" },
};

const styles: Record<string, React.CSSProperties> = {
  container: {
    background: "#0f0f14",
    border: "1px solid #2a2a3a",
    borderRadius: 8,
    padding: "8px 10px",
    display: "flex",
    flexDirection: "column",
    gap: 6,
  },
  header: {
    display: "flex",
    alignItems: "baseline",
    gap: 8,
    flexWrap: "wrap",
  },
  headerLabel: {
    color: "#38bdf8",
    fontSize: 11,
    fontWeight: 700,
    letterSpacing: 0.4,
    textTransform: "uppercase",
  },
  headerHint: { color: "#555", fontSize: 10 },
  openItem: {
    display: "flex",
    alignItems: "flex-start",
    gap: 6,
    background: "#12202e",
    border: "1px solid #1e3a5f",
    borderRadius: 6,
    padding: "5px 8px",
  },
  bullet: { color: "#38bdf8", fontSize: 8, lineHeight: "16px" },
  openBody: {
    flex: 1,
    color: "#dbeafe",
    fontSize: 12,
    lineHeight: 1.5,
    whiteSpace: "pre-wrap",
    wordBreak: "break-word",
  },
  itemActions: { display: "inline-flex", gap: 2, flexShrink: 0 },
  iconBtn: {
    background: "transparent",
    border: "none",
    color: "#64748b",
    cursor: "pointer",
    fontSize: 12,
    padding: "0 3px",
    lineHeight: "16px",
  },
  editRow: { display: "flex", flexDirection: "column", gap: 4 },
  editActions: { display: "flex", gap: 4 },
  btnPrimary: {
    background: "#1d4ed8",
    border: "none",
    color: "#fff",
    borderRadius: 4,
    padding: "3px 10px",
    fontSize: 11,
    cursor: "pointer",
  },
  btnGhost: {
    background: "transparent",
    border: "1px solid #2a2a3a",
    color: "#94a3b8",
    borderRadius: 4,
    padding: "3px 10px",
    fontSize: 11,
    cursor: "pointer",
  },
  input: {
    background: "#08080c",
    border: "1px solid #2a2a3a",
    borderRadius: 6,
    color: "#e2e8f0",
    fontSize: 12,
    padding: "6px 8px",
    resize: "vertical",
    fontFamily: "inherit",
    lineHeight: 1.5,
  },
  inputRow: { display: "flex", gap: 4, alignItems: "stretch" },
  assetBtn: {
    flexShrink: 0,
    background: "#16161e",
    border: "1px solid #2a2a3a",
    borderRadius: 6,
    color: "#cbd5e1",
    fontSize: 11,
    padding: "0 8px",
    cursor: "pointer",
    whiteSpace: "nowrap",
  },
  error: { color: "#f87171", fontSize: 11 },
  thumbRow: { display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" },
  savedThumbRow: { display: "flex", flexWrap: "wrap", gap: 4, marginTop: 4 },
  thumbWrap: {
    position: "relative",
    display: "inline-block",
    lineHeight: 0,
    borderRadius: 4,
    overflow: "hidden",
    border: "1px solid #2a2a3a",
  },
  thumb: { width: 56, height: 56, objectFit: "cover", display: "block" },
  thumbBadge: {
    position: "absolute",
    left: 0,
    top: 0,
    background: "#1d4ed8",
    color: "#fff",
    fontSize: 9,
    fontWeight: 700,
    lineHeight: "14px",
    minWidth: 14,
    textAlign: "center",
    padding: "0 3px",
  },
  thumbRemove: {
    position: "absolute",
    right: 0,
    top: 0,
    background: "rgba(0,0,0,0.65)",
    border: "none",
    color: "#fca5a5",
    fontSize: 10,
    lineHeight: "14px",
    padding: "0 4px",
    cursor: "pointer",
  },
  uploadingHint: { color: "#64748b", fontSize: 10 },
  historyWrap: { display: "flex", flexDirection: "column", gap: 4 },
  historyToggle: {
    color: "#64748b",
    fontSize: 11,
    cursor: "pointer",
    userSelect: "none",
    display: "flex",
    alignItems: "center",
    gap: 4,
  },
  caret: { fontSize: 9 },
  doneItem: {
    borderLeft: "2px solid #334155",
    paddingLeft: 8,
    display: "flex",
    flexDirection: "column",
    gap: 2,
  },
  doneBodyRow: { display: "flex", alignItems: "flex-start", gap: 6 },
  doneBody: {
    flex: 1,
    color: "#64748b",
    fontSize: 11,
    textDecoration: "line-through",
    whiteSpace: "pre-wrap",
    wordBreak: "break-word",
  },
  doneMeta: { color: "#475569", fontSize: 10 },
  doneNote: { color: "#7c8ba1", fontSize: 10, lineHeight: 1.5 },
};

// 모바일 검토 모드 전용 스타일 — 터치 대상 최소 40px.
const m: Record<string, React.CSSProperties> = {
  container: { display: "flex", flexDirection: "column", gap: 6, minWidth: 0 },
  sectionToggle: {
    display: "flex",
    alignItems: "center",
    gap: 6,
    minHeight: 40,
    padding: "0 4px",
    background: "transparent",
    border: "none",
    color: "#94a3b8",
    fontSize: 13,
    fontWeight: 600,
    textAlign: "left",
    cursor: "pointer",
  },
  emptyHint: { color: "#64748b", fontSize: 12, padding: "0 4px 4px" },
  openItem: { alignItems: "center", padding: "4px 4px 4px 10px" },
  openBody: { fontSize: 14 },
  iconBtn: {
    minWidth: 40,
    minHeight: 40,
    background: "transparent",
    border: "none",
    color: "#94a3b8",
    fontSize: 16,
    cursor: "pointer",
  },
  touchBtn: { minHeight: 40, padding: "0 16px", fontSize: 14 },
  textInput: { fontSize: 16, resize: "none", minWidth: 0 },
  bar: {
    position: "fixed",
    left: 0,
    right: 0,
    zIndex: 20,
    background: "#0b0b10",
    borderTop: "1px solid #2a2a3a",
    padding: "8px 8px calc(8px + env(safe-area-inset-bottom, 0px))",
    display: "flex",
    flexDirection: "column",
    gap: 6,
    boxSizing: "border-box",
  },
  barRow: { display: "flex", alignItems: "flex-end", gap: 4, minWidth: 0 },
  barBtn: {
    width: 40,
    height: 40,
    flexShrink: 0,
    background: "#16161e",
    border: "1px solid #2a2a3a",
    borderRadius: 8,
    color: "#e2e8f0",
    fontSize: 17,
    padding: 0,
    cursor: "pointer",
  },
  barInput: { flex: 1, minHeight: 40, boxSizing: "border-box", padding: "9px 10px", lineHeight: 1.35 },
  sendBtn: {
    width: 44,
    height: 40,
    flexShrink: 0,
    background: "#1d4ed8",
    border: "none",
    borderRadius: 8,
    color: "#fff",
    fontSize: 18,
    fontWeight: 700,
    cursor: "pointer",
  },
  sendBtnDisabled: { background: "#1e293b", color: "#475569", cursor: "default" },
  thumbRemove: { fontSize: 12, lineHeight: "18px", padding: "0 6px" },
};
