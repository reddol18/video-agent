// #429 — 푸티지 스튜디오 "YouTube 가져오기" 탭.
// 여러 주소를 한 줄에 하나씩 입력(주소 뒤 "1:30~2:10" 으로 구간 지정 가능) → 목록에 추가하며 하나씩 정보 조회
// → 행마다 전체/구간·라벨 조정 → "모두 가져오기" 로 순차 다운로드(행별 진행률)
// → 전부 성공하면 onImported(true) 로 목록 탭 이동, 일부 실패면 onImported(false) 로 목록만 갱신하고 탭 유지.
// 분석은 Gemini 인덱싱을 쓰지 않는다. 장면 설명 데이터(scene_index.json)는 Claude 에게 별도 요청.
import { useState } from "react";
import {
  probeYoutube,
  importYoutube,
  wsUrl,
  type YoutubeProbeResult,
} from "../api/client";
import { ui } from "../store/ui";

interface Props {
  projectId: string;
  /** 가져오기가 끝난 뒤 호출. 부모가 서버 목록을 다시 읽는다. switchTab=false 면 탭을 유지한다. */
  onImported: (switchTab: boolean) => void | Promise<void>;
}

/** 400 detail 우선으로 오류 문구 추출. */
function errMsg(e: unknown): string {
  const detail = (e as { response?: { data?: { detail?: unknown } } })?.response?.data?.detail;
  if (typeof detail === "string") return detail;
  return (e as Error)?.message || String(e);
}

/** "m:ss" / "h:mm:ss" / "초" 를 초로. 해석 불가면 null. */
function parseTime(raw: string): number | null {
  const t = raw.trim();
  if (!t) return null;
  if (/^\d+(\.\d+)?$/.test(t)) return parseFloat(t);
  const parts = t.split(":");
  if (parts.length < 2 || parts.length > 3) return null;
  if (!parts.every((p) => /^\d+(\.\d+)?$/.test(p))) return null;
  return parts.reduce((acc, p) => acc * 60 + parseFloat(p), 0);
}

function fmtTime(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/** task_id 의 ws 진행률을 구독. complete 면 msg 로 resolve, error 면 reject. */
function watchTask(
  taskId: string,
  onProgress: (current: number, total: number, message: string) => void,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl(taskId));
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      try { ws.close(); } catch { /* ignore */ }
      fn();
    };
    ws.onmessage = (e) => {
      try {
        const msg = JSON.parse(e.data);
        if (msg.type === "progress") {
          onProgress(msg.current ?? 0, msg.total ?? 1, msg.message ?? "");
        } else if (msg.type === "complete") {
          done(() => resolve(msg));
        } else if (msg.type === "error") {
          done(() => reject(new Error(msg.message ?? msg.code ?? "알 수 없는 오류")));
        }
      } catch { /* ignore */ }
    };
    // 완료 메시지 없이 끊기면 성공으로 단정하지 않는다 — 서버는 계속 진행 중일 수 있으므로
    // 호출부가 목록을 다시 읽되, 사용자에게는 "확인 필요"로 알린다.
    const lost = () => done(() => reject(new Error("진행 연결이 끊겼습니다. 잠시 뒤 footage 목록에서 결과를 확인해 주세요")));
    ws.onclose = lost;
    ws.onerror = lost;
  });
}

/** 여러 줄 입력의 한 줄 → 주소 + (선택) 구간. "주소 1:30~2:10" / "주소 90-130" 형식 허용. */
interface ParsedLine {
  url: string;
  start: string;
  end: string;
}

const RANGE_RE = /^(\S+)\s+([\d:.]+)\s*[~\-–]\s*([\d:.]+)\s*$/;

