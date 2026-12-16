// #431 — 유튜브 업로드 준비 화면.
// 제목·설명·태그와 썸네일(최대 3개)을 대화형으로 만든다. 백엔드는 LLM 을 부르지 않으며,
// 이 화면에서 남긴 요청은 큐에 쌓여 Claude Code 에이전트가 처리한다(결과는 폴링으로 반영).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ui } from "../store/ui";
import {
  type PublishGptPrompt,
  type PublishMetadata,
  type PublishRequest,
  type PublishState,
  type PublishTarget,
  type PublishThumbnail,
  PUBLISH_TARGET_LABEL,
  capturePublishFrames,
  createPublishRequest,
  createPublishThumbnail,
  deletePublishFrame,
  deletePublishRequest,
  deletePublishThumbnail,
  getPublishState,
  publishErrorMessage,
  renderPublishThumbnail,
  updateGptPrompt,
  updatePublishMetadata,
  updatePublishThumbnail,
} from "../api/publish";
import YoutubeUploadPanel from "../components/YoutubeUploadPanel";

const MAX_THUMBNAILS = 3;
const TITLE_MAX = 100;
const DESCRIPTION_MAX = 5000;
const TAGS_TOTAL_MAX = 500;
const POLL_MS_ACTIVE = 4000;
const POLL_MS_IDLE = 15000;

type Draft = { title: string; description: string; tags: string };

function toDraft(md: PublishMetadata): Draft {
  return { title: md.title, description: md.description, tags: md.tags.join(", ") };
}

