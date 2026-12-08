/**
 * #425 — TTS 대본 한눈에 보기/수정 패널.
 *
 * 프로젝트의 모든 씬 TTS 텍스트를 씬 순서대로 한 줄에 한 항목씩 보여 주고, 그 자리에서 고친다.
 *  - narration_segments 가 있는 씬: 세그먼트마다 한 줄 (씬 번호-세그먼트 번호)
 *  - 없는 씬: narration_text 한 줄 (씬 번호)
 *
 * 저장(포커스가 빠질 때 / 패널을 닫을 때):
 *  - narration_text 줄 → 호출부가 넘긴 onCommitNarration
 *    (= 편집기 씬 카드 대본 textarea 와 같은 handleNarrationChange → persistSceneNarration 경로)
 *  - 세그먼트 줄 → 편집기 세그먼트 인스펙터와 같은 PATCH /narration/segments/{seg_id} (text 만).
 *    서버가 seg_0 텍스트를 narration_text 로 복사하므로(_persist_scene_segments), store 에도 같은 규칙으로 반영.
 *
 * ⚠ 이 패널은 TTS 오디오를 절대 생성하지 않는다. 텍스트가 바뀐 줄은 'TTS 미반영' 표시만 한다.
 */
import { useMemo, useRef, useState } from "react";
import { useStore } from "../store";
import { ui } from "../store/ui";
import { updateNarrationSegment } from "../api/client";
import { localUpdateScene } from "../lib/sceneNarrationOps";
import type { SceneCard, NarrationSegment } from "../types";

interface Props {
  projectId: string;
  scenes: SceneCard[];
  onClose: () => void;
  /** narration_text 줄 저장 — 편집기의 대본 편집과 같은 경로로 연결한다. */
  onCommitNarration: (sceneId: number, text: string) => void;
  /** 줄 번호 클릭 시 편집기에서 해당 씬 선택/스크롤. */
  onSelectScene?: (sceneId: number) => void;
}

interface Row {
  key: string;
  sceneId: number;
  label: string;
  segId: string | null;
  text: string;
  synced: boolean;
  emptyScene: boolean;
}

function buildRows(scenes: SceneCard[]): Row[] {
  const rows: Row[] = [];
  const sorted = scenes.slice().sort((a, b) => a.scene_id - b.scene_id);
  for (const s of sorted) {
    const segs = s.narration_segments ?? [];
    if (segs.length > 0) {
      segs.forEach((seg, i) => {
        rows.push({
          key: `${s.scene_id}:${seg.id}`,
          sceneId: s.scene_id,
          label: `${s.scene_id}-${i + 1}`,
          segId: seg.id,
          text: seg.text ?? "",
          synced: !!seg.synced,
          emptyScene: false,
        });
      });
    } else {
      const text = s.narration_text ?? "";
      rows.push({
        key: `${s.scene_id}:_`,
        sceneId: s.scene_id,
        label: `${s.scene_id}`,
        segId: null,
        text,
        synced: !!s.tts?.synced,
        emptyScene: !text.trim(),
      });
    }
  }
  return rows;
}

