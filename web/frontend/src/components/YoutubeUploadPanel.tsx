// #436 — 업로드 준비 화면의 "유튜브에 올리기" 패널.
// YouTube Data API v3 로 비공개(임시저장) 업로드 + API 로 되는 옵션만 지정한다.
// 최종 화면·카드·댓글·공개 예약은 업로드 후 스튜디오에서 사용자가 마저 한다.
import { useCallback, useEffect, useRef, useState } from "react";
import { ui } from "../store/ui";
import { bgmRenderOutputUrl, renderOutputUrl } from "../api/client";
import {
  type PublishThumbnail,
  type YoutubeAuthStatus,
  type YoutubeChapters,
  type YoutubeFileInfo,
  type YoutubeJob,
  type YoutubeState,
  type YoutubeUploadOptions,
  type YoutubeUploadRecord,
  type YoutubeVideoSource,
  getYoutubeAuthStatus,
  getYoutubeChapters,
  getYoutubeJob,
  getYoutubeState,
  listYoutubePlaylists,
  publishErrorMessage,
  publishErrorStatus,
  resetYoutubeOptions,
  retryYoutubeExtras,
  saveYoutubeOptions,
  saveYoutubeSeriesDefaults,
  startYoutubeLogin,
  startYoutubeUpload,
  youtubeLogout,
} from "../api/publish";

const JOB_POLL_MS = 1000;
const LOGIN_POLL_MS = 2000;

const PRIVACY_LABEL: Record<string, string> = { private: "비공개", unlisted: "일부 공개", public: "공개" };
const SOURCE_LABEL: Record<string, string> = {
  project: "이 프로젝트에 저장된 값",
  series: "시리즈 기본값",
  default: "기본값",
};

function fmtTime(iso: string | null | undefined): string {
  if (!iso) return "";
  try { return new Date(iso).toLocaleString("ko-KR"); } catch { return iso; }
}

function fmtMB(n: number): string {
  return `${(n / (1024 * 1024)).toFixed(1)}MB`;
}