function parseTags(s: string): string[] {
  return s.split(",").map((t) => t.trim().replace(/^#/, "").trim()).filter(Boolean);
}

function tagsTotal(tags: string[]): number {
  return tags.reduce((n, t) => n + t.length + (t.includes(" ") ? 2 : 0), 0) + Math.max(0, tags.length - 1);
}

function sameDraft(a: Draft, b: Draft): boolean {
  return a.title === b.title && a.description === b.description && a.tags === b.tags;
}

/** 서버가 공백·태그 표기만 정리해 돌려줬으면 보낸 값을 기준으로 삼는다(입력란 그대로 유지,
 *  자동 저장 무한 반복 방지). 내용 자체가 달라졌으면 서버 값을 기준으로 삼는다. */
function sentDraftIfUnchanged(sent: Draft, saved: Draft): Draft {
  const norm = (d: Draft) => `${d.title.trim()}\u0000${d.description.trim()}\u0000${parseTags(d.tags).join(",")}`;
  return norm(sent) === norm(saved) ? sent : saved;
}

function fmtTime(iso: string | null): string {
  if (!iso) return "";
  try { return new Date(iso).toLocaleString("ko-KR"); } catch { return iso; }
}

/** 보안 컨텍스트가 아닌 http(Tailscale 주소 등)용 폴백 — 숨긴 textarea + execCommand('copy'). */
function legacyCopy(text: string): boolean {
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.top = "0";
  ta.style.left = "-9999px";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  try {
    ta.select();
    ta.setSelectionRange(0, text.length);
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    document.body.removeChild(ta);
  }
}

async function copyText(text: string, what: string) {
  let ok = false;
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch {
      ok = false;
    }
  }
  if (!ok) ok = legacyCopy(text);
  if (ok) ui.success(`${what} 복사했습니다`);
  else ui.error("클립보드 복사에 실패했습니다");
}

export default function Publish({ projectId, projectName, onBack }: {
  projectId: string;
  projectName?: string;
  onBack: () => void;
}) {
  const [state, setState] = useState<PublishState | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraftState] = useState<Draft>({ title: "", description: "", tags: "" });
  // 폴링 콜백에서 최신 draft 를 읽기 위한 거울.
  const draftRef = useRef<Draft>(draft);
  const setDraft = useCallback((d: Draft) => { draftRef.current = d; setDraftState(d); }, []);
  // 마지막으로 서버에서 받은(또는 저장한) 메타데이터 — 사용자 편집 여부 판정 기준.
  const baselineRef = useRef<Draft>({ title: "", description: "", tags: "" });
  const [serverChanged, setServerChanged] = useState(false);
  const [savingMeta, setSavingMeta] = useState(false);
  const [capturing, setCapturing] = useState(false);

  const applyState = useCallback((next: PublishState) => {
    setState(next);
    const incoming = toDraft(next.metadata);
    const base = baselineRef.current;
    if (sameDraft(incoming, base)) return;
    // 서버 값이 바뀜(에이전트 저장 등). 사용자가 손대지 않았으면 그대로 반영.
    if (sameDraft(draftRef.current, base)) {
      baselineRef.current = incoming;
      setDraft(incoming);
      setServerChanged(false);
    } else {
      setServerChanged(true);
    }
  }, [setDraft]);

  const reload = useCallback(async () => {
    try {
      applyState(await getPublishState(projectId));
      setLoadError(null);
    } catch (e) {
      setLoadError(publishErrorMessage(e));
    }
  }, [projectId, applyState]);

  useEffect(() => { void reload(); }, [reload]);

  const openCount = state?.requests.filter((r) => r.status === "open").length ?? 0;

  // 에이전트 결과 반영 — 대기 중 요청이 있으면 자주, 없으면 드물게 폴링.
  useEffect(() => {
    const id = window.setInterval(() => { void reload(); }, openCount > 0 ? POLL_MS_ACTIVE : POLL_MS_IDLE);
    return () => window.clearInterval(id);
  }, [reload, openCount]);

  const metaDirty = !sameDraft(draft, baselineRef.current);
  const parsedTags = useMemo(() => parseTags(draft.tags), [draft.tags]);

  async function saveMetadata(auto = false) {
    const sent = draftRef.current;
    setSavingMeta(true);
    try {
      const md = await updatePublishMetadata(projectId, {
        title: sent.title,
        description: sent.description,
        tags: parseTags(sent.tags),
      });
      // 저장 중 사용자가 더 입력했으면 입력란은 건드리지 않는다(커서 튐 방지). 기준값만 갱신.
      baselineRef.current = sentDraftIfUnchanged(sent, toDraft(md));
      if (!auto || sameDraft(draftRef.current, sent)) setDraft(baselineRef.current);
      setServerChanged(false);
      setState((s) => (s ? { ...s, metadata: md } : s));
      autoSaveErrorRef.current = null;
      if (!auto) ui.success("저장했습니다");
    } catch (e) {
      const msg = publishErrorMessage(e);
      // 자동 저장 실패는 같은 오류를 반복해서 띄우지 않는다.
      if (!auto || autoSaveErrorRef.current !== msg) ui.error(auto ? `자동 저장 실패: ${msg}` : msg);
      if (auto) autoSaveErrorRef.current = msg;
    } finally {
      setSavingMeta(false);
    }
  }

  // 입력을 멈추고 1.2초 지나면 자동 저장 — 저장 버튼을 안 눌러도 새로고침 때 사라지지 않게.
  const autoSaveErrorRef = useRef<string | null>(null);
  const saveRef = useRef(saveMetadata);
  saveRef.current = saveMetadata;
  useEffect(() => {
    if (!metaDirty || serverChanged) return;
    const id = window.setTimeout(() => { void saveRef.current(true); }, 1200);
    return () => window.clearTimeout(id);
  }, [draft, metaDirty, serverChanged]);

  // 저장 전에 창을 닫거나 새로고침하면 경고.
  useEffect(() => {
    if (!metaDirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [metaDirty]);

  function loadServerMetadata() {
    if (!state) return;
    const d = toDraft(state.metadata);
    baselineRef.current = d;
    setDraft(d);
    setServerChanged(false);
  }

  async function sendRequest(target: PublishTarget, message: string, thumbnailId?: string | null) {
    try {
      await createPublishRequest(projectId, target, message, thumbnailId);
      ui.info("요청을 남겼습니다. Claude 에이전트가 처리하면 이 화면에 자동으로 반영됩니다.", 6000);
      await reload();
      return true;
    } catch (e) {
      ui.error(publishErrorMessage(e));
      return false;
    }
  }

  async function cancelRequest(r: PublishRequest) {
    try {
      await deletePublishRequest(projectId, r.id);
      await reload();
    } catch (e) {
      ui.error(publishErrorMessage(e));
    }
  }

  async function addThumbnail() {
    try {
      await createPublishThumbnail(projectId);
      await reload();
    } catch (e) {
      ui.error(publishErrorMessage(e));
    }
  }

  async function captureAuto() {
    setCapturing(true);
    try {
      const res = await capturePublishFrames(projectId, []);
      if (res.frames.length) ui.success(`장면 ${res.frames.length}장을 캡처했습니다`);
      if (res.errors.length) ui.error(res.errors.slice(0, 3).join(" / "), 8000);
      await reload();
    } catch (e) {
      ui.error(publishErrorMessage(e));
    } finally {
      setCapturing(false);
    }
  }

  async function removeFrame(frameId: string) {
    try {
      await deletePublishFrame(projectId, frameId);
      await reload();
    } catch (e) {
      ui.error(publishErrorMessage(e));
    }
  }

  if (loadError && !state) {
    return (
      <div style={styles.page}>
        <div style={styles.header}>
          <button style={styles.backBtn} onClick={onBack}>← 편집기로</button>
        </div>
        <div style={{ color: "#f87171", padding: 24 }}>불러오지 못했습니다: {loadError}</div>
      </div>
    );
  }
  if (!state) {
    return <div style={{ ...styles.page, color: "#888", padding: 40 }}>불러오는 중...</div>;
  }

  const metaRequests = state.requests.filter((r) => r.target === "metadata");
  const newThumbRequests = state.requests.filter((r) => r.target === "thumbnail" && !r.thumbnail_id);

  return (
    <div style={styles.page}>
      <div style={styles.header}>
        <button style={styles.backBtn} onClick={onBack}>← 편집기로</button>
        <div style={styles.headerTitle}>유튜브 업로드 준비{projectName ? ` — ${projectName}` : ""}</div>
        {openCount > 0 && (
          <span
            style={styles.pendingBadge}
            title={`Claude 에이전트가 아직 처리하지 않은 요청 — ${(Object.keys(PUBLISH_TARGET_LABEL) as PublishTarget[])
              .map((k) => [k, state.requests.filter((r) => r.status === "open" && r.target === k).length] as const)
              .filter(([, n]) => n > 0)
              .map(([k, n]) => `${PUBLISH_TARGET_LABEL[k]} ${n}건`)
              .join(", ")}`}
          >
            처리 대기 {openCount}건
          </span>
        )}
      </div>
      <div style={styles.help}>
        원하는 내용을 말로 요청하면 Claude 에이전트가 제목·설명·태그와 썸네일을 만들어 이 화면에 채워 넣습니다.
        직접 고쳐 저장해도 됩니다. 요청 처리는 Claude 에게 "업로드 준비 요청 처리해줘"라고 말하면 시작됩니다.
      </div>

      <div style={styles.columns}>
        {/* ── 제목·설명·태그 ── */}
        <section style={styles.panel}>
          <div style={styles.panelTitle}>제목 · 설명 · 태그</div>
          {serverChanged && (
            <div style={styles.notice}>
              에이전트가 새 내용을 저장했습니다. 지금 편집 중인 내용은 아직 저장되지 않았습니다.
              <button style={styles.smallBtn} onClick={loadServerMetadata}>새 내용 불러오기</button>
            </div>
          )}
          <label style={styles.label}>
            제목 <Counter n={draft.title.trim().length} max={TITLE_MAX} />
            <button style={styles.copyBtn} onClick={() => copyText(draft.title, "제목을")}>복사</button>
          </label>
          <input
            style={styles.input}
            value={draft.title}
            onChange={(e) => setDraft({ ...draft, title: e.target.value })}
            placeholder="영상 제목"
          />
          <label style={styles.label}>
            설명 <Counter n={draft.description.trim().length} max={DESCRIPTION_MAX} />
            <button style={styles.copyBtn} onClick={() => copyText(draft.description, "설명을")}>복사</button>
          </label>
          <textarea
            style={{ ...styles.input, minHeight: 180, resize: "vertical" }}
            value={draft.description}
            onChange={(e) => setDraft({ ...draft, description: e.target.value })}
            placeholder="영상 설명"
          />
          <label style={styles.label}>
            태그 (쉼표로 구분) <Counter n={tagsTotal(parsedTags)} max={TAGS_TOTAL_MAX} />
            <button style={styles.copyBtn} onClick={() => copyText(parsedTags.join(","), "태그를")}>복사</button>
          </label>
          <input
            style={styles.input}
            value={draft.tags}
            onChange={(e) => setDraft({ ...draft, tags: e.target.value })}
            placeholder="예: 여름, 캠핑, 브이로그"
          />
          <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
            <button style={styles.primaryBtn} disabled={!metaDirty || savingMeta} onClick={() => saveMetadata()}>
              {savingMeta ? "저장 중..." : metaDirty ? "저장" : "저장됨"}
            </button>
            {serverChanged && metaDirty && (
              <span style={{ fontSize: 12, color: "#fbbf24", alignSelf: "center" }}>자동 저장 멈춤 — 직접 저장하거나 새 내용을 불러오세요</span>
            )}
            {metaDirty && (
              <button style={styles.smallBtn} onClick={loadServerMetadata}>되돌리기</button>
            )}
          </div>

          <RequestThread
            requests={metaRequests}
            placeholder="예: 제목 후보 3개 만들어 줘 / 설명에 타임스탬프 넣어 줘 / 태그 15개로 늘려 줘"
            onSend={(m) => sendRequest("metadata", m)}
            onCancel={cancelRequest}
          />
        </section>

        {/* ── 썸네일 ── */}
        <section style={styles.panel}>
          <div style={styles.panelTitle}>
            썸네일 ({state.thumbnails.length}/{MAX_THUMBNAILS})
            <span style={{ color: "#666", fontWeight: 400, fontSize: 12, marginLeft: 8 }}>1280×720 PNG · 2MB 이하</span>
          </div>
          {state.thumbnails.map((t) => (
            <ThumbnailCard
              key={t.id}
              projectId={projectId}
              thumb={t}
              requests={state.requests.filter((r) => r.target === "thumbnail" && r.thumbnail_id === t.id)}
              onChanged={reload}
              onSend={(m) => sendRequest("thumbnail", m, t.id)}
              onCancel={cancelRequest}
            />
          ))}
          {state.thumbnails.length < MAX_THUMBNAILS && (
            <div style={styles.subPanel}>
              <div style={{ fontSize: 13, color: "#ccc", marginBottom: 6 }}>새 썸네일</div>
              <button style={styles.smallBtn} onClick={addThumbnail}>+ 빈 썸네일 직접 만들기</button>
              <RequestThread
                requests={newThumbRequests}
                placeholder="예: 3번 씬 장면에 큰 노란 글씨로 '이게 된다고?' 넣은 썸네일 만들어 줘"
                onSend={(m) => sendRequest("thumbnail", m, null)}
                onCancel={cancelRequest}
              />
            </div>
          )}

          {/* ── #441 GPT 썸네일 프롬프트 ── */}
          <GptPromptPanel
            projectId={projectId}
            saved={state.gpt_prompt ?? null}
            requests={state.requests.filter((r) => r.target === "gpt_prompt")}
            onSend={(m) => sendRequest("gpt_prompt", m)}
            onCancel={cancelRequest}
          />

          {/* ── 장면 후보 ── */}
          <div style={{ ...styles.panelTitle, marginTop: 20 }}>
            장면 후보 ({state.frames.length})
            <button style={{ ...styles.smallBtn, marginLeft: 10 }} disabled={capturing} onClick={captureAuto}>
              {capturing ? "캡처 중..." : "씬에서 자동 캡처"}
            </button>
          </div>
          <div style={{ fontSize: 12, color: "#777", marginBottom: 8 }}>
            썸네일 재료가 되는 장면입니다. 요청할 때 "후보 2번 장면으로"처럼 말하거나, 레이아웃에 source 값을 넣으면 됩니다.
          </div>
          <div style={styles.frameGrid}>
            {state.frames.map((f, i) => (
              <div key={f.id} style={styles.frameCard}>
                <img src={f.url} alt="" style={styles.frameImg} loading="lazy" />
                <div style={styles.frameMeta}>
                  <span>#{i + 1}{f.scene_id != null ? ` · 씬 ${f.scene_id}` : ""}</span>
                  <span style={{ display: "flex", gap: 4 }}>
                    <button style={styles.tinyBtn} title="레이아웃에 쓸 source 값 복사"
                      onClick={() => copyText(`frame:${f.id}`, "source 값을")}>source</button>
                    <button style={styles.tinyBtn} onClick={() => removeFrame(f.id)} title="삭제">✕</button>
                  </span>
                </div>
              </div>
            ))}
          </div>
        </section>
      </div>

      {/* ── #436 유튜브에 올리기 (비공개 업로드 + API 옵션) ── */}
      <YoutubeUploadPanel
        projectId={projectId}
        thumbnails={state.thumbnails}
        refreshKey={`${state.metadata.updated_at}|${state.thumbnails.map((t) => `${t.id}:${t.rendered_at ?? ""}:${t.updated_at}`).join(",")}`}
        onChanged={reload}
      />
    </div>
  );
}

/** #441 — GPT(외부 이미지 생성)에 붙여 넣을 썸네일 프롬프트.
 *  "AI에게 프롬프트 요청" → target=gpt_prompt 요청을 큐에 넣고, 에이전트가 영상 내용을 보고 쓴 결과가
 *  폴링으로 채워진다. 고친 값은 자동 저장. */
function GptPromptPanel({ projectId, saved, requests, onSend, onCancel }: {
  projectId: string;
  saved: PublishGptPrompt | null;
  requests: PublishRequest[];
  onSend: (message: string) => Promise<boolean>;
  onCancel: (r: PublishRequest) => void;
}) {
  const [prompt, setPrompt] = useState(saved?.prompt ?? "");
  const [note, setNote] = useState(saved?.style_note ?? "");
  const [extra, setExtra] = useState("");   // 이번 요청에만 쓰는 추가 지시(저장 안 함)
  // 마지막으로 서버와 맞춘 값 — 편집 여부 판정과 폴링 반영 기준.
  // state 로 두어 저장 직후 "저장 대기" 표시가 바로 갱신되게 하고, ref 는 비동기 콜백용 거울.
  const [base, setBaseState] = useState({ prompt: saved?.prompt ?? "", note: saved?.style_note ?? "" });
  const baseRef = useRef(base);
  const setBase = useCallback((b: { prompt: string; note: string }) => {
    baseRef.current = b;
    setBaseState(b);
  }, []);
  const [sending, setSending] = useState(false);
  const promptDirty = prompt !== base.prompt;
  const noteDirty = note !== base.note;
  const dirty = promptDirty || noteDirty;
  const pending = requests.find((r) => r.status === "open") ?? null;
  const lastDone = [...requests].reverse().find((r) => r.status === "done") ?? null;

  // 서버 값이 바뀌었으면(에이전트 저장·다른 창) 사용자가 손대지 않은 필드만 반영.
  useEffect(() => {
    const incoming = { prompt: saved?.prompt ?? "", note: saved?.style_note ?? "" };
    const b = baseRef.current;
    const next = { ...b };
    if (incoming.prompt !== b.prompt && prompt === b.prompt) {
      next.prompt = incoming.prompt;
      setPrompt(incoming.prompt);
    }
    if (incoming.note !== b.note && note === b.note) {
      next.note = incoming.note;
      setNote(incoming.note);
    }
    if (next.prompt !== b.prompt || next.note !== b.note) setBase(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saved?.prompt, saved?.style_note]);

  async function requestAi() {
    if (pending) return;
    // 아직 저장 안 된 프롬프트 편집이 있으면 AI 결과로 바뀐다는 점을 먼저 확인.
    if (prompt && promptDirty) {
      const ok = await ui.confirm({
        title: "AI에게 프롬프트 요청",
        message: "AI가 작성을 마치면 직접 고친 프롬프트가 새 내용으로 바뀝니다. 요청할까요?",
        confirmLabel: "요청",
      });
      if (!ok) return;
    }
    const lines = ["GPT 썸네일 프롬프트를 작성해 주세요."];
    if (note.trim()) lines.push(`스타일 메모: ${note.trim()}`);
    if (extra.trim()) lines.push(`추가 지시: ${extra.trim()}`);
    setSending(true);
    const ok = await onSend(lines.join("\n"));
    setSending(false);
    if (ok) setExtra("");
  }

  // 입력을 멈추고 1.2초 지나면 자동 저장 — 바뀐 필드만 보낸다(에이전트가 쓴 프롬프트를 덮지 않게).
  const errRef = useRef<string | null>(null);
  useEffect(() => {
    if (!dirty) return;
    const sent = { prompt, note, promptDirty, noteDirty };
    const id = window.setTimeout(async () => {
      try {
        const gp = await updateGptPrompt(projectId, {
          ...(sent.promptDirty ? { prompt: sent.prompt } : {}),
          ...(sent.noteDirty ? { style_note: sent.note } : {}),
        });
        const b = baseRef.current;
        setBase({
          prompt: sent.promptDirty ? gp.prompt : b.prompt,
          note: sent.noteDirty ? gp.style_note : b.note,
        });
        errRef.current = null;
      } catch (e) {
        const msg = publishErrorMessage(e);
        if (errRef.current !== msg) ui.error(`프롬프트 자동 저장 실패: ${msg}`);
        errRef.current = msg;
      }
    }, 1200);
    return () => window.clearTimeout(id);
  }, [projectId, prompt, note, dirty, promptDirty, noteDirty, setBase]);

  return (
    <div style={styles.subPanel}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
        <span style={{ fontSize: 13, color: "#ccc" }}>GPT 프롬프트</span>
        {saved && saved.width > 0 && (
          <span style={{ fontSize: 12, color: "#666" }}>{saved.width}×{saved.height}</span>
        )}
        <button
          style={{ ...styles.smallBtn, marginLeft: "auto" }}
          disabled={!!pending || sending}
          onClick={requestAi}
          title={pending ? "처리 대기 중인 요청이 있습니다" : "Claude 에이전트가 영상 내용을 보고 프롬프트를 씁니다"}
        >
          {pending ? "AI가 작성 중(처리 대기)" : sending ? "요청 중..." : prompt ? "AI에게 다시 요청" : "AI에게 프롬프트 요청"}
        </button>
      </div>
      <div style={{ fontSize: 12, color: "#777", marginBottom: 6 }}>
        Claude 에이전트가 씬 나레이션·화면 문구·장면 후보를 보고 프롬프트를 씁니다. 복사해서 ChatGPT 이미지 생성에 붙여 넣으세요.
      </div>
      <input
        style={styles.input}
        value={note}
        onChange={(e) => setNote(e.target.value)}
        placeholder="스타일 메모(선택, 저장됨) — 예: 이전 편처럼 노란 글씨, 어두운 배경, 손그림 느낌"
      />
      <input
        style={{ ...styles.input, marginTop: 6 }}
        value={extra}
        onChange={(e) => setExtra(e.target.value)}
        placeholder="이번 요청 추가 지시(선택) — 예: 3번 씬 장면 중심으로, 문구는 '이게 된다고?'"
      />
      {pending && (
        <div style={{ ...styles.waitingMsg, marginTop: 8 }}>
          AI가 작성 중(처리 대기)... Claude 에게 "업로드 준비 요청 처리해줘"라고 말하면 시작됩니다.
          <button style={styles.tinyBtn} onClick={() => onCancel(pending)}>취소</button>
        </div>
      )}
      {!pending && lastDone?.resolution_note && (
        <div style={{ ...styles.agentMsg, marginTop: 8 }}>
          {lastDone.resolution_note}
          <div style={styles.msgTime}>
            {lastDone.resolved_by === "user" ? "직접 완료 처리" : "Claude"} · {fmtTime(lastDone.resolved_at)}
          </div>
        </div>
      )}
      <label style={styles.label}>
        프롬프트
        {dirty && <span style={{ color: "#888", fontWeight: 400, marginLeft: 6 }}>저장 대기</span>}
        {pending && <span style={{ color: "#fbbf24", fontWeight: 400, marginLeft: 6 }}>AI 작성 중에는 편집할 수 없습니다</span>}
        <button style={styles.copyBtn} disabled={!prompt} onClick={() => copyText(prompt, "프롬프트를")}>복사</button>
      </label>
      <textarea
        style={{ ...styles.input, minHeight: 200, resize: "vertical", fontSize: 13, ...(pending ? { opacity: 0.6 } : {}) }}
        value={prompt}
        readOnly={!!pending}
        onChange={(e) => { if (!pending) setPrompt(e.target.value); }}
        placeholder="'AI에게 프롬프트 요청'을 누르면 작성이 끝난 뒤 여기에 채워집니다. 직접 고쳐도 됩니다."
      />
    </div>
  );
}

function Counter({ n, max }: { n: number; max: number }) {
  return <span style={{ color: n > max ? "#f87171" : "#666", fontWeight: 400, marginLeft: 6 }}>{n}/{max}</span>;
}

function RequestThread({ requests, placeholder, onSend, onCancel }: {
  requests: PublishRequest[];
  placeholder: string;
  onSend: (message: string) => Promise<boolean>;
  onCancel: (r: PublishRequest) => void;
}) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);

  async function send() {
    const m = text.trim();
    if (!m) return;
    setSending(true);
    const ok = await onSend(m);
    setSending(false);
    if (ok) setText("");
  }

  return (
    <div style={{ marginTop: 14 }}>
      <div style={{ fontSize: 12, color: "#888", marginBottom: 6 }}>Claude 에게 요청</div>
      {requests.length > 0 && (
        <div style={styles.thread}>
          {requests.map((r) => (
            <div key={r.id} style={{ marginBottom: 8 }}>
              <div style={styles.userMsg}>
                {r.message}
                <div style={styles.msgTime}>{fmtTime(r.created_at)}</div>
              </div>
              {r.status === "open" ? (
                <div style={styles.waitingMsg}>
                  처리 대기 중...
                  <button style={styles.tinyBtn} onClick={() => onCancel(r)}>취소</button>
                </div>
              ) : (
                <div style={styles.agentMsg}>
                  {r.resolution_note || "처리했습니다."}
                  <div style={styles.msgTime}>
                    {r.resolved_by === "user" ? "직접 완료 처리" : "Claude"} · {fmtTime(r.resolved_at)}
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
      <div style={{ display: "flex", gap: 6 }}>
        <textarea
          style={{ ...styles.input, minHeight: 52, flex: 1, resize: "vertical" }}
          value={text}
          placeholder={placeholder}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void send(); }
          }}
        />
        <button style={styles.primaryBtn} disabled={sending || !text.trim()} onClick={send} title="Ctrl+Enter">
          요청
        </button>
      </div>
    </div>
  );
}

function ThumbnailCard({ projectId, thumb, requests, onChanged, onSend, onCancel }: {
  projectId: string;
  thumb: PublishThumbnail;
  requests: PublishRequest[];
  onChanged: () => Promise<void>;
  onSend: (message: string) => Promise<boolean>;
  onCancel: (r: PublishRequest) => void;
}) {
  const [rendering, setRendering] = useState(false);
  const [jsonOpen, setJsonOpen] = useState(false);
  const [bigView, setBigView] = useState(false);
  const [jsonText, setJsonText] = useState(() => JSON.stringify(thumb.layout, null, 2));
  const [jsonDirty, setJsonDirty] = useState(false);

  // 에이전트가 레이아웃을 바꾸면 편집 중이 아닐 때만 따라간다.
  useEffect(() => {
    if (!jsonDirty) setJsonText(JSON.stringify(thumb.layout, null, 2));
  }, [thumb.layout, jsonDirty]);

  const stale = !!thumb.rendered_at && thumb.updated_at > thumb.rendered_at;

  async function render() {
    setRendering(true);
    try {
      const t = await renderPublishThumbnail(projectId, thumb.id);
      if (t.render_error) ui.error(`렌더 실패: ${t.render_error}`, 8000);
      await onChanged();
    } catch (e) {
      ui.error(publishErrorMessage(e));
    } finally {
      setRendering(false);
    }
  }

  async function saveJson(andRender: boolean) {
    let layout: Record<string, unknown>;
    try {
      layout = JSON.parse(jsonText);
    } catch {
      ui.error("JSON 형식이 올바르지 않습니다");
      return;
    }
    try {
      await updatePublishThumbnail(projectId, thumb.id, { layout });
      setJsonDirty(false);
      if (andRender) await render();
      else await onChanged();
    } catch (e) {
      ui.error(publishErrorMessage(e));
    }
  }

  async function rename() {
    const label = await ui.prompt({ title: "썸네일 이름", defaultValue: thumb.label, confirmLabel: "변경" });
    if (label == null) return;
    try {
      await updatePublishThumbnail(projectId, thumb.id, { label });
      await onChanged();
    } catch (e) {
      ui.error(publishErrorMessage(e));
    }
  }

  async function remove() {
    const ok = await ui.confirm({
      title: "썸네일 삭제",
      message: `"${thumb.label}" 썸네일을 삭제할까요?`,
      variant: "danger",
      confirmLabel: "삭제",
    });
    if (!ok) return;
    try {
      await deletePublishThumbnail(projectId, thumb.id);
      await onChanged();
    } catch (e) {
      ui.error(publishErrorMessage(e));
    }
  }

  return (
    <div style={styles.subPanel}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
        <span style={{ color: "#fff", fontWeight: 700, cursor: "pointer" }} onClick={rename} title="이름 변경">
          {thumb.label || "썸네일"}
        </span>
        {stale && <span style={styles.staleBadge}>변경됨 · 다시 렌더 필요</span>}
        <span style={{ flex: 1 }} />
        <button style={styles.smallBtn} disabled={rendering} onClick={render}>
          {rendering ? "렌더 중..." : "렌더"}
        </button>
        {thumb.image_url && (
          <a style={{ ...styles.smallBtn, textDecoration: "none" }} href={thumb.image_url}
            download={`thumbnail_${thumb.label || thumb.id}.png`}>
            내려받기
          </a>
        )}
        <button style={styles.smallBtn} onClick={remove}>삭제</button>
      </div>
      {thumb.image_url ? (
        bigView ? (
          <img src={thumb.image_url} alt={thumb.label} style={styles.thumbImg}
            onClick={() => setBigView(false)} title="클릭하면 유튜브 크기로" />
        ) : (
          // 유튜브에서 실제로 보이는 크기(CSS px)로 미리보기 — 홈 피드 360x202, 옆 추천 목록 168x94.
          <div style={{ display: "flex", gap: 14, alignItems: "flex-end", flexWrap: "wrap" }}>
            {YT_PREVIEW_SIZES.map((s) => (
              <div key={s.label}>
                <img src={thumb.image_url!} alt={thumb.label}
                  style={{ width: s.w, height: s.h, objectFit: "cover", borderRadius: s.r, display: "block" }} />
                <div style={{ fontSize: 11, color: "#888", marginTop: 3 }}>{s.label} {s.w}x{s.h}</div>
              </div>
            ))}
            <button style={styles.tinyBtn} onClick={() => setBigView(true)}>원본 크기로 보기</button>
          </div>
        )
      ) : (
        <div style={styles.thumbEmpty}>아직 렌더하지 않았습니다</div>
      )}
      {thumb.render_error && <div style={styles.errorText}>렌더 실패: {thumb.render_error}</div>}
      {thumb.render_warnings.length > 0 && (
        <div style={styles.warnText}>{thumb.render_warnings.join(" / ")}</div>
      )}
      {thumb.image_url && (
        <div style={{ fontSize: 11, color: "#666", marginTop: 4 }}>
          {(thumb.size_bytes / 1024).toFixed(0)}KB · {fmtTime(thumb.rendered_at)}
        </div>
      )}

      <button style={{ ...styles.tinyBtn, marginTop: 8 }} onClick={() => setJsonOpen((v) => !v)}>
        {jsonOpen ? "▾" : "▸"} 레이아웃 JSON 직접 편집
      </button>
      {jsonOpen && (
        <div style={{ marginTop: 6 }}>
          <textarea
            style={{ ...styles.input, minHeight: 200, fontFamily: "monospace", fontSize: 12 }}
            value={jsonText}
            onChange={(e) => { setJsonText(e.target.value); setJsonDirty(true); }}
            spellCheck={false}
          />
          <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
            <button style={styles.primaryBtn} disabled={!jsonDirty} onClick={() => saveJson(true)}>저장 후 렌더</button>
            <button style={styles.smallBtn} disabled={!jsonDirty} onClick={() => saveJson(false)}>저장만</button>
            {jsonDirty && (
              <button style={styles.smallBtn} onClick={() => {
                setJsonText(JSON.stringify(thumb.layout, null, 2));
                setJsonDirty(false);
              }}>되돌리기</button>
            )}
          </div>
        </div>
      )}

      <RequestThread
        requests={requests}
        placeholder="예: 글씨를 더 크게, 배경은 장면 후보 4번으로 바꿔 줘"
        onSend={onSend}
        onCancel={onCancel}
      />
    </div>
  );
}

/** 유튜브 데스크톱에서 썸네일이 실제로 보이는 크기(대략값, CSS px). */
const YT_PREVIEW_SIZES = [
  { label: "홈 피드", w: 360, h: 202, r: 12 },
  { label: "옆 추천 목록", w: 168, h: 94, r: 8 },
];

const styles: Record<string, React.CSSProperties> = {
  page: { minHeight: "100vh", background: "#0f0f0f", color: "#ddd", padding: "16px 24px 60px" },
  header: { display: "flex", alignItems: "center", gap: 12, marginBottom: 8 },
  headerTitle: { color: "#fff", fontSize: 20, fontWeight: 700 },
  backBtn: { padding: "8px 14px", background: "#252525", color: "#ccc", border: "1px solid #333", borderRadius: 8, cursor: "pointer", fontSize: 13 },
  pendingBadge: { background: "#3a2a0a", color: "#fbbf24", border: "1px solid #5a4210", borderRadius: 999, padding: "3px 10px", fontSize: 12, fontWeight: 600 },
  help: { color: "#888", fontSize: 13, lineHeight: 1.6, marginBottom: 16, maxWidth: 900 },
  columns: { display: "flex", gap: 20, alignItems: "flex-start", flexWrap: "wrap" },
  panel: { flex: "1 1 460px", minWidth: 0, background: "#161616", border: "1px solid #262626", borderRadius: 12, padding: 16 },
  panelTitle: { color: "#fff", fontSize: 15, fontWeight: 700, marginBottom: 12, display: "flex", alignItems: "center" },
  subPanel: { background: "#1c1c1c", border: "1px solid #2a2a2a", borderRadius: 10, padding: 12, marginBottom: 14 },
  label: { display: "flex", alignItems: "center", fontSize: 13, color: "#bbb", margin: "12px 0 6px", fontWeight: 600 },
  input: { width: "100%", boxSizing: "border-box", background: "#222", color: "#eee", border: "1px solid #3a3a3a", borderRadius: 6, padding: "8px 10px", fontSize: 14, outline: "none", fontFamily: "inherit" },
  copyBtn: { marginLeft: "auto", background: "transparent", color: "#8b8bf5", border: "none", cursor: "pointer", fontSize: 12 },
  primaryBtn: { padding: "8px 16px", background: "#6366f1", color: "#fff", border: "none", borderRadius: 7, cursor: "pointer", fontSize: 13 },
  smallBtn: { padding: "6px 12px", background: "#252525", color: "#ccc", border: "1px solid #3a3a3a", borderRadius: 6, cursor: "pointer", fontSize: 12 },
  tinyBtn: { padding: "2px 8px", background: "#252525", color: "#aaa", border: "1px solid #333", borderRadius: 5, cursor: "pointer", fontSize: 11 },
  notice: { display: "flex", alignItems: "center", gap: 10, background: "#1e1b4b", border: "1px solid #312e81", color: "#c7d2fe", borderRadius: 8, padding: "8px 10px", fontSize: 12 },
  thread: { maxHeight: 280, overflowY: "auto", background: "#121212", border: "1px solid #242424", borderRadius: 8, padding: 8, marginBottom: 8 },
  userMsg: { background: "#1e1b4b", color: "#e0e7ff", borderRadius: 8, padding: "6px 10px", fontSize: 13, whiteSpace: "pre-wrap", marginLeft: 40 },
  agentMsg: { background: "#1a2a1a", color: "#d1fae5", borderRadius: 8, padding: "6px 10px", fontSize: 13, whiteSpace: "pre-wrap", marginTop: 4, marginRight: 40 },
  waitingMsg: { display: "flex", alignItems: "center", gap: 8, color: "#fbbf24", fontSize: 12, marginTop: 4 },
  msgTime: { color: "#777", fontSize: 10, marginTop: 2 },
  thumbImg: { width: "100%", aspectRatio: "16 / 9", objectFit: "contain", background: "#000", borderRadius: 6, display: "block" },
  thumbEmpty: { width: "100%", aspectRatio: "16 / 9", background: "#111", border: "1px dashed #333", borderRadius: 6, display: "flex", alignItems: "center", justifyContent: "center", color: "#555", fontSize: 13 },
  staleBadge: { background: "#3a2a0a", color: "#fbbf24", borderRadius: 999, padding: "1px 8px", fontSize: 11 },
  errorText: { color: "#f87171", fontSize: 12, marginTop: 6 },
  warnText: { color: "#fbbf24", fontSize: 12, marginTop: 6 },
  frameGrid: { display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(150px, 1fr))", gap: 8 },
  frameCard: { background: "#1c1c1c", border: "1px solid #2a2a2a", borderRadius: 6, overflow: "hidden" },
  frameImg: { width: "100%", aspectRatio: "16 / 9", objectFit: "cover", display: "block", background: "#000" },
  frameMeta: { display: "flex", justifyContent: "space-between", alignItems: "center", padding: "4px 6px", fontSize: 11, color: "#999" },
};
