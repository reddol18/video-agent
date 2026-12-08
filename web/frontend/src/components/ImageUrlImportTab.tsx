// 푸티지 스튜디오 "이미지 URL" 탭 — 이미지 주소를 한 줄에 하나씩 넣어 footage 이미지 자산으로 가져온다.
// 주소 뒤에 공백 + 라벨을 적으면 그 라벨로 등록한다(예: "https://.../a.png 표지 사진").
// 한 장씩 순서대로 서버에 요청하고(백엔드는 한 장 동기 처리), 행마다 결과를 표시한다.
// 전부 성공하면 onImported(true) 로 목록 탭 이동, 일부 실패면 onImported(false) 로 목록만 갱신하고 탭 유지.
import { useState } from "react";
import { importImageUrl } from "../api/client";
import { ui } from "../store/ui";

interface Props {
  projectId: string;
  onImported: (switchTab: boolean) => void | Promise<void>;
}

type RowStatus =
  | { kind: "pending" }
  | { kind: "running" }
  | { kind: "done" }
  | { kind: "failed"; message: string };

interface Row {
  key: string;
  url: string;
  label: string;
  status: RowStatus;
}

let _seq = 0;

function errMsg(e: unknown): string {
  const detail = (e as { response?: { data?: { detail?: unknown } } })?.response?.data?.detail;
  if (typeof detail === "string") return detail;
  return (e as Error)?.message || String(e);
}

/** 한 줄 → 주소 + (선택) 라벨. 같은 주소는 한 번만. */
function parseLines(text: string): { items: { url: string; label: string }[]; dupes: number } {
  const seen = new Set<string>();
  const items: { url: string; label: string }[] = [];
  let dupes = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const sp = line.search(/\s/);
    const url = sp < 0 ? line : line.slice(0, sp);
    const label = sp < 0 ? "" : line.slice(sp).trim();
    if (seen.has(url)) { dupes++; continue; }
    seen.add(url);
    items.push({ url, label });
  }
  return { items, dupes };
}