export default function YoutubeUploadPanel({ projectId, thumbnails, refreshKey, onChanged }: {
  projectId: string;
  thumbnails: PublishThumbnail[];
  /** 제목·썸네일 등 사전 점검에 영향을 주는 값이 바뀌면 달라지는 키 — 바뀌면 점검을 다시 읽는다. */
  refreshKey: string;
  /** 업로드·기록 변경 후 부모 상태를 다시 읽는다. */
  onChanged: () => void;
}) {
  const [data, setData] = useState<YoutubeState | null>(null);
  const [auth, setAuth] = useState<YoutubeAuthStatus | null>(null);
  const [opts, setOpts] = useState<YoutubeUploadOptions | null>(null);
  const [thumbId, setThumbId] = useState<string | null>(null);
  const [videoSource, setVideoSource] = useState<YoutubeVideoSource>("final");
  const [job, setJob] = useState<YoutubeJob>({ status: "idle" });
  const [optsDirty, setOptsDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loginWaiting, setLoginWaiting] = useState(false);
  const [playlists, setPlaylists] = useState<{ id: string; title: string; privacy_status: string }[] | null>(null);
  const [chapters, setChapters] = useState<YoutubeChapters | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const initRef = useRef(false);
  const sourceRef = useRef<YoutubeVideoSource>("final");

  const reload = useCallback(async () => {
    try {
      const d = await getYoutubeState(projectId, sourceRef.current);
      setData(d);
      setJob(d.job);
      if (!initRef.current) {
        initRef.current = true;
        setOpts(d.options);
        setThumbId(d.thumbnail_id);
      }
    } catch (e) {
      ui.error(publishErrorMessage(e));
    }
  }, [projectId]);

  const reloadAuth = useCallback(async (check = false) => {
    try {
      setAuth(await getYoutubeAuthStatus(check));
    } catch (e) {
      ui.error(publishErrorMessage(e));
    }
  }, []);

  useEffect(() => { void reloadAuth(true); }, [reloadAuth]);
  useEffect(() => { void reload(); }, [reload, refreshKey]);

  // 업로드 진행 중이면 작업 상태를 폴링(다른 화면에 갔다 와도 이어 봄).
  useEffect(() => {
    if (job.status !== "running") return;
    const id = window.setInterval(async () => {
      try {
        const j = await getYoutubeJob(projectId);
        setJob(j);
        if (j.status === "done") {
          ui.success(j.message || "업로드 완료", 6000);
          await reload();
          onChanged();
        } else if (j.status === "error") {
          ui.error(j.error || "업로드 실패", 10000);
          if (j.error_code?.startsWith("auth_")) void reloadAuth();
          await reload();
        }
      } catch { /* 일시 오류 — 다음 폴링에서 다시 */ }
    }, JOB_POLL_MS);
    return () => window.clearInterval(id);
  }, [job.status, projectId, reload, reloadAuth, onChanged]);

  // 로그인 창을 연 뒤 완료될 때까지 상태를 폴링.
  useEffect(() => {
    if (!loginWaiting) return;
    const id = window.setInterval(async () => {
      try {
        const a = await getYoutubeAuthStatus(false);
        setAuth(a);
        if (!a.login.pending) {
          setLoginWaiting(false);
          if (a.login.error) ui.error(a.login.error, 8000);
          else if (a.logged_in) ui.success(`유튜브 로그인 완료${a.channel_title ? ` — ${a.channel_title}` : ""}`);
        }
      } catch { /* 다음 폴링 */ }
    }, LOGIN_POLL_MS);
    return () => window.clearInterval(id);
  }, [loginWaiting]);

  function patch(p: Partial<YoutubeUploadOptions>) {
    setOpts((o) => (o ? { ...o, ...p } : o));
    setOptsDirty(true);
  }

  async function login() {
    // 팝업 차단을 피하려고 클릭 시점에 빈 창을 먼저 연다.
    const w = window.open("", "_blank");
    try {
      const { auth_url } = await startYoutubeLogin();
      if (w) w.location.href = auth_url;
      else window.open(auth_url, "_blank");
      setLoginWaiting(true);
      ui.info("열린 창에서 구글 계정으로 로그인하세요. '확인되지 않은 앱' 경고가 나오면 고급 → 계속을 누르세요.", 10000);
    } catch (e) {
      try { w?.close(); } catch { /* ignore */ }
      ui.error(publishErrorMessage(e));
    }
  }

  async function logout() {
    const ok = await ui.confirm({ title: "유튜브 로그아웃", message: "저장된 로그인 정보를 지우고 권한을 철회할까요?", confirmLabel: "로그아웃" });
    if (!ok) return;
    try {
      await youtubeLogout();
      await reloadAuth();
    } catch (e) {
      ui.error(publishErrorMessage(e));
    }
  }

  async function saveOpts() {
    if (!opts) return;
    try {
      const r = await saveYoutubeOptions(projectId, opts, thumbId);
      setOpts(r.options);
      setOptsDirty(false);
      ui.success("업로드 옵션을 저장했습니다");
      await reload();
    } catch (e) {
      ui.error(publishErrorMessage(e));
    }
  }

  async function saveSeriesDefaults() {
    if (!opts || !data) return;
    const ok = await ui.confirm({
      title: "시리즈 기본값으로 저장",
      message: `지금 옵션을 '${data.series}' 시리즈의 기본값으로 저장할까요? 이 시리즈의 새 업로드에 자동으로 채워집니다.`,
      confirmLabel: "저장",
    });
    if (!ok) return;
    try {
      await saveYoutubeSeriesDefaults(projectId, opts);
      ui.success("시리즈 기본값을 저장했습니다");
      await reload();
    } catch (e) {
      ui.error(publishErrorMessage(e));
    }
  }

  async function useSeriesDefaults() {
    try {
      const r = await resetYoutubeOptions(projectId);
      setOpts(r.options);
      setOptsDirty(false);
      ui.success(`${SOURCE_LABEL[r.options_source]}으로 되돌렸습니다`);
      await reload();
    } catch (e) {
      ui.error(publishErrorMessage(e));
    }
  }

  async function loadPlaylists() {
    try {
      setPlaylists(await listYoutubePlaylists());
    } catch (e) {
      ui.error(publishErrorMessage(e));
    }
  }

  async function previewChapters() {
    try {
      setChapters(await getYoutubeChapters(projectId));
    } catch (e) {
      ui.error(publishErrorMessage(e));
    }
  }

  async function upload(confirmReupload = false) {
    if (!opts) return;
    setBusy(true);
    try {
      const r = await startYoutubeUpload(projectId, {
        options: opts,
        thumbnail_id: thumbId,
        video_source: videoSource,
        confirm_reupload: confirmReupload,
      });
      setOptsDirty(false);
      setJob({ status: "running", task_id: r.task_id, percent: 0, message: "업로드 시작...", warnings: r.warnings });
    } catch (e) {
      const status = publishErrorStatus(e);
      const msg = publishErrorMessage(e);
      if (status === 409 && !confirmReupload && msg.startsWith("이미 올린 영상")) {
        const ok = await ui.confirm({
          title: "다시 올릴까요?",
          message: `${msg}\n\n같은 영상을 또 올리려는 게 맞으면 '다시 올리기'를 누르세요.`,
          variant: "danger",
          confirmLabel: "다시 올리기",
        });
        setBusy(false);
        if (ok) await upload(true);
        return;
      }
      ui.error(msg, 8000);
    } finally {
      setBusy(false);
    }
  }

  async function retryExtras() {
    setBusy(true);
    try {
      const rec = await retryYoutubeExtras(projectId);
      const failed = [rec.thumbnail_error, rec.captions_error, rec.playlist_error].filter(Boolean);
      if (failed.length) ui.error(`아직 실패: ${failed.join(" / ")}`, 10000);
      else ui.success("남은 단계를 마쳤습니다");
      await reload();
      onChanged();
    } catch (e) {
      ui.error(publishErrorMessage(e));
      if (publishErrorStatus(e) === 401) void reloadAuth();
    } finally {
      setBusy(false);
    }
  }

  function changeSource(s: YoutubeVideoSource) {
    sourceRef.current = s;
    setVideoSource(s);
    void reload();
  }

  if (!data || !opts) {
    return <section style={st.panel}><div style={st.title}>유튜브에 올리기</div><div style={st.muted}>불러오는 중...</div></section>;
  }

  const pf = data.preflight;
  const running = job.status === "running";
  const renderedThumbs = thumbnails.filter((t) => t.image_url);
  const hasBgm = pf.videos.final_with_bgm?.exists;
  const canUpload = !!auth?.logged_in && pf.errors.length === 0 && !running && !busy;
  const locEntries = Object.entries(opts.localizations || {});

  return (
    <section style={st.panel}>
      <div style={st.title}>
        유튜브에 올리기
        <span style={st.titleNote}>비공개로 올린 뒤 스튜디오에서 마무리·공개 예약</span>
      </div>

      {/* ── 계정 ── */}
      <AuthBox auth={auth} waiting={loginWaiting} onLogin={login} onLogout={logout} onRecheck={() => reloadAuth(true)} />

      {/* ── 지난 업로드 기록 ── */}
      {data.record && (
        <RecordBox record={data.record} todo={data.studio_todo} historyCount={data.history.length}
          busy={busy || running} onRetry={retryExtras} />
      )}

      {/* ── 올릴 영상 미리보기 (#437) ── */}
      <VideoPreview projectId={projectId} source={videoSource} info={pf.videos[videoSource]} />

      {/* ── 옵션 ── */}
      <div style={st.sub}>
        <div style={st.subTitle}>
          업로드 옵션
          <span style={st.sourceBadge}>{SOURCE_LABEL[data.options_source]}{data.series ? ` · 시리즈 '${data.series}'` : ""}</span>
          {optsDirty && <span style={{ ...st.sourceBadge, color: "#fbbf24" }}>저장 안 됨</span>}
        </div>

        <div style={st.grid}>
          <Field label="공개 범위">
            <select style={st.input} value={opts.privacy_status}
              onChange={(e) => patch({ privacy_status: e.target.value as YoutubeUploadOptions["privacy_status"] })}>
              <option value="private">비공개 (권장 — 스튜디오에서 공개 예약)</option>
              <option value="unlisted">일부 공개</option>
              <option value="public">공개</option>
            </select>
          </Field>
          <Field label="올릴 영상">
            <select style={st.input} value={videoSource} onChange={(e) => changeSource(e.target.value as YoutubeVideoSource)}>
              <option value="final">final_output.mp4{pf.videos.final?.exists ? ` (${fmtMB(pf.videos.final.size_bytes)})` : " — 없음"}</option>
              {hasBgm && <option value="final_with_bgm">BGM 입힌 영상 final_with_bgm.mp4 ({fmtMB(pf.videos.final_with_bgm.size_bytes)})</option>}
            </select>
          </Field>
          <Field label="썸네일">
            <select style={st.input} value={thumbId ?? ""} onChange={(e) => { setThumbId(e.target.value || null); setOptsDirty(true); }}>
              <option value="">올리지 않음 (유튜브 자동 썸네일)</option>
              {renderedThumbs.map((t) => <option key={t.id} value={t.id}>{t.label || t.id}</option>)}
            </select>
          </Field>
          <Field label="카테고리">
            <select style={st.input} value={opts.category_id} onChange={(e) => patch({ category_id: e.target.value })}>
              {data.categories.map((c) => <option key={c.id} value={c.id}>{c.label} ({c.id})</option>)}
              {!data.categories.some((c) => c.id === opts.category_id) && <option value={opts.category_id}>ID {opts.category_id}</option>}
            </select>
          </Field>
        </div>

        <div style={st.checks}>
          <Radio2 label="아동용 영상인가요?" value={opts.made_for_kids} yes="예, 아동용" no="아니요"
            onChange={(v) => patch({ made_for_kids: v })} />
          <Radio2 label="합성·변형 콘텐츠(AI 음성 등)가 있나요?" value={opts.contains_synthetic_media} yes="예" no="아니요"
            onChange={(v) => patch({ contains_synthetic_media: v })} />
          <Radio2 label="유료 PPL(간접 광고)이 있나요?" value={opts.has_paid_product_placement} yes="예" no="아니요"
            onChange={(v) => patch({ has_paid_product_placement: v })} />
        </div>

        <div style={st.checks}>
          <Check label="구독자에게 알림" value={opts.notify_subscribers} onChange={(v) => patch({ notify_subscribers: v })} />
          <Check label="자막 올리기 (final_output.sbv)" value={opts.upload_captions} disabled={!pf.subtitle.exists}
            onChange={(v) => patch({ upload_captions: v })} />
          <Check label="설명에 챕터 자동 추가" value={opts.auto_chapters} onChange={(v) => patch({ auto_chapters: v })} />
          {opts.auto_chapters && <button style={st.tinyBtn} onClick={previewChapters}>챕터 미리보기</button>}
        </div>
        {opts.auto_chapters && chapters && (
          <div style={st.chapterBox}>
            {chapters.text ? <pre style={st.pre}>{chapters.text}</pre> : <div style={st.muted}>만들 수 있는 챕터가 없습니다</div>}
            {chapters.warnings.map((w, i) => <div key={i} style={st.warn}>{w}</div>)}
            <div style={st.muted}>씬 제목과 렌더 타임라인으로 만듭니다. 첫 챕터는 00:00, 3개 이상·각 10초 이상이어야 유튜브가 인식합니다.</div>
          </div>
        )}

        <div style={st.grid}>
          <Field label="재생목록">
            <div style={{ display: "flex", gap: 6 }}>
              <select style={{ ...st.input, flex: 1 }} value={opts.playlist_id}
                onChange={(e) => {
                  const pl = playlists?.find((p) => p.id === e.target.value);
                  patch({ playlist_id: e.target.value, playlist_title: pl?.title ?? "" });
                }}>
                <option value="">넣지 않음</option>
                {opts.playlist_id && !playlists?.some((p) => p.id === opts.playlist_id) && (
                  <option value={opts.playlist_id}>{opts.playlist_title || opts.playlist_id}</option>
                )}
                {playlists?.map((p) => <option key={p.id} value={p.id}>{p.title} ({PRIVACY_LABEL[p.privacy_status] ?? p.privacy_status})</option>)}
              </select>
              <button style={st.smallBtn} disabled={!auth?.logged_in} onClick={loadPlaylists}>목록 불러오기</button>
            </div>
          </Field>
        </div>

        <button style={{ ...st.tinyBtn, marginTop: 8 }} onClick={() => setShowAdvanced((v) => !v)}>
          {showAdvanced ? "▾" : "▸"} 세부 옵션 (언어·라이선스·퍼가기·촬영 날짜·다른 언어 제목)
        </button>
        {showAdvanced && (
          <div style={{ marginTop: 8 }}>
            <div style={st.grid}>
              <Field label="제목·설명 언어 (예: ko)">
                <input style={st.input} value={opts.default_language} onChange={(e) => patch({ default_language: e.target.value })} />
              </Field>
              <Field label="영상 음성 언어 (예: ko)">
                <input style={st.input} value={opts.default_audio_language} onChange={(e) => patch({ default_audio_language: e.target.value })} />
              </Field>
              <Field label="라이선스">
                <select style={st.input} value={opts.license} onChange={(e) => patch({ license: e.target.value as YoutubeUploadOptions["license"] })}>
                  <option value="youtube">표준 YouTube 라이선스</option>
                  <option value="creativeCommon">크리에이티브 커먼즈 - 저작자 표시</option>
                </select>
              </Field>
              <Field label="촬영 날짜 (위치는 넣지 않음)">
                <input style={st.input} type="date" value={opts.recording_date} onChange={(e) => patch({ recording_date: e.target.value })} />
              </Field>
              <Field label="자막 언어">
                <input style={st.input} value={opts.caption_language} onChange={(e) => patch({ caption_language: e.target.value })} />
              </Field>
              <Field label="자막 트랙 이름 (비워도 됨)">
                <input style={st.input} value={opts.caption_name} onChange={(e) => patch({ caption_name: e.target.value })} />
              </Field>
            </div>
            <div style={st.checks}>
              <Check label="다른 사이트에 퍼가기 허용" value={opts.embeddable} onChange={(v) => patch({ embeddable: v })} />
              <Check label="영상 통계(좋아요 수 등) 공개" value={opts.public_stats_viewable} onChange={(v) => patch({ public_stats_viewable: v })} />
            </div>
            <div style={{ ...st.label, marginTop: 10 }}>다른 언어 제목·설명</div>
            {locEntries.map(([lang, loc]) => (
              <div key={lang} style={st.locRow}>
                <span style={st.locLang}>{lang}</span>
                <input style={{ ...st.input, flex: 1 }} placeholder="제목" value={loc.title}
                  onChange={(e) => patch({ localizations: { ...opts.localizations, [lang]: { ...loc, title: e.target.value } } })} />
                <input style={{ ...st.input, flex: 2 }} placeholder="설명" value={loc.description}
                  onChange={(e) => patch({ localizations: { ...opts.localizations, [lang]: { ...loc, description: e.target.value } } })} />
                <button style={st.tinyBtn} onClick={() => {
                  const next = { ...opts.localizations };
                  delete next[lang];
                  patch({ localizations: next });
                }}>✕</button>
              </div>
            ))}
            <button style={st.tinyBtn} onClick={async () => {
              const lang = await ui.prompt({ title: "언어 코드", defaultValue: "en", confirmLabel: "추가" });
              const code = (lang || "").trim();
              if (!code || opts.localizations?.[code]) return;
              patch({ localizations: { ...opts.localizations, [code]: { title: "", description: "" } } });
            }}>+ 언어 추가</button>
          </div>
        )}

        <div style={{ display: "flex", gap: 8, marginTop: 12, flexWrap: "wrap" }}>
          <button style={st.smallBtn} disabled={!optsDirty} onClick={saveOpts}>이 프로젝트에 저장</button>
          <button style={st.smallBtn} disabled={!data.series} onClick={saveSeriesDefaults}
            title={data.series ? "" : "첫 화면에서 시리즈를 정하면 쓸 수 있습니다"}>시리즈 기본값으로 저장</button>
          {data.options_source === "project" && (
            <button style={st.smallBtn} onClick={useSeriesDefaults}>
              {data.series_defaults ? "시리즈 기본값 불러오기" : "기본값으로 되돌리기"}
            </button>
          )}
        </div>
      </div>

      {/* ── 사전 점검 + 올리기 ── */}
      <div style={st.sub}>
        {pf.errors.map((e, i) => <div key={`e${i}`} style={st.err}>✕ {e}</div>)}
        {pf.warnings.map((w, i) => <div key={`w${i}`} style={st.warn}>! {w}</div>)}
        {running ? (
          <div>
            <div style={st.progressOuter}>
              <div style={{ ...st.progressInner, width: `${Math.max(2, job.percent ?? 0)}%` }} />
            </div>
            <div style={st.muted}>{job.message} ({(job.percent ?? 0).toFixed(0)}%)</div>
          </div>
        ) : (
          <>
            {job.status === "error" && job.error && (
              <div style={st.err}>지난 시도 실패: {job.error}</div>
            )}
            <button style={{ ...st.primaryBtn, opacity: canUpload ? 1 : 0.5 }} disabled={!canUpload} onClick={() => upload(false)}>
              {job.status === "error" ? "다시 시도" : data.record ? "유튜브에 다시 올리기" : "유튜브에 올리기"}
              {` (${PRIVACY_LABEL[opts.privacy_status]})`}
            </button>
            {!auth?.logged_in && <span style={{ ...st.muted, marginLeft: 10 }}>먼저 유튜브 계정에 로그인하세요</span>}
          </>
        )}
      </div>
    </section>
  );
}