function parseLines(text: string): { items: ParsedLine[]; dupes: number } {
  const seen = new Set<string>();
  const items: ParsedLine[] = [];
  let dupes = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = RANGE_RE.exec(line);
    const item: ParsedLine = m
      ? { url: m[1], start: m[2], end: m[3] }
      : { url: line.split(/\s+/)[0], start: "", end: "" };
    // 같은 주소 + 같은 구간만 중복으로 본다(같은 영상의 다른 구간은 허용).
    const key = `${item.url}|${item.start}|${item.end}`;
    if (seen.has(key)) { dupes++; continue; }
    seen.add(key);
    items.push(item);
  }
  return { items, dupes };
}

type RowStatus =
  | { kind: "probing" }
  | { kind: "probe_failed"; message: string }
  | { kind: "ready" }
  | { kind: "importing"; pct: number; message: string }
  | { kind: "done" }
  | { kind: "failed"; message: string };

interface Row {
  key: string;
  url: string;
  info: YoutubeProbeResult | null;
  mode: "full" | "range";
  startText: string;
  endText: string;
  label: string;
  status: RowStatus;
}

let _rowSeq = 0;

/** 행의 구간 입력을 검증해 초 단위로. 오류면 문자열. */
function resolveRange(row: Row): { start: number | null; end: number | null } | string {
  if (row.mode !== "range") return { start: null, end: null };
  const start = parseTime(row.startText || "0");
  const end = parseTime(row.endText);
  if (start === null || end === null) return "시작·끝 시각은 m:ss 또는 초(숫자)로 입력해 주세요";
  if (start < 0 || end <= start) return "끝 시각은 시작 시각보다 커야 합니다";
  const dur = row.info?.duration_sec ?? 0;
  if (dur > 0 && end > dur + 1) return `끝 시각이 영상 길이(${fmtTime(dur)})를 넘습니다`;
  return { start, end };
}

