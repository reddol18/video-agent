import { useEffect, useState } from "react";
import Setup from "./pages/Setup";
import Editor from "./pages/Editor";
import Settings from "./pages/Settings";
import Studio from "./pages/Studio";
import Migrate from "./pages/Migrate";
import BgmEditor from "./pages/BgmEditor";
import Publish from "./pages/Publish";
import { getProject } from "./lib/project";
import { useStore } from "./store";
import { ui } from "./store/ui";
import UiHost from "./components/UiHost";
import { globalThemeCss } from "./styles/tokens";
import type { Project } from "./types";
// #435 0단계 — 홈 화면(목록·카드·시리즈 묶음·홈 스타일)은 별도 파일로 분리.
import HomeScreen from "./screens/home/HomeScreen";
import { HOME_VIEW_QUERY_KEYS } from "./lib/homeView";

// #289 — bgm 화면 추가 (Editor에서 렌더 완료 후 진입).
// #431 — publish: 유튜브 업로드 준비(제목·설명·태그 + 썸네일). Editor 에서 진입.
type Screen = "home" | "setup" | "editor" | "settings" | "studio" | "migrate" | "bgm" | "publish";
const VALID_SCREENS: Screen[] = ["home", "setup", "editor", "settings", "studio", "migrate", "bgm", "publish"];

// URL 쿼리스트링과 화면 state를 양방향 동기화한다.
// 새로고침 시에도 같은 화면 복원, 브라우저 뒤로가기/앞으로가기도 동작.
function readRouteFromUrl(): { screen: Screen; projectId: string | null; assetId?: string } {
  const params = new URLSearchParams(window.location.search);
  const raw = params.get("screen");
  const screen: Screen = (VALID_SCREENS as string[]).includes(raw ?? "") ? (raw as Screen) : "home";
  const pid = params.get("pid");
  const aid = params.get("aid") ?? undefined;
  return { screen, projectId: pid && pid.length > 0 ? pid : null, assetId: aid };
}

function writeRouteToUrl(screen: Screen, projectId: string | null, assetId?: string, replace = false) {
  const params = new URLSearchParams();
  if (screen !== "home") params.set("screen", screen);
  if (projectId) params.set("pid", projectId);
  if (assetId) params.set("aid", assetId);
  // #435 3단계 — 홈 보기 상태(?view=&ratio=&state=&sort=)는 HomeScreen 이 관리한다.
  // 홈 URL 을 다시 쓸 때(마운트 직후 replace 등) 지우지 않고 그대로 둔다. 다른 화면으로 가면 뺀다.
  if (screen === "home") {
    const cur = new URLSearchParams(window.location.search);
    for (const k of HOME_VIEW_QUERY_KEYS) {
      const v = cur.get(k);
      if (v !== null) params.set(k, v);
    }
  }
  const qs = params.toString();
  const url = qs ? `${window.location.pathname}?${qs}` : window.location.pathname;
  if (replace) window.history.replaceState(null, "", url);
  else window.history.pushState(null, "", url);
}

export default function App() {
  // UiHost(공용 Toast/Modal)를 항상 렌더 — AppInner 의 여러 early-return 와 무관하게 최상위에 1회 마운트.
  return (
    <>
      {/* #300 — 전역 다크 테마 일관성: focus-visible outline / disabled / 링크 hover */}
      <style>{globalThemeCss}</style>
      <UiHost />
      <AppInner />
    </>
  );
}