function AuthBox({ auth, waiting, onLogin, onLogout, onRecheck }: {
  auth: YoutubeAuthStatus | null;
  waiting: boolean;
  onLogin: () => void;
  onLogout: () => void;
  onRecheck: () => void;
}) {
  if (!auth) return <div style={st.sub}><span style={st.muted}>계정 상태 확인 중...</span></div>;
  return (
    <div style={st.sub}>
      {!auth.configured ? (
        <div>
          <div style={st.err}>설정 필요: {auth.config_error}</div>
          <div style={st.muted}>
            README의 "유튜브 업로드 설정"을 따라 OAuth 클라이언트 JSON(데스크톱 앱)을 내려받아 아래 위치에 두세요.
            <br /><code style={st.code}>{auth.client_file}</code>
          </div>
          <button style={{ ...st.smallBtn, marginTop: 6 }} onClick={onRecheck}>다시 확인</button>
        </div>
      ) : auth.logged_in ? (
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <span style={{ color: "#86efac", fontSize: 13 }}>
            ● 로그인됨{auth.channel_title ? ` — 채널: ${auth.channel_title}` : ""}
          </span>
          <button style={st.tinyBtn} onClick={onLogout}>로그아웃</button>
        </div>
      ) : (
        <div>
          {auth.needs_relogin
            ? <div style={st.warn}>로그인이 만료되었거나 권한이 철회되었습니다. 다시 로그인하세요.</div>
            : <div style={st.muted}>업로드하려면 유튜브 채널 계정으로 한 번 로그인해야 합니다.</div>}
          <div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 6, flexWrap: "wrap" }}>
            <button style={st.primaryBtn} disabled={waiting} onClick={onLogin}>
              {waiting ? "로그인 기다리는 중..." : auth.needs_relogin ? "다시 로그인" : "유튜브 계정 로그인"}
            </button>
            <span style={st.muted}>서버가 도는 PC의 브라우저에서 해야 합니다(휴대폰 불가).</span>
          </div>
        </div>
      )}
      {auth.warnings.map((w, i) => <div key={i} style={st.warn}>! {w}</div>)}
    </div>
  );
}