export default function YoutubeImportTab({ projectId, onImported }: Props) {
  const [text, setText] = useState("");
  const [rows, setRows] = useState<Row[]>([]);
  const [probing, setProbing] = useState(false);
  const [includeThumb, setIncludeThumb] = useState(true);
  const [running, setRunning] = useState(false);

  const patchRow = (key: string, patch: Partial<Row>) =>
    setRows((prev) => prev.map((r) => (r.key === key ? { ...r, ...patch } : r)));

  // 확인: 입력한 줄들을 목록에 추가하고 하나씩 정보 조회. 이미 목록에 있는 주소+구간은 건너뛴다.
  async function handleProbe() {
    if (!text.trim() || probing || running) return;
    const { items, dupes } = parseLines(text);
    const existingKeys = new Set(rows.map((r) => `${r.url}|${r.startText}|${r.endText}`));
    const fresh = items.filter((it) => !existingKeys.has(`${it.url}|${it.start}|${it.end}`));
    const skipped = dupes + (items.length - fresh.length);
    if (fresh.length === 0) {
      ui.error("새로 추가할 주소가 없습니다(이미 목록에 있거나 빈 입력).");
      return;
    }
    const newRows: Row[] = fresh.map((it) => ({
      key: `yt-${++_rowSeq}`,
      url: it.url,
      info: null,
      mode: it.start || it.end ? "range" : "full",
      startText: it.start,
      endText: it.end,
      label: "",
      status: { kind: "probing" },
    }));
    setRows((prev) => [...prev, ...newRows]);
    setText("");
    if (skipped > 0) ui.success(`중복 ${skipped}줄은 건너뛰었습니다.`);

    setProbing(true);
    try {
      for (const row of newRows) {
        try {
          const r = await probeYoutube(projectId, row.url);
          setRows((prev) => prev.map((x) => {
            if (x.key !== row.key) return x;
            // 구간을 줄에 적지 않았으면 끝 칸은 영상 길이로 미리 채운다(구간으로 바꿀 때 편하게).
            const endText = x.endText || (r.duration_sec > 0 ? fmtTime(r.duration_sec) : "");
            return { ...x, info: r, endText, status: { kind: "ready" } };
          }));
        } catch (e) {
          patchRow(row.key, { status: { kind: "probe_failed", message: errMsg(e) } });
        }
      }
    } finally {
      setProbing(false);
    }
  }

  // 모두 가져오기: 준비된 행(및 이전 실패 행)을 하나씩 순서대로 가져온다.
  // 서버 다운로드를 동시에 여러 개 돌리지 않도록 순차 처리.
  async function handleImportAll() {
    if (running || probing) return;
    const targets = rows.filter((r) => r.info && (r.status.kind === "ready" || r.status.kind === "failed"));
    if (targets.length === 0) return;

    // 구간 입력 오류는 시작 전에 전부 표시하고 중단.
    const ranges = new Map<string, { start: number | null; end: number | null }>();
    let invalid = 0;
    for (const r of targets) {
      const res = resolveRange(r);
      if (typeof res === "string") {
        invalid++;
        patchRow(r.key, { status: { kind: "failed", message: res } });
      } else {
        ranges.set(r.key, res);
      }
    }
    if (invalid > 0) {
      ui.error(`구간 입력이 잘못된 영상이 ${invalid}개 있습니다. 고친 뒤 다시 눌러 주세요.`);
      return;
    }

    setRunning(true);
    let ok = 0;
    let fail = 0;
    try {
      for (const r of targets) {
        const range = ranges.get(r.key)!;
        patchRow(r.key, { status: { kind: "importing", pct: 0, message: "가져오기 시작..." } });
        try {
          const taskId = await importYoutube(projectId, {
            url: r.url,
            start_sec: range.start,
            end_sec: range.end,
            label: r.label.trim(),
            include_thumbnail: includeThumb,
          });
          await watchTask(taskId, (cur, total, message) => {
            patchRow(r.key, {
              status: {
                kind: "importing",
                pct: total > 0 ? (cur / total) * 100 : 0,
                message: message || "다운로드 중...",
              },
            });
          });
          patchRow(r.key, { status: { kind: "done" } });
          ok++;
        } catch (e) {
          patchRow(r.key, { status: { kind: "failed", message: errMsg(e) } });
          fail++;
        }
      }
    } finally {
      setRunning(false);
    }

    if (fail === 0) {
      ui.success(
        `${ok}개 영상을 footage 로 가져왔습니다. 장면 설명 데이터가 필요하면 Claude 에게 프로젝트 ID와 함께 요청하세요.`,
        8000,
      );
      setRows([]);
      await onImported(true);
    } else {
      // 실패 행을 볼 수 있게 탭은 유지하고, 성공한 것만 목록에 반영한다.
      ui.error(`${ok}개 성공, ${fail}개 실패했습니다. 실패한 영상은 목록에 남아 있으니 확인 후 다시 시도해 주세요.`);
      setRows((prev) => prev.filter((x) => x.status.kind !== "done"));
      if (ok > 0) await onImported(false);
    }
  }

  const busy = running || probing;
  const importable = rows.filter((r) => r.info && (r.status.kind === "ready" || r.status.kind === "failed")).length;
  const doneCount = rows.filter((r) => r.status.kind === "done").length;

  return (
    <div style={st.wrap}>
      <div style={st.hint}>
        가져온 영상은 footage 폴더에 저장되고 footage 목록에 추가됩니다.
        장면 설명 데이터가 필요하면 Claude 에게 프로젝트 ID({projectId})와 함께 요청하세요.
      </div>

      <div style={st.inputWrap}>
        <textarea
          style={st.textarea}
          rows={5}
          placeholder={
            "YouTube 주소를 한 줄에 하나씩 넣어 주세요.\n" +
            "https://www.youtube.com/watch?v=...\n" +
            "https://youtu.be/... 1:30~2:10   ← 주소 뒤에 구간을 적으면 그 구간만"
          }
          value={text}
          disabled={busy}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void handleProbe(); }
          }}
        />
        <div style={st.row}>
          <button style={st.btn} disabled={busy || !text.trim()} onClick={() => void handleProbe()}>
            {probing ? "확인 중..." : "목록에 추가 (Ctrl+Enter)"}
          </button>
          <span style={st.hint}>구간 표기: m:ss 또는 초, 사이는 ~ 또는 -</span>
        </div>
      </div>

      {rows.length > 0 && (
        <>
          <div style={st.list}>
            {rows.map((r, i) => (
              <RowCard
                key={r.key}
                index={i + 1}
                row={r}
                disabled={running || r.status.kind === "probing"}
                onPatch={(p) => patchRow(r.key, p)}
                onRemove={() => setRows((prev) => prev.filter((x) => x.key !== r.key))}
              />
            ))}
          </div>

          <div style={st.footer}>
            <label style={st.check}>
              <input type="checkbox" checked={includeThumb} disabled={busy}
                onChange={(e) => setIncludeThumb(e.target.checked)} /> 썸네일도 이미지로 저장
            </label>
            <button style={st.primaryBtn} disabled={busy || importable === 0} onClick={() => void handleImportAll()}>
              {running ? `가져오는 중... (${doneCount}/${doneCount + importable})` : `모두 가져오기 (${importable}개)`}
            </button>
            {!running && (
              <button style={st.btn} disabled={busy} onClick={() => setRows([])}>목록 비우기</button>
            )}
          </div>
          {running && (
            <div style={st.hint}>하나씩 순서대로 가져옵니다. 다른 탭으로 옮겨도 서버의 다운로드는 계속됩니다.</div>
          )}
        </>
      )}
    </div>
  );
}