export default function ImageUrlImportTab({ projectId, onImported }: Props) {
  const [text, setText] = useState("");
  const [rows, setRows] = useState<Row[]>([]);
  const [running, setRunning] = useState(false);

  const patchRow = (key: string, patch: Partial<Row>) =>
    setRows((prev) => prev.map((r) => (r.key === key ? { ...r, ...patch } : r)));

  function handleAdd() {
    if (!text.trim() || running) return;
    const { items, dupes } = parseLines(text);
    const existing = new Set(rows.map((r) => r.url));
    const fresh = items.filter((it) => !existing.has(it.url));
    const skipped = dupes + (items.length - fresh.length);
    if (fresh.length === 0) {
      ui.error("새로 추가할 주소가 없습니다(이미 목록에 있거나 빈 입력).");
      return;
    }
    setRows((prev) => [
      ...prev,
      ...fresh.map((it) => ({ key: `img-${++_seq}`, url: it.url, label: it.label, status: { kind: "pending" } as RowStatus })),
    ]);
    setText("");
    if (skipped > 0) ui.success(`중복 ${skipped}줄은 건너뛰었습니다.`);
  }

  async function handleImportAll() {
    if (running) return;
    const targets = rows.filter((r) => r.status.kind === "pending" || r.status.kind === "failed");
    if (targets.length === 0) return;
    setRunning(true);
    let ok = 0;
    let fail = 0;
    try {
      for (const r of targets) {
        patchRow(r.key, { status: { kind: "running" } });
        try {
          await importImageUrl(projectId, r.url, r.label.trim());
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
      ui.success(`이미지 ${ok}장을 footage 로 가져왔습니다.`);
      setRows([]);
      await onImported(true);
    } else {
      ui.error(`${ok}장 성공, ${fail}장 실패했습니다. 실패한 주소는 목록에 남아 있습니다.`);
      setRows((prev) => prev.filter((x) => x.status.kind !== "done"));
      if (ok > 0) await onImported(false);
    }
  }

  const importable = rows.filter((r) => r.status.kind === "pending" || r.status.kind === "failed").length;
  const doneCount = rows.filter((r) => r.status.kind === "done").length;

  return (
    <div style={st.wrap}>
      <div style={st.hint}>
        이미지 주소를 넣으면 footage 폴더에 저장하고 이미지 자산으로 등록합니다.
        jpg·png·gif·webp 는 그대로, avif·bmp 등은 png 로 바꿔 저장합니다.
        웹페이지 주소가 아니라 이미지 파일 주소여야 합니다(이미지 오른쪽 클릭 → "이미지 주소 복사").
      </div>

      <div style={st.inputWrap}>
        <textarea
          style={st.textarea}
          rows={5}
          placeholder={
            "이미지 주소를 한 줄에 하나씩 넣어 주세요.\n" +
            "https://example.com/photo.jpg\n" +
            "https://example.com/cover.png 표지 사진   ← 주소 뒤에 라벨을 적을 수 있습니다"
          }
          value={text}
          disabled={running}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); handleAdd(); }
          }}
        />
        <div style={st.row}>
          <button style={st.btn} disabled={running || !text.trim()} onClick={handleAdd}>
            목록에 추가 (Ctrl+Enter)
          </button>
        </div>
      </div>

      {rows.length > 0 && (
        <>
          <div style={st.list}>
            {rows.map((r, i) => {
              const locked = running || r.status.kind === "done";
              return (
                <div key={r.key} style={st.card}>
                  <div style={st.index}>{i + 1}</div>
                  <img
                    src={r.url}
                    alt=""
                    style={st.thumb}
                    referrerPolicy="no-referrer"
                    onError={(e) => { (e.currentTarget as HTMLImageElement).style.visibility = "hidden"; }}
                  />
                  <div style={{ minWidth: 0, flex: 1, display: "flex", flexDirection: "column", gap: 6 }}>
                    <div style={st.url} title={r.url}>{r.url}</div>
                    <input
                      style={st.labelInput}
                      placeholder="라벨 (선택) — 비우면 파일 이름"
                      value={r.label}
                      disabled={locked}
                      onChange={(e) => patchRow(r.key, { label: e.target.value })}
                    />
                    {r.status.kind === "running" && <div style={st.hint}>가져오는 중...</div>}
                    {r.status.kind === "done" && <div style={st.ok}>완료</div>}
                    {r.status.kind === "failed" && <div style={st.error}>실패: {r.status.message}</div>}
                  </div>
                  <button
                    style={st.removeBtn}
                    disabled={r.status.kind === "running"}
                    onClick={() => setRows((prev) => prev.filter((x) => x.key !== r.key))}
                    title="목록에서 빼기"
                  >
                    ✕
                  </button>
                </div>
              );
            })}
          </div>
          <div style={st.footer}>
            <button style={st.primaryBtn} disabled={running || importable === 0} onClick={() => void handleImportAll()}>
              {running ? `가져오는 중... (${doneCount}/${doneCount + importable})` : `모두 가져오기 (${importable}장)`}
            </button>
            {!running && <button style={st.btn} onClick={() => setRows([])}>목록 비우기</button>}
          </div>
        </>
      )}
    </div>
  );
}

const st: Record<string, React.CSSProperties> = {
  wrap: { display: "flex", flexDirection: "column", gap: 16, maxWidth: 720 },
  inputWrap: { display: "flex", flexDirection: "column", gap: 8 },
  row: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" },
  textarea: {
    width: "100%", boxSizing: "border-box", padding: "8px 10px", background: "#111", color: "#eee",
    border: "1px solid #333", borderRadius: 6, fontSize: 13, fontFamily: "inherit", resize: "vertical",
  },
  btn: {
    padding: "8px 14px", background: "#2a2a2a", color: "#eee", border: "1px solid #444",
    borderRadius: 6, cursor: "pointer", fontSize: 14,
  },
  primaryBtn: {
    padding: "8px 18px", background: "#2563eb", color: "#fff",
    border: "none", borderRadius: 6, cursor: "pointer", fontSize: 14, fontWeight: 600,
  },
  list: { display: "flex", flexDirection: "column", gap: 10 },
  card: {
    display: "flex", gap: 12, alignItems: "flex-start", padding: 12,
    background: "#181818", border: "1px solid #2a2a2a", borderRadius: 8,
  },
  index: { fontSize: 12, color: "#666", width: 18, textAlign: "right", flexShrink: 0, paddingTop: 2 },
  thumb: { width: 96, height: 72, objectFit: "contain", borderRadius: 4, flexShrink: 0, background: "#000" },
  url: { fontSize: 12, color: "#bbb", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  labelInput: {
    padding: "6px 8px", background: "#111", color: "#eee",
    border: "1px solid #333", borderRadius: 4, fontSize: 13,
  },
  removeBtn: { background: "transparent", color: "#777", border: "none", cursor: "pointer", fontSize: 14, flexShrink: 0 },
  footer: { display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" },
  hint: { fontSize: 12, color: "#888" },
  error: { fontSize: 12, color: "#f87171", wordBreak: "break-word" },
  ok: { fontSize: 12, color: "#4ade80" },
};