function RecordBox({ record, todo, historyCount, busy, onRetry }: {
  record: YoutubeUploadRecord;
  todo: string[];
  historyCount: number;
  busy: boolean;
  onRetry: () => void;
}) {
  const steps: { label: string; ok: boolean; err: string | null; on: boolean }[] = [
    { label: "썸네일", ok: record.thumbnail_set, err: record.thumbnail_error, on: !!record.thumbnail_id },
    { label: "자막", ok: record.captions_set, err: record.captions_error, on: record.options.upload_captions },
    { label: "재생목록", ok: record.playlist_added, err: record.playlist_error, on: !!record.options.playlist_id },
  ];
  const anyFailed = steps.some((s) => s.on && s.err);
  return (
    <div style={{ ...st.sub, borderColor: "#14532d" }}>
      <div style={st.subTitle}>
        올린 영상
        <span style={st.sourceBadge}>{PRIVACY_LABEL[record.privacy_status] ?? record.privacy_status} · {fmtTime(record.uploaded_at)}</span>
        {historyCount > 0 && <span style={st.sourceBadge}>이전 업로드 {historyCount}건</span>}
      </div>
      <div style={{ fontSize: 13, marginBottom: 6 }}>
        <b style={{ color: "#fff" }}>{record.title}</b>
        <span style={st.muted}> · {record.video_file}{record.chapters_count ? ` · 챕터 ${record.chapters_count}개` : ""}</span>
      </div>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 8 }}>
        <a style={st.linkBtn} href={record.studio_url} target="_blank" rel="noreferrer">스튜디오에서 편집 열기</a>
        <a style={st.smallLink} href={record.url} target="_blank" rel="noreferrer">{record.url}</a>
      </div>
      <div style={{ display: "flex", gap: 12, flexWrap: "wrap", fontSize: 12 }}>
        {steps.filter((s) => s.on).map((s) => (
          <span key={s.label} style={{ color: s.ok ? "#86efac" : "#f87171" }} title={s.err ?? ""}>
            {s.ok ? "✓" : "✕"} {s.label}
          </span>
        ))}
      </div>
      {steps.filter((s) => s.on && s.err).map((s) => <div key={s.label} style={st.err}>{s.label}: {s.err}</div>)}
      {anyFailed && (
        <button style={{ ...st.smallBtn, marginTop: 6 }} disabled={busy} onClick={onRetry}>실패한 단계 다시 시도</button>
      )}
      {record.warnings.map((w, i) => <div key={i} style={st.warn}>! {w}</div>)}
      <div style={{ ...st.label, marginTop: 10 }}>스튜디오에서 마저 할 일</div>
      <ul style={st.todoList}>
        {todo.map((item) => <li key={item} style={st.todo}>{item}</li>)}
      </ul>
    </div>
  );
}