function RowCard({
  index,
  row,
  disabled,
  onPatch,
  onRemove,
}: {
  index: number;
  row: Row;
  disabled: boolean;
  onPatch: (p: Partial<Row>) => void;
  onRemove: () => void;
}) {
  const { info, status } = row;
  const locked = disabled || status.kind === "importing" || status.kind === "done";
  return (
    <div style={st.card}>
      <div style={st.infoRow}>
        <div style={st.index}>{index}</div>
        {info?.thumbnail_url ? (
          <img src={info.thumbnail_url} alt="" style={st.thumb} referrerPolicy="no-referrer" />
        ) : (
          <div style={{ ...st.thumb, ...st.thumbEmpty }}>{status.kind === "probing" ? "확인 중" : "—"}</div>
        )}
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={st.title}>{info ? (info.title || info.video_id) : row.url}</div>
          {info && (
            <div style={st.meta}>
              길이 {info.duration_sec > 0 ? fmtTime(info.duration_sec) : "알 수 없음"} · ID {info.video_id}
            </div>
          )}
          {info && info.existing_assets.length > 0 && (
            <div style={st.notice}>
              이미 {info.existing_assets.length}개 자산으로 가져온 적이 있습니다. 다시 가져오면 새 파일로 추가됩니다.
            </div>
          )}
          {status.kind === "probe_failed" && <div style={st.error}>확인 실패: {status.message}</div>}
          {status.kind === "failed" && <div style={st.error}>실패: {status.message}</div>}
          {status.kind === "done" && <div style={st.ok}>완료</div>}
        </div>
        <button style={st.removeBtn} disabled={status.kind === "importing"} onClick={onRemove} title="목록에서 빼기">✕</button>
      </div>

      {info && (
        <div style={st.section}>
          <label style={st.radio}>
            <input type="radio" checked={row.mode === "full"} disabled={locked}
              onChange={() => onPatch({ mode: "full" })} /> 전체
          </label>
          <label style={st.radio}>
            <input type="radio" checked={row.mode === "range"} disabled={locked}
              onChange={() => onPatch({ mode: "range" })} /> 구간
          </label>
          {row.mode === "range" && (
            <>
              <input style={st.timeInput} placeholder="0:00" value={row.startText} disabled={locked}
                onChange={(e) => onPatch({ startText: e.target.value })} />
              <span style={st.fieldLabel}>~</span>
              <input style={st.timeInput} placeholder="1:30" value={row.endText} disabled={locked}
                onChange={(e) => onPatch({ endText: e.target.value })} />
            </>
          )}
          <input style={st.labelInput} placeholder={`라벨 (선택) — 기본: ${info.title}`} value={row.label}
            disabled={locked} onChange={(e) => onPatch({ label: e.target.value })} />
        </div>
      )}

      {status.kind === "importing" && (
        <div style={st.progressWrap}>
          <div style={st.progressBar}>
            <div style={{ ...st.progressFill, width: `${Math.min(100, Math.max(0, status.pct))}%` }} />
          </div>
          <div style={st.hint}>{status.message}</div>
        </div>
      )}
    </div>
  );
}