export default function NarrationScriptPanel({ projectId, scenes, onClose, onCommitNarration, onSelectScene }: Props) {
  const rows = useMemo(() => buildRows(scenes), [scenes]);
  // 편집 중인 줄의 초안(key → text). 저장이 끝나면 지운다.
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState<Record<string, boolean>>({});
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;

  const unsyncedCount = rows.filter((r) => r.text.trim() && !r.synced).length;

  async function saveSegmentText(sceneId: number, segId: string, text: string): Promise<void> {
    const updated: NarrationSegment = await updateNarrationSegment(projectId, sceneId, segId, { text });
    // 저장 응답 시점의 최신 씬 기준으로 병합(그 사이 다른 편집 반영 보존).
    const cur = useStore.getState().project?.scenes.find((s) => s.scene_id === sceneId);
    const nextSegs = (cur?.narration_segments ?? []).map((s) => (s.id === segId ? updated : s));
    const patch: Partial<SceneCard> = { narration_segments: nextSegs };
    // 서버 _persist_scene_segments 규칙: seg_0 텍스트 = narration_text, seg_0 synced = tts.synced.
    if (segId === "seg_0") {
      patch.narration_text = updated.text;
      if (cur?.tts) patch.tts = { ...cur.tts, synced: updated.synced };
    }
    useStore.getState().updateScene(sceneId, patch);
    void localUpdateScene(projectId, sceneId, patch as Record<string, unknown>);
  }

  async function commit(row: Row) {
    const draft = draftsRef.current[row.key];
    if (draft === undefined) return;
    // blur 직후 닫기 버튼 클릭 등으로 같은 초안이 두 번 저장되지 않도록 ref 에서 즉시 뺀다
    // (실패 시에는 state 에 초안이 남아 있으므로 다음 렌더에서 ref 가 복구된다).
    const rest = { ...draftsRef.current };
    delete rest[row.key];
    draftsRef.current = rest;
    const clear = () =>
      setDrafts((d) => {
        const n = { ...d };
        delete n[row.key];
        return n;
      });
    if (draft === row.text) {
      clear();
      return;
    }
    if (row.segId === null) {
      // 편집기 대본 textarea 와 같은 경로(store 갱신 + tts.synced=false + patchScene).
      onCommitNarration(row.sceneId, draft);
      clear();
      return;
    }
    setSaving((s) => ({ ...s, [row.key]: true }));
    try {
      await saveSegmentText(row.sceneId, row.segId, draft);
      clear();
    } catch (e) {
      ui.error(`씬 ${row.label} 저장 실패: ${(e as Error).message}`);
    } finally {
      setSaving((s) => {
        const n = { ...s };
        delete n[row.key];
        return n;
      });
    }
  }

  function handleClose() {
    // 닫을 때 아직 저장 안 된 초안이 있으면 먼저 저장한다.
    for (const r of rows) {
      if (draftsRef.current[r.key] !== undefined) void commit(r);
    }
    onClose();
  }

  return (
    <div style={styles.backdrop} onClick={handleClose}>
      <div style={styles.panel} onClick={(e) => e.stopPropagation()}>
        <div style={styles.header}>
          <div>
            <div style={styles.title}>📝 TTS 대본</div>
            <div style={styles.sub}>
              씬 {scenes.length}개 · {rows.length}줄
              {unsyncedCount > 0 && <span style={styles.unsyncedSummary}> · TTS 미반영 {unsyncedCount}줄</span>}
            </div>
          </div>
          <button type="button" style={styles.closeBtn} onClick={handleClose} title="닫기">✕</button>
        </div>
        <div style={styles.hint}>
          줄을 고친 뒤 다른 곳을 누르면 저장됩니다. 이 화면에서는 TTS 를 만들지 않습니다 — 바뀐 줄은 편집기에서 TTS 를 다시 만들어 주세요.
        </div>
        <div style={styles.list}>
          {rows.length === 0 && <div style={styles.empty}>씬이 없습니다.</div>}
          {rows.map((r) => {
            const value = drafts[r.key] ?? r.text;
            const dirty = drafts[r.key] !== undefined && drafts[r.key] !== r.text;
            const showUnsynced = !dirty && !!r.text.trim() && !r.synced;
            return (
              <div key={r.key} style={styles.row}>
                <button
                  type="button"
                  style={{ ...styles.label, ...(onSelectScene ? {} : { cursor: "default" }) }}
                  onClick={() => onSelectScene?.(r.sceneId)}
                  title={onSelectScene ? "편집기에서 이 씬으로 이동" : undefined}
                >
                  {r.label}
                </button>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <textarea
                    value={value}
                    rows={Math.min(4, Math.max(1, Math.ceil(value.length / 48)))}
                    placeholder={r.emptyScene ? "(비어 있음 — 나레이션 없는 씬)" : "(빈 줄)"}
                    disabled={!!saving[r.key]}
                    onChange={(e) => {
                      const v = e.target.value;
                      setDrafts((d) => ({ ...d, [r.key]: v }));
                    }}
                    onBlur={() => void commit(r)}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        // 초안 되돌리기
                        e.stopPropagation();
                        setDrafts((d) => {
                          const n = { ...d };
                          delete n[r.key];
                          return n;
                        });
                      }
                    }}
                    style={{
                      ...styles.input,
                      ...(r.emptyScene && !dirty ? styles.inputEmpty : {}),
                      ...(dirty ? styles.inputDirty : {}),
                    }}
                  />
                  <div style={styles.badges}>
                    {r.emptyScene && !dirty && <span style={styles.badgeEmpty}>빈 씬</span>}
                    {dirty && <span style={styles.badgeDirty}>저장 안 됨</span>}
                    {saving[r.key] && <span style={styles.badgeDirty}>저장 중…</span>}
                    {showUnsynced && <span style={styles.badgeUnsynced}>TTS 미반영</span>}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  backdrop: {
    position: "fixed",
    inset: 0,
    background: "rgba(0,0,0,0.25)",
    zIndex: 1000,
    display: "flex",
    justifyContent: "flex-end",
  },
  panel: {
    width: "min(520px, 100vw)",
    height: "100%",
    background: "#0f172a",
    borderLeft: "1px solid #334155",
    display: "flex",
    flexDirection: "column",
    color: "#e2e8f0",
    boxShadow: "-4px 0 16px rgba(0,0,0,0.4)",
  },
  header: {
    display: "flex",
    alignItems: "flex-start",
    justifyContent: "space-between",
    padding: "12px 14px 6px",
    borderBottom: "1px solid #1e293b",
  },
  title: { fontSize: 15, fontWeight: 700 },
  sub: { fontSize: 11, color: "#94a3b8", marginTop: 2 },
  unsyncedSummary: { color: "#f59e0b" },
  closeBtn: {
    background: "transparent",
    border: "none",
    color: "#94a3b8",
    fontSize: 16,
    cursor: "pointer",
    padding: 4,
  },
  hint: { fontSize: 11, color: "#64748b", padding: "6px 14px" },
  list: { flex: 1, overflowY: "auto", padding: "4px 10px 16px" },
  empty: { color: "#64748b", fontSize: 12, padding: 12 },
  row: {
    display: "flex",
    gap: 8,
    alignItems: "flex-start",
    padding: "5px 0",
    borderBottom: "1px solid #1e293b",
  },
  label: {
    flexShrink: 0,
    minWidth: 44,
    background: "#1e293b",
    border: "1px solid #334155",
    borderRadius: 4,
    color: "#cbd5e1",
    fontSize: 11,
    fontFamily: "monospace",
    padding: "4px 6px",
    cursor: "pointer",
    textAlign: "center",
  },
  input: {
    width: "100%",
    boxSizing: "border-box",
    background: "#1e293b",
    border: "1px solid #334155",
    borderRadius: 4,
    color: "#e2e8f0",
    fontSize: 13,
    lineHeight: 1.45,
    padding: "4px 6px",
    resize: "vertical",
    fontFamily: "inherit",
  },
  inputEmpty: { background: "#111827", borderStyle: "dashed" },
  inputDirty: { borderColor: "#3b82f6" },
  badges: { display: "flex", gap: 4, marginTop: 2, minHeight: 0 },
  badgeEmpty: { fontSize: 10, color: "#94a3b8", background: "#1e293b", borderRadius: 3, padding: "0 5px" },
  badgeDirty: { fontSize: 10, color: "#93c5fd", background: "#1e3a5f", borderRadius: 3, padding: "0 5px" },
  badgeUnsynced: { fontSize: 10, color: "#fbbf24", background: "#422006", borderRadius: 3, padding: "0 5px" },
};