// #437 — 업로드 대상 파일(final / BGM 입힌 영상)을 올리기 전에 재생해 본다.
// 기존 스트리밍 라우트(render/output, render-bgm/output — Starlette FileResponse 라 Range 지원)를 재사용하고,
// 다시 렌더해도 옛 영상이 캐시에서 나오지 않게 파일 수정 시각·크기를 쿼리로 붙인다.
function VideoPreview({ projectId, source, info }: {
  projectId: string;
  source: YoutubeVideoSource;
  info: YoutubeFileInfo | undefined;
}) {
  const [open, setOpen] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const exists = !!info?.exists;
  const version = exists ? encodeURIComponent(`${info?.modified_at ?? ""}_${info?.size_bytes ?? 0}`) : "";
  const src = !exists
    ? ""
    : source === "final_with_bgm"
      ? `${bgmRenderOutputUrl(projectId)}?v=${version}`
      : renderOutputUrl(projectId, version);
  useEffect(() => { setLoadError(false); }, [src]);
  const fileName = info?.file || (source === "final_with_bgm" ? "final_with_bgm.mp4" : "final_output.mp4");
  return (
    <div style={st.sub}>
      <div style={st.subTitle}>
        <button style={st.tinyBtn} onClick={() => setOpen((v) => !v)}>{open ? "▾" : "▸"}</button>
        올릴 영상 확인
        <span style={st.sourceBadge}>
          {fileName}
          {exists && info ? ` · ${fmtMB(info.size_bytes)}${info.modified_at ? ` · ${fmtTime(info.modified_at)} 렌더` : ""}` : ""}
        </span>
      </div>
      {open && (exists ? (
        <>
          <video key={src} src={src} controls preload="metadata" playsInline style={st.video}
            onError={() => setLoadError(true)} />
          {loadError && <div style={st.err}>영상을 불러오지 못했습니다. 렌더가 끝났는지 확인하고 다시 열어 보세요.</div>}
          <div style={st.muted}>위 '올릴 영상'에서 고른 파일이 그대로 재생됩니다. 끝까지 확인한 뒤 올리세요.</div>
        </>
      ) : (
        <div style={st.muted}>{fileName} 파일이 아직 없습니다. 편집기에서 최종 렌더를 먼저 하세요.</div>
      ))}
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label style={{ display: "block" }}>
      <div style={st.label}>{label}</div>
      {children}
    </label>
  );
}