const st: Record<string, React.CSSProperties> = {
  wrap: { display: "flex", flexDirection: "column", gap: 16, maxWidth: 720 },
  row: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" },
  inputWrap: { display: "flex", flexDirection: "column", gap: 8 },
  textarea: {
    width: "100%", boxSizing: "border-box", padding: "8px 10px", background: "#111", color: "#eee",
    border: "1px solid #333", borderRadius: 6, fontSize: 13, fontFamily: "inherit", resize: "vertical",
  },
  list: { display: "flex", flexDirection: "column", gap: 10 },
  footer: { display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" },
  index: { fontSize: 12, color: "#666", width: 18, textAlign: "right", flexShrink: 0, paddingTop: 2 },
  thumbEmpty: { display: "flex", alignItems: "center", justifyContent: "center", color: "#555", fontSize: 11 },
  removeBtn: {
    background: "transparent", color: "#777", border: "none", cursor: "pointer", fontSize: 14, flexShrink: 0,
  },
  error: { marginTop: 6, fontSize: 12, color: "#f87171", wordBreak: "break-word" },
  ok: { marginTop: 6, fontSize: 12, color: "#4ade80" },
  btn: {
    padding: "8px 14px", background: "#2a2a2a", color: "#eee", border: "1px solid #444",
    borderRadius: 6, cursor: "pointer", fontSize: 14,
  },
  primaryBtn: {
    alignSelf: "flex-start", padding: "8px 18px", background: "#2563eb", color: "#fff",
    border: "none", borderRadius: 6, cursor: "pointer", fontSize: 14, fontWeight: 600,
  },
  card: {
    display: "flex", flexDirection: "column", gap: 10, padding: 12,
    background: "#181818", border: "1px solid #2a2a2a", borderRadius: 8,
  },
  infoRow: { display: "flex", gap: 14, alignItems: "flex-start" },
  thumb: { width: 128, height: 72, objectFit: "cover", borderRadius: 4, flexShrink: 0, background: "#000" },
  title: { fontSize: 15, fontWeight: 600, color: "#eee", wordBreak: "break-word" },
  meta: { fontSize: 12, color: "#999", marginTop: 4 },
  notice: {
    marginTop: 8, fontSize: 12, color: "#fbbf24", background: "#2a2410",
    border: "1px solid #4a3f1a", borderRadius: 4, padding: "6px 8px",
  },
  section: { display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" },
  radio: { fontSize: 13, color: "#ddd", display: "flex", alignItems: "center", gap: 4, cursor: "pointer" },
  check: { fontSize: 13, color: "#ddd", display: "flex", alignItems: "center", gap: 4, cursor: "pointer" },
  fieldLabel: { fontSize: 13, color: "#aaa" },
  timeInput: {
    width: 80, padding: "6px 8px", background: "#111", color: "#eee",
    border: "1px solid #333", borderRadius: 4, fontSize: 13,
  },
  labelInput: {
    flex: 1, minWidth: 240, padding: "6px 8px", background: "#111", color: "#eee",
    border: "1px solid #333", borderRadius: 4, fontSize: 13,
  },
  hint: { fontSize: 12, color: "#888" },
  progressWrap: { display: "flex", flexDirection: "column", gap: 6 },
  progressBar: { height: 8, background: "#2a2a2a", borderRadius: 4, overflow: "hidden" },
  progressFill: { height: "100%", background: "#2563eb", transition: "width 0.3s" },
};