function AppInner() {
  const initial = (() => { try { return readRouteFromUrl(); } catch { return { screen: "home" as Screen, projectId: null, assetId: undefined }; } })();
  const [screen, setScreenState] = useState<Screen>(initial.screen);
  const [projectId, setProjectId] = useState<string | null>(initial.projectId);
  const [studioProjectName, setStudioProjectName] = useState("");
  const [editorKey, setEditorKey] = useState(0);
  const [studioInitialAssetId, setStudioInitialAssetId] = useState<string | undefined>(initial.assetId);
  // #293 — URL 직접 진입 시 프로젝트 로드 상태. 새 브라우저/시크릿(IndexedDB 없음)에서
  // 서버 fallback이 끝날 때까지 스피너를, 실패 시 명확한 안내를 보여주기 위함.
  const [projectLoadState, setProjectLoadState] = useState<"idle" | "loading" | "error">("idle");
  const { setProject, setSetupStep } = useStore();

  // setScreen 래퍼 — state 변경과 URL 동기화를 함께 수행.
  // 동일 화면으로의 호출은 무시(중복 history push 방지).
  function setScreen(next: Screen) {
    setScreenState((prev) => {
      if (prev !== next) writeRouteToUrl(next, projectId, studioInitialAssetId);
      return next;
    });
  }

  // projectId / assetId 변경 시 URL replace(같은 화면의 파라미터만 갱신, 히스토리 누적 방지).
  useEffect(() => {
    writeRouteToUrl(screen, projectId, studioInitialAssetId, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, studioInitialAssetId]);

  // popstate — 브라우저 뒤로/앞으로가기 시 URL을 읽어 state 복원.
  useEffect(() => {
    function onPop() {
      const r = readRouteFromUrl();
      setScreenState(r.screen);
      setProjectId(r.projectId);
      setStudioInitialAssetId(r.assetId);
    }
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  // 새로고침/URL 직접 진입 직후 — URL에 projectId가 있는데 store에 project가 없으면 로드.
  // getProject는 IndexedDB → 서버 fallback 순서로 동작(#293)하므로, 새 브라우저/시크릿
  // 모드처럼 IndexedDB가 비어 있어도 서버에서 받아와 화면을 정상 렌더한다.
  // 로딩 중에는 스피너를, 서버에도 없으면 명확한 안내를 보여준다.
  useEffect(() => {
    if (!projectId) {
      setProjectLoadState("idle");
      return;
    }
    const current = useStore.getState().project;
    if (current?.project_id === projectId) {
      setProjectLoadState("idle");
      return;
    }
    let cancelled = false;
    setProjectLoadState("loading");
    getProject(projectId, { checkConflict: true })
      .then((p) => {
        if (cancelled) return;
        setProject(p);
        setStudioProjectName(p.name);
        setProjectLoadState("idle");
      })
      .catch(() => {
        if (cancelled) return;
        setProjectLoadState("error");
      });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  // #435 0단계 — 홈 목록·시리즈 로딩은 HomeScreen 이 마운트(홈 진입) 때 직접 한다.

  async function handleResume(id: string) {
    try {
      const p = await getProject(id, { checkConflict: true });
      setProject(p);
      setProjectId(id);
      setScreen("editor");
    } catch {
      ui.error("프로젝트를 불러오지 못했습니다.");
    }
  }

  // #435 0단계 — HomeScreen 에서 새로 만든 프로젝트로 곧장 진입(스튜디오 프로젝트 → studio, 템플릿 → editor).
  // 기존 handleNewStudio / handlePickTemplate 의 진입 부분과 같은 순서로 상태를 바꾼다.
  function handleEnterCreatedProject(p: Project, target: "studio" | "editor") {
    setProject(p);
    setProjectId(p.project_id);
    setStudioProjectName(p.name);
    setScreen(target);
  }

  async function handleOpenStudio(id: string, name: string, assetId?: string) {
    try {
      const p = await getProject(id, { checkConflict: true });
      setProject(p);
      setProjectId(id);
      setStudioProjectName(name);
      setStudioInitialAssetId(assetId);
      setScreen("studio");
    } catch {
      ui.error("프로젝트를 불러오지 못했습니다.");
    }
  }

  // #293 — URL로 project 종속 화면에 직접 진입했고 아직 store에 프로젝트가 없을 때의 처리.
  // 서버 fallback(getProject) 진행 중이면 스피너, 서버에도 없으면 안내 + 홈 이동.
  // home/settings/migrate는 프로젝트가 필요 없으므로 이 오버레이를 적용하지 않는다.
  const needsProject = screen !== "home" && screen !== "settings" && screen !== "migrate";
  const storeProject = useStore.getState().project;
  const projectReady = !!projectId && storeProject?.project_id === projectId;

  function goHome() {
    setProjectId(null);
    setScreen("home");
  }

  if (needsProject && projectId && !projectReady) {
    if (projectLoadState === "error") {
      return (
        <div style={styles.centerScreen}>
          <div style={styles.centerCard}>
            <div style={{ fontSize: 18, color: "#fff", marginBottom: 8 }}>프로젝트를 찾을 수 없습니다</div>
            <div style={{ fontSize: 13, color: "#888", marginBottom: 20 }}>
              요청한 프로젝트가 서버에 존재하지 않거나 불러오지 못했습니다.
            </div>
            <button style={styles.resumeBtn} onClick={goHome}>홈으로</button>
          </div>
        </div>
      );
    }
    // loading / idle(로드 시작 직전) — 스피너 표시.
    return (
      <div style={styles.centerScreen}>
        <style>{"@keyframes va-spin { to { transform: rotate(360deg); } }"}</style>
        <div style={styles.centerCard}>
          <div style={styles.spinner} />
          <div style={{ fontSize: 14, color: "#aaa", marginTop: 16 }}>프로젝트 불러오는 중...</div>
        </div>
      </div>
    );
  }

  if (screen === "migrate") {
    return <Migrate onDone={() => { setScreen("home"); }} />;
  }

  if (screen === "settings") {
    return <Settings onBack={() => setScreen("home")} onMigrate={() => setScreen("migrate")} />;
  }

  if (screen === "setup") {
    return (
      <Setup
        onComplete={(id) => { setProjectId(id); setScreen("editor"); }}
        onBack={() => setScreen(projectId ? "studio" : "home")}
        initialProjectId={projectId ?? undefined}
        initialProjectName={studioProjectName || undefined}
      />
    );
  }

  if (screen === "editor" && projectId) {
    // #435 0단계 — 홈 목록 state 가 HomeScreen 으로 옮겨져, 이름은 store 의 현재 프로젝트에서 읽는다
    // (editor 진입 시 store.project 는 항상 이 projectId — projectReady 검사).
    return (
      <Editor
        key={`editor-${projectId}-${editorKey}`}
        projectId={projectId}
        onBack={() => setScreen("home")}
        onOpenStudio={(assetId) => {
          const cur = useStore.getState().project;
          const name = cur?.project_id === projectId ? cur.name : studioProjectName;
          handleOpenStudio(projectId, name ?? "", assetId);
        }}
        onOpenBgm={() => setScreen("bgm")}
        onOpenPublish={() => setScreen("publish")}
      />
    );
  }

  // #431 — 유튜브 업로드 준비 화면.
  if (screen === "publish" && projectId) {
    return (
      <Publish
        projectId={projectId}
        projectName={useStore.getState().project?.name}
        onBack={() => setScreen("editor")}
      />
    );
  }

  // #289 — BGM 후처리 에디터 (렌더 완료 후 진입).
  if (screen === "bgm" && projectId) {
    return (
      <BgmEditorScreen
        projectId={projectId}
        onBack={() => setScreen("editor")}
      />
    );
  }

  if (screen === "studio" && projectId) {
    return (
      <Studio
        projectId={projectId}
        projectName={studioProjectName}
        onGoToScenario={async () => {
          const p = await getProject(projectId).catch(() => null);
          if (p) setProject(p);
          setEditorKey((k) => k + 1);
          setScreen("setup");
        }}
        onBack={() => setScreen("home")}
        initialAssetId={studioInitialAssetId}
      />
    );
  }

  // Home screen — #435 0단계: screens/home/HomeScreen 으로 분리.
  return (
    <HomeScreen
      onNewProject={() => { setProjectId(null); setStudioProjectName(""); setSetupStep(1); setScreen("setup"); }}
      onResume={handleResume}
      onOpenStudio={(id, name) => handleOpenStudio(id, name)}
      onEnterProject={handleEnterCreatedProject}
      onOpenSettings={() => setScreen("settings")}
    />
  );
}

// ── #289 — BGM 후처리 에디터 진입용 래퍼 ───────────────────────────────────
// IndexedDB에서 프로젝트를 로드하고 final_output.mp4 길이를 ffprobe 없이
// HTMLVideoElement.duration으로 측정한 뒤 BgmEditor에 넘긴다.
function BgmEditorScreen({ projectId, onBack }: { projectId: string; onBack: () => void }) {
  const [project, setProjectState] = useState<Project | null>(null);
  const [duration, setDuration] = useState<number>(0);
  const [error, setError] = useState<string | null>(null);
  // #297 — 로딩 단계 메시지 + 3초 이상 지연 시 보조 액션 노출.
  const [loadStage, setLoadStage] = useState<string>("렌더링 결과 확인 중...");
  const [slow, setSlow] = useState(false);

  useEffect(() => {
    const slowTimer = setTimeout(() => setSlow(true), 3000);
    return () => clearTimeout(slowTimer);
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoadStage("BGM 트랙 불러오는 중...");
    // BgmEditor 진입 시: IndexedDB + 서버 state를 모두 가져와 머지한다.
    // 이유: audio-upload는 서버 state.json에 직접 audio asset을 추가하므로 IndexedDB에는 없는 자산이 서버에 존재할 수 있다.
    // 머지 결과(서버 audio 자산까지 포함된 studio_assets)를 IndexedDB에도 저장해
    // 이후 register/syncScenesToServer가 호출돼도 옛 studio_assets로 서버를 덮어쓰지 않게 한다.
    (async () => {
      try {
        const [local, srvRes] = await Promise.all([
          getProject(projectId),
          fetch(`/api/projects/${projectId}`).then((r) => r.ok ? r.json() : null).catch(() => null),
        ]);
        if (cancelled) return;
        const merged: Project = { ...local };
        const srvAssets: Array<{ asset_id: string }> = (srvRes && Array.isArray(srvRes.studio_assets)) ? srvRes.studio_assets : [];
        const localAssets = local.studio_assets || [];
        const localIds = new Set(localAssets.map((a) => a.asset_id));
        const onlyOnServer = srvAssets.filter((a) => !localIds.has(a.asset_id));
        if (onlyOnServer.length > 0) {
          merged.studio_assets = [...localAssets, ...onlyOnServer] as typeof local.studio_assets;
          // IndexedDB에도 머지 결과 저장.
          try {
            const { updateProject: dbUpdate } = await import("./lib/project");
            await dbUpdate(projectId, { studio_assets: merged.studio_assets });
          } catch { /* ignore */ }
        }
        // bgm_tracks도 서버가 더 최신일 수 있음(다른 세션에서 추가).
        if (srvRes && Array.isArray(srvRes.bgm_tracks) && (!local.bgm_tracks || local.bgm_tracks.length === 0)) {
          merged.bgm_tracks = srvRes.bgm_tracks;
        }
        setProjectState(merged);
      } catch {
        if (!cancelled) setError("프로젝트를 불러오지 못했습니다.");
      }
    })();
    // final_output.mp4 길이는 video metadata로 측정 (별도 API 없이 동작).
    setLoadStage("영상 길이 분석 중...");
    const v = document.createElement("video");
    v.preload = "metadata";
    v.src = `/api/projects/${projectId}/render/output`;
    v.onloadedmetadata = () => {
      if (cancelled) return;
      if (isFinite(v.duration) && v.duration > 0) setDuration(v.duration);
    };
    v.onerror = () => {
      if (cancelled) return;
      setError("렌더링된 영상(final_output.mp4)을 불러올 수 없습니다. 편집기에서 BGM 편집 버튼을 다시 눌러 영상을 업로드하거나 먼저 렌더링하세요.");
    };
    return () => { cancelled = true; };
  }, [projectId]);

  if (error) {
    // #297 — final_output.mp4 없음 등 진입 실패 시 명확한 안내 + 보조 액션.
    return (
      <div style={styles.centerScreen}>
        <div style={{ ...styles.centerCard, maxWidth: 460 }}>
          <div style={{ fontSize: 40, marginBottom: 10 }}>🎵</div>
          <div style={{ fontSize: 18, color: "#fff", marginBottom: 10 }}>BGM 편집을 시작할 수 없습니다</div>
          <div style={{ fontSize: 13, color: "#999", lineHeight: 1.6, marginBottom: 20 }}>{error}</div>
          <button style={styles.resumeBtn} onClick={onBack}>← 편집기로 돌아가기</button>
        </div>
      </div>
    );
  }
  if (!project || duration <= 0) {
    // #297 — 단계별 로딩 메시지 + 3초 이상 지연 시 보조 액션.
    return (
      <div style={styles.centerScreen}>
        <style>{"@keyframes va-spin { to { transform: rotate(360deg); } }"}</style>
        <div style={{ ...styles.centerCard, maxWidth: 420 }}>
          <div style={styles.spinner} />
          <div style={{ fontSize: 15, color: "#ddd", marginTop: 18, fontWeight: 600 }}>BGM 에디터 준비 중</div>
          <div style={{ fontSize: 13, color: "#888", marginTop: 6 }}>{loadStage}</div>
          {slow && (
            <div style={{ marginTop: 22, padding: "12px 14px", background: "#1a1a1a", border: "1px solid #2a2a2a", borderRadius: 8, fontSize: 12, color: "#aaa", lineHeight: 1.6 }}>
              오래 걸리고 있나요?
              <div style={{ display: "flex", gap: 8, marginTop: 10, justifyContent: "center" }}>
                <button style={{ ...styles.migrateBtn, padding: "8px 14px", fontSize: 12 }} onClick={() => window.location.reload()}>새로고침</button>
                <button style={{ ...styles.settingsBtn, padding: "8px 14px", fontSize: 12 }} onClick={onBack}>← 편집기에서 영상 업로드</button>
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }
  return (
    <BgmEditor
      projectId={projectId}
      project={project}
      videoDurationSec={duration}
      onProjectChange={setProjectState}
      onBack={onBack}
    />
  );
}

const styles: Record<string, React.CSSProperties> = {
  // #435 0단계 — 홈 전용 스타일은 screens/home/homeStyles.ts 로 옮겼다. 여기는 로딩/BGM 래퍼용만 남김.
  migrateBtn: { padding: "14px 16px", background: "#1a1a2a", color: "#a5b4fc", border: "1px solid #2a2a4a", borderRadius: 10, fontSize: 14, cursor: "pointer" },
  settingsBtn: { padding: "14px 18px", background: "#252525", color: "#aaa", border: "1px solid #333", borderRadius: 10, fontSize: 18, cursor: "pointer" },
  resumeBtn: { padding: "8px 16px", background: "#6366f1", color: "#fff", border: "none", borderRadius: 7, cursor: "pointer", fontSize: 13 },
  // #293 — URL 직접 진입 시 프로젝트 로딩/에러 오버레이.
  centerScreen: { minHeight: "100vh", background: "#0f0f0f", display: "flex", alignItems: "center", justifyContent: "center", padding: 24 },
  centerCard: { display: "flex", flexDirection: "column", alignItems: "center", textAlign: "center", maxWidth: 360 },
  spinner: { width: 36, height: 36, border: "3px solid #2a2a2a", borderTopColor: "#6366f1", borderRadius: "50%", animation: "va-spin 0.8s linear infinite" },
};