function Check({ label, value, onChange, disabled }: {
  label: string; value: boolean; onChange: (v: boolean) => void; disabled?: boolean;
}) {
  return (
    <label style={{ ...st.check, opacity: disabled ? 0.5 : 1 }}>
      <input type="checkbox" checked={value && !disabled} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  );
}

function Radio2({ label, value, yes, no, onChange }: {
  label: string; value: boolean; yes: string; no: string; onChange: (v: boolean) => void;
}) {
  return (
    <div style={st.radioRow}>
      <span style={{ color: "#bbb", minWidth: 230 }}>{label}</span>
      <label style={st.check}><input type="radio" checked={value} onChange={() => onChange(true)} />{yes}</label>
      <label style={st.check}><input type="radio" checked={!value} onChange={() => onChange(false)} />{no}</label>
    </div>
  );
}

const st: Record<string, React.CSSProperties> = {
  panel: { marginTop: 20, background: "#161616", border: "1px solid #262626", borderRadius: 12, padding: 16 },
  title: { color: "#fff", fontSize: 15, fontWeight: 700, marginBottom: 12, display: "flex", alignItems: "center", gap: 10 },
  titleNote: { color: "#777", fontSize: 12, fontWeight: 400 },
  sub: { background: "#1c1c1c", border: "1px solid #2a2a2a", borderRadius: 10, padding: 12, marginBottom: 12 },
  subTitle: { color: "#eee", fontSize: 14, fontWeight: 700, marginBottom: 8, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" },
  sourceBadge: { color: "#999", fontSize: 11, fontWeight: 400, background: "#252525", borderRadius: 999, padding: "1px 8px" },
  grid: { display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(240px, 1fr))", gap: 10 },
  label: { fontSize: 12, color: "#aaa", margin: "6px 0 4px", fontWeight: 600 },
  input: { width: "100%", boxSizing: "border-box", background: "#222", color: "#eee", border: "1px solid #3a3a3a", borderRadius: 6, padding: "6px 8px", fontSize: 13, outline: "none", fontFamily: "inherit" },
  checks: { display: "flex", flexDirection: "column", gap: 4, marginTop: 10 },
  check: { display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13, color: "#ccc", cursor: "pointer", marginRight: 12 },
  radioRow: { display: "flex", alignItems: "center", gap: 6, fontSize: 13, flexWrap: "wrap" },
  muted: { color: "#888", fontSize: 12, lineHeight: 1.6 },
  warn: { color: "#fbbf24", fontSize: 12, marginTop: 4 },
  err: { color: "#f87171", fontSize: 12, marginTop: 4 },
  code: { background: "#111", color: "#c7d2fe", padding: "1px 6px", borderRadius: 4, fontSize: 12 },
  pre: { background: "#111", color: "#ddd", padding: 8, borderRadius: 6, fontSize: 12, whiteSpace: "pre-wrap", margin: 0 },
  chapterBox: { marginTop: 8, display: "flex", flexDirection: "column", gap: 4 },
  locRow: { display: "flex", gap: 6, alignItems: "center", marginBottom: 6 },
  locLang: { color: "#c7d2fe", fontSize: 12, minWidth: 40 },
  todoList: { margin: "4px 0 0", paddingLeft: 20 },
  todo: { fontSize: 13, padding: "2px 0", color: "#ccc" },
  primaryBtn: { padding: "9px 18px", background: "#dc2626", color: "#fff", border: "none", borderRadius: 7, cursor: "pointer", fontSize: 14, fontWeight: 600 },
  smallBtn: { padding: "6px 12px", background: "#252525", color: "#ccc", border: "1px solid #3a3a3a", borderRadius: 6, cursor: "pointer", fontSize: 12 },
  tinyBtn: { padding: "2px 8px", background: "#252525", color: "#aaa", border: "1px solid #333", borderRadius: 5, cursor: "pointer", fontSize: 11 },
  linkBtn: { padding: "6px 12px", background: "#6366f1", color: "#fff", borderRadius: 6, fontSize: 12, textDecoration: "none" },
  smallLink: { color: "#8b8bf5", fontSize: 12, alignSelf: "center" },
  video: { width: "100%", maxHeight: 420, background: "#000", borderRadius: 8, display: "block", marginBottom: 6 },
  progressOuter: { height: 8, background: "#2a2a2a", borderRadius: 999, overflow: "hidden", marginBottom: 6 },
  progressInner: { height: "100%", background: "#dc2626", transition: "width 0.4s" },
};
