// #429 — 푸티지 스튜디오 "YouTube 가져오기" 탭.
// 주소 확인 → 전체/구간 선택 → 라벨 → 썸네일 저장 옵션 → 백그라운드 다운로드(진행률)
// → 완료 시 onImported 로 서버 최신 목록 반영.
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
  /** 가져오기(및 선택한 경우 분석)가 끝난 뒤 호출. 부모가 서버 목록을 다시 읽는다. */
  onImported: () => void | Promise<void>;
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

export default function YoutubeImportTab({ projectId, onImported }: Props) {
  const [url, setUrl] = useState("");
  const [probing, setProbing] = useState(false);
  const [info, setInfo] = useState<YoutubeProbeResult | null>(null);
  const [mode, setMode] = useState<"full" | "range">("full");
  const [startText, setStartText] = useState("");
  const [endText, setEndText] = useState("");
  const [label, setLabel] = useState("");
  const [includeThumb, setIncludeThumb] = useState(true);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<{ pct: number; message: string } | null>(null);

  async function handleProbe() {
    if (!url.trim() || probing) return;
    setProbing(true);
    setInfo(null);
    try {
      const r = await probeYoutube(projectId, url.trim());
      setInfo(r);
      setStartText("");
      setEndText(r.duration_sec > 0 ? fmtTime(r.duration_sec) : "");
    } catch (e) {
      ui.error(`영상 확인 실패: ${errMsg(e)}`);
    } finally {
      setProbing(false);
    }
  }

  async function handleImport() {
    if (!info || running) return;
    let start: number | null = null;
    let end: number | null = null;
    if (mode === "range") {
      start = parseTime(startText || "0");
      end = parseTime(endText);
      if (start === null || end === null) {
        ui.error("시작·끝 시각은 m:ss 또는 초(숫자)로 입력해 주세요.");
        return;
      }
      if (start < 0 || end <= start) {
        ui.error("끝 시각은 시작 시각보다 커야 합니다.");
        return;
      }
      if (info.duration_sec > 0 && end > info.duration_sec + 1) {
        ui.error(`끝 시각이 영상 길이(${fmtTime(info.duration_sec)})를 넘습니다.`);
        return;
      }
    }

    setRunning(true);
    setProgress({ pct: 0, message: "가져오기 시작..." });
    try {
      const taskId = await importYoutube(projectId, {
        url: url.trim(),
        start_sec: start,
        end_sec: end,
        label: label.trim(),
        include_thumbnail: includeThumb,
      });
      await watchTask(taskId, (cur, total, message) => {
        setProgress({ pct: total > 0 ? (cur / total) * 100 : 0, message: message || "다운로드 중..." });
      });
      ui.success(
        "YouTube 영상을 footage 로 가져왔습니다. 장면 설명 데이터가 필요하면 Claude 에게 프로젝트 ID와 함께 요청하세요.",
        8000,
      );

      setInfo(null);
      setUrl("");
      setLabel("");
      setMode("full");
      await onImported();
    } catch (e) {
      ui.error(errMsg(e));
      // 실패해도 일부 등록이 있었을 수 있으므로 목록은 다시 읽지 않는다(탭 유지).
    } finally {
      setRunning(false);
      setProgress(null);
    }
  }

  const disabled = running || probing;

  return (
    <div style={st.wrap}>
      <div style={st.hint}>
        가져온 영상은 footage 폴더에 저장되고 footage 목록에 추가됩니다.
        장면 설명 데이터가 필요하면 Claude 에게 프로젝트 ID({projectId})와 함께 요청하세요.
      </div>
      <div style={st.row}>
        <input
          style={st.urlInput}
          placeholder="YouTube 주소 (예: https://www.youtube.com/watch?v=...)"
          value={url}
          disabled={disabled}
          onChange={(e) => { setUrl(e.target.value); setInfo(null); }}
          onKeyDown={(e) => { if (e.key === "Enter") void handleProbe(); }}
        />
        <button style={st.btn} disabled={disabled || !url.trim()} onClick={() => void handleProbe()}>
          {probing ? "확인 중..." : "확인"}
        </button>
      </div>

      {info && (
        <div style={st.card}>
          <div style={st.infoRow}>
            {info.thumbnail_url && (
              <img src={info.thumbnail_url} alt="" style={st.thumb} referrerPolicy="no-referrer" />
            )}
            <div style={{ minWidth: 0 }}>
              <div style={st.title}>{info.title || info.video_id}</div>
              <div style={st.meta}>
                길이 {info.duration_sec > 0 ? fmtTime(info.duration_sec) : "알 수 없음"} · ID {info.video_id}
              </div>
              {info.existing_assets.length > 0 && (
                <div style={st.notice}>
                  이 영상은 이미 {info.existing_assets.length}개 자산으로 가져온 적이 있습니다.
                  다시 가져오면 새 파일로 추가됩니다(썸네일은 다시 저장하지 않습니다).
                </div>
              )}
            </div>
          </div>

          <div style={st.section}>
            <label style={st.radio}>
              <input type="radio" checked={mode === "full"} disabled={disabled}
                onChange={() => setMode("full")} /> 전체 영상
            </label>
            <label style={st.radio}>
              <input type="radio" checked={mode === "range"} disabled={disabled}
                onChange={() => setMode("range")} /> 구간만
            </label>
            {mode === "range" && (
              <div style={st.row}>
                <span style={st.fieldLabel}>시작</span>
                <input style={st.timeInput} placeholder="0:00" value={startText} disabled={disabled}
                  onChange={(e) => setStartText(e.target.value)} />
                <span style={st.fieldLabel}>끝</span>
                <input style={st.timeInput} placeholder="1:30" value={endText} disabled={disabled}
                  onChange={(e) => setEndText(e.target.value)} />
                <span style={st.hint}>m:ss 또는 초</span>
              </div>
            )}
          </div>

          <div style={st.section}>
            <span style={st.fieldLabel}>라벨 (선택)</span>
            <input style={st.labelInput} placeholder={info.title} value={label} disabled={disabled}
              onChange={(e) => setLabel(e.target.value)} />
          </div>

          <div style={st.section}>
            <label style={st.check}>
              <input type="checkbox" checked={includeThumb} disabled={disabled}
                onChange={(e) => setIncludeThumb(e.target.checked)} /> 썸네일도 이미지로 저장
            </label>
          </div>

          <button style={st.primaryBtn} disabled={disabled} onClick={() => void handleImport()}>
            {running ? "가져오는 중..." : "가져오기"}
          </button>

          {progress && (
            <div style={st.progressWrap}>
              <div style={st.progressBar}>
                <div style={{ ...st.progressFill, width: `${Math.min(100, Math.max(0, progress.pct))}%` }} />
              </div>
              <div style={st.hint}>{progress.message}</div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

const st: Record<string, React.CSSProperties> = {
  wrap: { display: "flex", flexDirection: "column", gap: 16, maxWidth: 720 },
  row: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" },
  urlInput: {
    flex: 1, minWidth: 280, padding: "8px 10px", background: "#111", color: "#eee",
    border: "1px solid #333", borderRadius: 6, fontSize: 14,
  },
  btn: {
    padding: "8px 14px", background: "#2a2a2a", color: "#eee", border: "1px solid #444",
    borderRadius: 6, cursor: "pointer", fontSize: 14,
  },
  primaryBtn: {
    alignSelf: "flex-start", padding: "8px 18px", background: "#2563eb", color: "#fff",
    border: "none", borderRadius: 6, cursor: "pointer", fontSize: 14, fontWeight: 600,
  },
  card: {
    display: "flex", flexDirection: "column", gap: 14, padding: 16,
    background: "#181818", border: "1px solid #2a2a2a", borderRadius: 8,
  },
  infoRow: { display: "flex", gap: 14, alignItems: "flex-start" },
  thumb: { width: 192, height: 108, objectFit: "cover", borderRadius: 4, flexShrink: 0, background: "#000" },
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
