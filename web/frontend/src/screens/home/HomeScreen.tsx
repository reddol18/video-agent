import { useEffect, useRef, useState } from "react";
import { deleteProject, createProject, duplicateProject, updateProject, listProjectSummaries } from "../../lib/project";
import { ui } from "../../store/ui";
import { useIsMobile } from "../../hooks/useMediaQuery";
import type { Project } from "../../types";
import { resolveDragMoveTargets } from "../../lib/resolveDragMoveTargets";
import {
  type HomeViewOptions,
  DEFAULT_HOME_VIEW_OPTIONS,
  normalizeHomeViewOptions,
  readHomeViewOptions,
  writeHomeViewOptions,
  readHomeQuery,
  writeHomeQuery,
  selectHomeView,
  seriesOfView,
  buildSeriesNav,
  recentlyCreatedSeries,
} from "../../lib/homeView";
import { useDragAutoScroll } from "../../lib/useDragAutoScroll";
import {
  type ProjectSummary,
  toProjectSummary,
  readProjectSummaryCache,
  writeProjectSummaryCache,
} from "../../lib/projectSummary";
// #407 — 템플릿 선택 모달 (홈 화면 '템플릿으로 만들기' 진입점).
import TemplatePickerModal from "../../components/TemplatePickerModal";
import SfxLibraryModal from "../../components/SfxLibraryModal";
import {
  createProjectFromTemplate,
  listSeries,
  createSeries,
  deleteSeries,
  type SeriesItem,
} from "../../api/client";
import SeriesGroupView from "./SeriesGroupView";
import ProjectRow from "./ProjectRow";
import HomeSearchBox from "./HomeSearchBox";
import SeriesSidebar from "./SeriesSidebar";
import SeriesChips from "./SeriesChips";
import RowMenu from "./RowMenu";
import { NewProjectSplitButton, NewProjectFab } from "./NewProjectMenu";
import { MoveToSeriesPopover, MoveToSeriesSheet } from "./MoveToSeriesSheet";
import { homeStyles as styles, DND_PROJECT_MIME, HOME_ROW_CSS } from "./homeStyles";

/** #435 7단계 — "전체" 보기에서 펼친 묶음이 처음 보여 줄 행 수. */
const GROUP_ROW_LIMIT = 5;

/**
 * 홈 화면 — #435 0단계로 App.tsx 에서 분리. 화면 전환(App 의 라우팅 상태)은 콜백으로 위임한다.
 * #434 — 목록은 가벼운 요약(GET /api/projects/summary)을 쓰고, 직전 목록을 localStorage 캐시로 즉시 보여 준다.
 */
export default function HomeScreen({
  onNewProject, onResume, onOpenStudio, onEnterProject, onOpenSettings,
}: {
  /** "+ 새 프로젝트"/온보딩 "시작하기" — 설정 마법사로. */
  onNewProject: () => void;
  /** 편집 열기 / 이어서 매칭. */
  onResume: (id: string) => void;
  /** 카드의 "스튜디오". */
  onOpenStudio: (id: string, name: string) => void;
  /** 새로 만든 프로젝트로 곧장 진입(스튜디오 프로젝트 → studio, 템플릿 → editor). */
  onEnterProject: (p: Project, target: "studio" | "editor") => void;
  onOpenSettings: () => void;
}) {
  // null = 캐시도 없고 아직 서버 응답 전(스켈레톤 표시).
  const [projects, setProjects] = useState<ProjectSummary[] | null>(() => readProjectSummaryCache());
  const [refreshing, setRefreshing] = useState(true);
  // #407 — 템플릿 선택 모달 표시 여부.
  const [templatePickerOpen, setTemplatePickerOpen] = useState(false);
  const [sfxLibraryOpen, setSfxLibraryOpen] = useState(false);
  // 시리즈 목록(빈 시리즈 포함). 홈 그룹핑 합집합 + DnD 드롭 대상용.
  const [seriesList, setSeriesList] = useState<SeriesItem[]>([]);
  // 멀티셀렉트로 선택된 project_id 집합. 카드 체크박스 + DnD 일괄 이동 대상.
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  // #427 — 폭 768px 이하에서는 홈 카드/버튼을 화면 폭에 맞춰 배치한다(데스크톱 스타일은 그대로).
  const isMobile = useIsMobile();
  // #435 3단계 — 보기·필터·정렬. URL(우선) → localStorage → 기본값(전체·만든 날짜 최신순).
  const [viewOpts, setViewOpts] = useState<HomeViewOptions>(() => readHomeViewOptions());
  useEffect(() => { writeHomeViewOptions(viewOpts); }, [viewOpts]);
  const patchView = (patch: Partial<HomeViewOptions>) =>
    setViewOpts((prev) => normalizeHomeViewOptions({ ...prev, ...patch }));
  // #435 4단계 — 검색어. URL(?q=)에만 남긴다(replaceState). localStorage 에는 저장하지 않음.
  const [query, setQuery] = useState<string>(() => readHomeQuery());
  useEffect(() => { writeHomeQuery(query); }, [query]);
  // #435 6단계 — 모바일 헤더 🔍 로 검색창을 펼쳤는지(검색어가 있으면 늘 보인다).
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
  // #435 8단계 — 모바일 "시리즈로 이동" 바텀시트.
  const [moveSheetOpen, setMoveSheetOpen] = useState(false);
  // #435 5단계 — 사이드바·칩에서 보기를 고르면 검색을 끝내고 그 보기로 간다
  // (검색 중에는 보기와 상관없이 전체에서 찾으므로, 그대로 두면 눌러도 화면이 안 바뀐다).
  const selectView = (view: HomeViewOptions["view"]) => {
    setQuery("");
    patchView({ view });
  };

  // 카드 드래그 중 화면 상/하단 가장자리에서 window 자동 스크롤(긴 리스트에서 뒤쪽 그룹 접근용).
  // 카드 드래그(DND_PROJECT_MIME)일 때만 발동 — 일반 스크롤은 방해하지 않음.
  useDragAutoScroll((types) => types.includes(DND_PROJECT_MIME));

  // #435 5단계 — 행 드래그 중인지(사이드바 드롭 대상 점선 강조용). 데스크톱만.
  const [projectDragging, setProjectDragging] = useState(false);
  useEffect(() => {
    if (isMobile) return;
    const onStart = (e: DragEvent) => {
      if (!e.dataTransfer?.types.includes(DND_PROJECT_MIME)) return;
      // dragstart 처리 중 DOM 을 바꾸면 일부 브라우저가 드래그를 취소하므로 다음 프레임에 반영.
      requestAnimationFrame(() => setProjectDragging(true));
    };
    const onEnd = () => setProjectDragging(false);
    document.addEventListener("dragstart", onStart);
    document.addEventListener("dragend", onEnd);
    document.addEventListener("drop", onEnd);
    return () => {
      document.removeEventListener("dragstart", onStart);
      document.removeEventListener("dragend", onEnd);
      document.removeEventListener("drop", onEnd);
      setProjectDragging(false);
    };
  }, [isMobile]);

  // #434 리뷰 — 캐시를 보여 주는 동안 사용자가 조작할 수 있다. 요청 이후 로컬 조작이 있었다면
  // 그 응답은 조작 이전 시점 데이터이므로 버리고 다시 요청한다(조작 카운터로 판단).
  const mutationGenRef = useRef(0);
  const mountedRef = useRef(true);

  function refreshProjects() {
    const gen = mutationGenRef.current;
    setRefreshing(true);
    listProjectSummaries()
      .then((list) => {
        if (!mountedRef.current) return;
        if (mutationGenRef.current !== gen) {
          // 요청 뒤에 이름 변경·이동·삭제·복제 등이 있었다 → 낡은 응답 폐기 후 재요청.
          refreshProjects();
          return;
        }
        setProjects(list);
        setRefreshing(false);
      })
      .catch(() => {
        if (!mountedRef.current) return;
        setProjects((prev) => prev ?? []);
        setRefreshing(false);
      });
  }

  // 홈 진입(마운트) 시 서버 목록 갱신. 캐시가 있으면 그것을 먼저 보여 주고 응답이 오면 교체한다.
  useEffect(() => {
    mountedRef.current = true;
    refreshProjects();
    // 빈 시리즈까지 포함한 시리즈 목록. 실패해도 프로젝트 series 값 기준 그룹핑은 동작.
    listSeries().then((s) => { if (mountedRef.current) setSeriesList(s); }).catch(() => {});
    return () => { mountedRef.current = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 목록이 바뀔 때마다(서버 응답·이름 변경·이동·삭제) 캐시 갱신 → 다음 진입 때 즉시 표시.
  useEffect(() => {
    if (projects) writeProjectSummaryCache(projects);
  }, [projects]);

  const list = projects ?? [];
  // 모든 로컬 목록 조작은 여기를 거친다 → 조작 카운터 증가(진행 중인 목록 응답을 무효화).
  const updateList = (fn: (prev: ProjectSummary[]) => ProjectSummary[]) => {
    mutationGenRef.current += 1;
    setProjects((prev) => fn(prev ?? []));
  };

  async function handleDelete(id: string) {
    const ok = await ui.confirm({
      title: "프로젝트 삭제",
      message: "이 프로젝트를 삭제하시겠습니까?",
      variant: "danger",
      confirmLabel: "삭제",
    });
    if (!ok) return;
    await deleteProject(id);
    updateList((prev) => prev.filter((p) => p.project_id !== id));
  }

  async function handleDuplicate(id: string) {
    try {
      const newProject = await duplicateProject(id);
      // 재요청 응답이 이미 복제본을 담고 있을 수 있으므로 같은 id 는 다시 넣지 않는다.
      updateList((prev) =>
        prev.some((p) => p.project_id === newProject.project_id)
          ? prev
          : [toProjectSummary(newProject), ...prev]
      );
    } catch {
      ui.error("프로젝트 복제에 실패했습니다.");
    }
  }

  async function handleRename(id: string, newName: string) {
    const trimmed = newName.trim();
    if (!trimmed) return;
    try {
      await updateProject(id, { name: trimmed });
      updateList((prev) =>
        prev.map((p) => (p.project_id === id ? { ...p, name: trimmed } : p))
      );
    } catch {
      ui.error("프로젝트 이름 변경에 실패했습니다.");
    }
  }

  async function handleSetSeries(id: string, series: string) {
    const trimmed = series.trim();
    try {
      await updateProject(id, { series: trimmed });
      updateList((prev) =>
        prev.map((p) => (p.project_id === id ? { ...p, series: trimmed } : p))
      );
    } catch {
      ui.error("시리즈 지정에 실패했습니다.");
    }
  }

  // 새 시리즈 생성 — 프로젝트 0개인 빈 그룹으로 즉시 표시된다.
  async function handleCreateSeries() {
    const name = await ui.prompt({
      title: "새 시리즈",
      message: "새 시리즈 이름을 입력하세요. (먼저 만들고 나중에 프로젝트를 넣을 수 있습니다)",
      defaultValue: "",
      confirmLabel: "만들기",
    });
    if (!name || !name.trim()) return;
    try {
      const created = await createSeries(name.trim());
      setSeriesList((prev) =>
        prev.some((s) => s.id === created.id) ? prev : [...prev, created]
      );
    } catch {
      ui.error("시리즈 생성에 실패했습니다.");
    }
  }

  // 시리즈 삭제 — 서버가 소속 프로젝트 series 를 미편성으로 되돌린다. 로컬도 반영.
  async function handleDeleteSeries(seriesId: string, seriesName: string) {
    const ok = await ui.confirm({
      title: "시리즈 삭제",
      message: `"${seriesName}" 시리즈를 삭제할까요? 이 시리즈의 프로젝트는 삭제되지 않고 '시리즈 미편성'으로 이동합니다.`,
      variant: "danger",
      confirmLabel: "삭제",
    });
    if (!ok) return;
    try {
      await deleteSeries(seriesId);
      setSeriesList((prev) => prev.filter((s) => s.id !== seriesId));
      // 지금 보고 있던 시리즈를 지웠으면 "전체" 보기로(소속 프로젝트는 미편성으로 옮겨 감).
      setViewOpts((prev) =>
        seriesOfView(prev.view) === seriesName ? normalizeHomeViewOptions({ ...prev, view: "all" }) : prev
      );
      updateList((prev) =>
        prev.map((p) => ((p.series || "").trim() === seriesName ? { ...p, series: "" } : p))
      );
    } catch {
      ui.error("시리즈 삭제에 실패했습니다.");
    }
  }

  function toggleSelect(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function clearSelection() {
    setSelectedIds(new Set());
    setMoveSheetOpen(false);
  }

  // DnD 드롭 처리 — 드래그한 카드가 선택 집합에 포함되면 선택 전체를, 아니면 그 카드만
  // 대상 시리즈로 일괄 이동한다. targetSeries="" 는 미편성으로의 이동.
  // 반환값: 저장 성공(또는 옮길 것이 없음) = true, 서버 저장 실패 = false. 드래그 호출부는 무시해도 된다.
  async function handleMoveToSeries(draggedId: string, targetSeries: string): Promise<boolean> {
    const moveIds = resolveDragMoveTargets(draggedId, selectedIds);
    const target = targetSeries.trim();
    // 이미 대상 시리즈면 제외(불필요한 서버 호출 방지).
    const toMove = moveIds.filter((id) => {
      const p = list.find((pp) => pp.project_id === id);
      return p && (p.series || "").trim() !== target;
    });
    if (toMove.length === 0) {
      clearSelection();
      return true;
    }
    // 낙관적 반영.
    updateList((prev) =>
      prev.map((p) => (toMove.includes(p.project_id) ? { ...p, series: target } : p))
    );
    clearSelection();
    try {
      await Promise.all(toMove.map((id) => updateProject(id, { series: target })));
      // 낙관적 반영 뒤 PATCH 완료 전에 시작된 목록 요청(이동 전 데이터)이 있으면 무효화한다.
      mutationGenRef.current += 1;
      // 저장이 끝난 서버 상태로 다시 맞춘다(PATCH 전에 응답한 낡은 목록이 이미 적용됐을 수 있음).
      if (mountedRef.current) refreshProjects();
      return true;
    } catch {
      mutationGenRef.current += 1;
      ui.error("시리즈 이동에 실패했습니다. 새로고침 후 확인해 주세요.");
      // 실패 시 서버 기준으로 재동기화.
      refreshProjects();
      return false;
    }
  }

  // #435 8단계 — 선택 막대(데스크톱 팝오버·모바일 바텀시트)의 "시리즈로 이동".
  // 선택 집합의 아무 id 를 드래그 id 로 넘기면 resolveDragMoveTargets 가 선택 전체를 고른다(드래그와 같은 경로).
  async function handleMoveSelectedToSeries(target: string, isNew: boolean) {
    const anyId: string | undefined = Array.from(selectedIds)[0];
    if (!anyId) return;
    const moved = await handleMoveToSeries(anyId, target);
    // 새 이름이면 시리즈 저장소에도 등록(멱등, handleNewStudio 와 같은 방식) — 사이드바 삭제(✕) 대상이 된다.
    // 이동이 실패했으면 등록하지 않는다(빈 시리즈만 남는 것 방지).
    if (moved && isNew && target.trim()) {
      try {
        await createSeries(target.trim());
        const s = await listSeries();
        if (mountedRef.current) setSeriesList(s);
      } catch { /* 등록 실패해도 프로젝트의 series 값은 이미 반영됨 */ }
    }
  }

  // #435 6단계 — defaultSeries: 시리즈 보기 안에서 시작하면 그 시리즈를 그룹 입력칸에 미리 채운다.
  async function handleNewStudio(defaultSeries: string = "") {
    // 그룹(시리즈)은 선택 입력 — 취소 시 반영되지 않도록 확정 시점에만 값이 채워진다.
    let pickedSeries = "";
    const name = await ui.prompt({
      title: "새 스튜디오 프로젝트",
      message: "스튜디오 프로젝트 이름을 입력하세요",
      defaultValue: "새 스튜디오 프로젝트",
      confirmLabel: "생성",
      extraField: {
        label: "프로젝트 그룹 (선택 — 비워두면 미편성)",
        placeholder: "예: AI펀드매니저",
        defaultValue: defaultSeries,
        options: knownSeries,
        onChange: (v) => { pickedSeries = v; },
      },
    });
    if (!name) return;
    try {
      const p = await createProject(name, "", "", pickedSeries);
      // 새 그룹명이면 시리즈 저장소에도 등록(멱등) — 홈 화면 그룹 목록에 즉시 나타나게 한다.
      if (pickedSeries) {
        try {
          await createSeries(pickedSeries);
          setSeriesList(await listSeries());
        } catch { /* 목록 등록 실패해도 프로젝트의 series 값은 이미 반영됨 */ }
      }
      onEnterProject(p, "studio");
    } catch {
      ui.error("프로젝트 생성에 실패했습니다.");
    }
  }

  // #407 — 템플릿 선택 모달에서 사용자가 템플릿을 고르면 호출.
  // 백엔드 createProjectFromTemplate 로 새 project_id 발급 후 Editor 로 진입.
  async function handlePickTemplate(templateId: string, defaultTitle: string) {
    const title = await ui.prompt({
      title: "새 프로젝트 이름",
      message: `템플릿 "${defaultTitle}" 으로 만들 새 프로젝트의 이름을 입력하세요.`,
      defaultValue: `[템플릿] ${defaultTitle}`,
      confirmLabel: "만들기",
    });
    if (!title || !title.trim()) return;
    try {
      const newProject = await createProjectFromTemplate({
        template_id: templateId,
        title: title.trim(),
      });
      setTemplatePickerOpen(false);
      // 새 프로젝트를 즉시 진입. 서버에 이미 저장된 상태라 IndexedDB 미러링은
      // getProject(_, { checkConflict }) 흐름에서 자동으로 일어난다.
      // 편집기 진입 — 사용자는 씬별로 영상만 업로드하면 된다.
      onEnterProject(newProject, "editor");
      ui.success(`템플릿에서 새 프로젝트가 생성되었습니다 (씬 ${newProject.scenes.length}개)`);
    } catch (e) {
      ui.error(`템플릿에서 프로젝트 생성 실패: ${(e as Error).message}`);
    }
  }

  // 기존 시리즈명 목록(자동완성 datalist 제안용 + 빈 시리즈 병합용).
  // = 프로젝트들의 series 값 ∪ 서버 시리즈 목록(빈 시리즈 포함). 미편성 제외.
  const seriesNames = seriesList.map((s) => s.name);
  const knownSeries = Array.from(
    new Set([
      ...list.map((p) => (p.series || "").trim()).filter(Boolean),
      ...seriesNames.map((n) => n.trim()).filter(Boolean),
    ])
  ).sort();
  // 시리즈명 → id 역인덱스(빈 그룹 삭제 버튼용).
  const seriesIdByName = new Map(seriesList.map((s) => [s.name.trim(), s.id]));

  // #435 3단계 — 상태 구역 2개("편집 가능"/"매칭 진행 중")를 없애고 보기 모델 하나로 고른다.
  //   상태는 행 배지 + 상태 필터, 화면비는 화면비 필터. "전체" 보기는 시리즈 묶음·접기 유지.
  // #435 4단계 — 검색어가 있으면 보기와 무관하게 전체에서 찾은 평면 목록(mode "search").
  const homeView = selectHomeView(list, viewOpts, seriesNames, query);
  const searching = homeView.mode === "search";
  // #435 5단계 — 사이드바/칩 목록(전체 기준 개수, 시리즈는 최근 "만든" 프로젝트 날짜순 고정).
  const seriesNav = buildSeriesNav(list, seriesNames);
  const activeNavView = searching ? null : viewOpts.view;
  const filterActive = viewOpts.ratio !== "all" || viewOpts.state !== "all";
  const anySelected = selectedIds.size > 0;

  // 행 하나. showSeries — 시리즈 묶음/시리즈 보기 밖(검색 결과)에서만 시리즈 이름을 흐리게 보인다.
  const renderRow = (p: ProjectSummary, showSeries: boolean) => (
    <ProjectRow
      key={p.project_id}
      project={p}
      knownSeries={knownSeries}
      selected={selectedIds.has(p.project_id)}
      anySelected={anySelected}
      onToggleSelect={() => toggleSelect(p.project_id)}
      onResume={() => onResume(p.project_id)}
      onDelete={() => handleDelete(p.project_id)}
      onOpenStudio={() => onOpenStudio(p.project_id, p.name)}
      onDuplicate={() => handleDuplicate(p.project_id)}
      onRename={(newName) => handleRename(p.project_id, newName)}
      onSetSeries={(s) => handleSetSeries(p.project_id, s)}
      isMobile={isMobile}
      showSeries={showSeries}
      highlightQuery={searching ? query : ""}
    />
  );

  // #435 7단계 — 기본 접힘: 최근 30일 안에 "만든" 프로젝트가 있는 시리즈만 펼침(필터와 무관하게 전체 기준).
  // 사용자가 직접 접거나 펼친 기록(series-collapsed:*)이 있으면 SeriesGroupView 가 그 기록을 우선한다.
  const recentSeries = recentlyCreatedSeries(list);

  const renderGroups = () =>
    homeView.groups.map((group) => {
      // 드롭 대상 시리즈명. 미편성 그룹은 "" (series 해제).
      const dropSeries = group.ungrouped ? "" : group.series;
      const deletableSeriesId = group.ungrouped ? undefined : seriesIdByName.get(group.series);
      return (
        <SeriesGroupView
          key={group.series}
          group={group}
          defaultCollapsed={!group.ungrouped && !recentSeries.has(group.series)}
          rowLimit={GROUP_ROW_LIMIT}
          onDropProject={(draggedId) => handleMoveToSeries(draggedId, dropSeries)}
          onDeleteSeries={
            deletableSeriesId
              ? () => handleDeleteSeries(deletableSeriesId, group.series)
              : undefined
          }
        >
          {group.projects.map((p) => renderRow(p, false))}
        </SeriesGroupView>
      );
    });

  // #435 6단계 — 새로 만들기(F1·F2·F3) 공통 진입. 시리즈 보기 안(검색 중 아님)에서 F2 는 그 시리즈를 미리 채운다.
  const currentViewSeries = searching ? "" : (seriesOfView(viewOpts.view) ?? "");
  const newActions = {
    onNewProject,
    onFromTemplate: () => setTemplatePickerOpen(true),
    onNewStudio: () => { void handleNewStudio(currentViewSeries); },
  };
  const showMobileSearch = list.length > 0 && (mobileSearchOpen || query !== "");

  // #427 — 모바일 폭에서만 덧씌우는 스타일. 데스크톱에서는 빈 객체라 기존 스타일 그대로.
  const mo = (st: React.CSSProperties): React.CSSProperties => (isMobile ? st : {});

  return (
    <div style={{ ...styles.container, ...mo(styles.containerMobile) }}>
      <style>{"@keyframes va-home-pulse { 0%,100% { opacity: 0.35; } 50% { opacity: 0.7; } }" + HOME_ROW_CSS}</style>
      <div style={{ ...styles.inner, ...styles.innerSidebar }} data-home-inner="">
        {/* #435 6단계 — 헤더 정리.
            데스크톱: 제목 / 검색창("/") / "+ 새로 만들기 ▾"(F1·F3·F2) / 🔊(F5) / ⚙(F6). 새 시리즈(F4)는 사이드바 "+".
            모바일: 제목 + 🔍(검색창 펼침) + ⋯(효과음·설정·새 시리즈). 새로 만들기는 오른쪽 아래 FAB. */}
        {isMobile ? (
          <>
            <div style={styles.mobileHeader}>
              <h1 style={styles.mobileTitle}>🎬 video-agent</h1>
              {list.length > 0 && (
                <button
                  type="button"
                  style={{ ...styles.iconBtn, ...(showMobileSearch ? styles.iconBtnActive : {}) }}
                  onClick={() => {
                    if (showMobileSearch) {
                      setQuery("");
                      setMobileSearchOpen(false);
                    } else {
                      setMobileSearchOpen(true);
                    }
                  }}
                  aria-expanded={showMobileSearch}
                  aria-label={showMobileSearch ? "검색 닫기" : "프로젝트 검색"}
                  title={showMobileSearch ? "검색 닫기" : "프로젝트 검색"}
                >
                  🔍
                </button>
              )}
              <RowMenu
                isMobile
                label="더 보기 메뉴"
                items={[
                  { label: "🔊 효과음 라이브러리", onSelect: () => setSfxLibraryOpen(true) },
                  { label: "⚙ 설정", onSelect: onOpenSettings },
                  { label: "+ 새 시리즈", onSelect: handleCreateSeries, separatorBefore: true },
                ]}
              />
            </div>
            {showMobileSearch && (
              <div style={styles.mobileSearchRow}>
                <HomeSearchBox value={query} onChange={setQuery} isMobile autoFocus={mobileSearchOpen && query === ""} />
              </div>
            )}
          </>
        ) : (
          <div style={styles.titleRow}>
            <h1 style={{ ...styles.title, ...styles.titleInRow }}>🎬 video-agent 편집기</h1>
            {list.length > 0 && <HomeSearchBox value={query} onChange={setQuery} isMobile={false} />}
            <div style={{ ...styles.headerActions, ...(list.length > 0 ? {} : { marginLeft: "auto" }) }}>
              <NewProjectSplitButton
                {...newActions}
                // 목록이 비면 사이드바(+ 새 시리즈)가 없으므로 F4 를 메뉴에 덧붙인다.
                extraItems={list.length === 0 ? [{ label: "+ 새 시리즈", onSelect: handleCreateSeries, separatorBefore: true }] : []}
              />
              <button
                type="button"
                className="va-icon-btn"
                style={styles.iconBtn}
                onClick={() => setSfxLibraryOpen(true)}
                aria-label="효과음 라이브러리"
                title="효과음 라이브러리"
              >
                🔊
              </button>
              {/* #298 — 자주 쓰지 않는 일회성 "가져오기"는 ⚙ 설정 메뉴 안으로 이동. */}
              <button
                type="button"
                className="va-icon-btn"
                style={styles.iconBtn}
                onClick={onOpenSettings}
                aria-label="설정"
                title="설정"
              >
                ⚙
              </button>
            </div>
          </div>
        )}

        {/* #434 — 캐시가 없는 첫 로딩: 빈 화면 대신 스켈레톤 */}
        {projects === null && (
          <div aria-busy="true">
            <div style={styles.loadingText}>프로젝트 목록 불러오는 중...</div>
            {[0, 1, 2].map((i) => <div key={i} style={styles.skeletonCard} />)}
          </div>
        )}

        {/* #291 — 빈 상태: 한 줄 메시지 대신 온보딩 가이드 카드 */}
        {projects !== null && list.length === 0 && (
          <div style={styles.emptyCard}>
            <div style={styles.emptyIcon}>🎬</div>
            <div style={styles.emptyHeadline}>AI로 영상을 만들어보세요</div>
            <div style={styles.emptySub}>
              시나리오 텍스트와 재료 영상만 있으면, 나레이션과 자막이 붙은 완성본을 자동으로 만들어 드립니다.
            </div>
            <div style={styles.emptySteps}>
              <span style={styles.emptyStepChip}>1) footage 등록</span>
              <span style={styles.emptyStepArrow}>→</span>
              <span style={styles.emptyStepChip}>2) 시나리오 작성</span>
              <span style={styles.emptyStepArrow}>→</span>
              <span style={styles.emptyStepChip}>3) 매칭/편집</span>
              <span style={styles.emptyStepArrow}>→</span>
              <span style={styles.emptyStepChip}>4) 렌더링</span>
            </div>
            <button style={styles.emptyCta} onClick={onNewProject}>
              시작하기 →
            </button>
          </div>
        )}

        {/* #435 5단계 — 데스크톱: 왼쪽 시리즈 사이드바 + 오른쪽 목록 / 모바일: 칩 탭 + 목록 */}
        {list.length > 0 && (
          <div style={isMobile ? undefined : styles.body}>
            {!isMobile && (
              <SeriesSidebar
                nav={seriesNav}
                activeView={activeNavView}
                onSelectView={selectView}
                onDropProject={(draggedId, target) => handleMoveToSeries(draggedId, target)}
                dragActive={projectDragging}
                deletableSeriesId={(name) => seriesIdByName.get(name)}
                onDeleteSeries={handleDeleteSeries}
                onCreateSeries={handleCreateSeries}
              />
            )}
            <div style={isMobile ? undefined : styles.main}>
        {isMobile && (
          <SeriesChips
            nav={seriesNav}
            activeView={activeNavView}
            onSelectView={selectView}
            onCreateSeries={handleCreateSeries}
          />
        )}

        {/* 멀티셀렉트 툴바 — 1개 이상 선택 시 노출.
            #435 8단계 — 데스크톱: "시리즈로 이동 ▾" 팝오버 + 드래그 안내. 모바일: 아래 고정 막대 + 바텀시트. */}
        {selectedIds.size > 0 && !isMobile && (
          <div style={styles.selectBar}>
            <span style={styles.selectBarText}>
              {selectedIds.size}개 선택됨 · 행을 클릭하면 선택/해제, 왼쪽 시리즈 목록으로 끌어 놓거나 "시리즈로 이동"으로 옮깁니다
            </span>
            <div style={styles.selectBarActions}>
              <MoveToSeriesPopover
                series={seriesNav.series}
                count={selectedIds.size}
                onPick={(target, isNew) => { void handleMoveSelectedToSeries(target, isNew); }}
              />
              <button style={styles.selectClearBtn} onClick={clearSelection}>
                선택 해제
              </button>
            </div>
          </div>
        )}
        {selectedIds.size > 0 && isMobile && (
          <div style={{ ...styles.selectBar, ...styles.selectBarMobile }} role="region" aria-label="선택한 프로젝트">
            <span style={styles.selectBarText}>
              {selectedIds.size}개 선택
              <span style={{ display: "block", color: "#8b8fd8", fontWeight: 400, fontSize: 11 }}>
                행을 눌러 더 고르거나 빼세요
              </span>
            </span>
            <div style={styles.selectBarActions}>
              <button style={styles.selectMoveBtn} onClick={() => setMoveSheetOpen(true)} aria-haspopup="dialog">
                시리즈로 이동
              </button>
              <button style={styles.selectClearBtn} onClick={clearSelection}>
                해제
              </button>
            </div>
          </div>
        )}

        {/* #434 — 직전 목록(캐시)을 보여 주는 동안 서버 갱신 중임을 작게 표시 */}
        {refreshing && <div style={styles.refreshingText}>목록 갱신 중...</div>}

        {/* #435 3단계 — 도구줄: 보기 제목·개수 / 화면비 / 상태 / 정렬 (보기 전환은 5단계부터 사이드바·칩) */}
          <section aria-label="프로젝트 목록">
            <div style={styles.toolbar}>
              <span style={styles.toolbarTitle}>{homeView.title}</span>
              <span style={styles.toolbarCount}>{homeView.items.length}개</span>
              <select
                style={styles.toolbarSelect}
                value={viewOpts.ratio}
                onChange={(e) => patchView({ ratio: e.target.value as HomeViewOptions["ratio"] })}
                aria-label="화면비 필터"
                title="화면비"
              >
                <option value="all">화면비: 전체</option>
                <option value="landscape">가로(본편)</option>
                <option value="portrait">세로(숏츠)</option>
              </select>
              <select
                style={styles.toolbarSelect}
                value={viewOpts.state}
                onChange={(e) => patchView({ state: e.target.value as HomeViewOptions["state"] })}
                aria-label="상태 필터"
                title="상태"
              >
                <option value="all">상태: 전체</option>
                <option value="editable">편집 가능</option>
                <option value="matching">매칭 중</option>
              </select>
              <select
                style={styles.toolbarSelect}
                value={viewOpts.sort}
                onChange={(e) => patchView({ sort: e.target.value as HomeViewOptions["sort"] })}
                aria-label="정렬"
                title="정렬"
              >
                <option value="created">정렬: 만든 날짜순</option>
                <option value="updated">최근 수정순</option>
                <option value="name">이름순</option>
                <option value="scenes">씬 수</option>
              </select>
            </div>

            {homeView.items.length === 0 && !(homeView.mode === "grouped" && homeView.groups.length > 0) ? (
              searching ? (
                <div style={styles.noResult}>
                  "{query.trim()}"에 맞는 프로젝트가 없습니다{filterActive ? "(화면비·상태 필터 적용 중)" : ""}.
                  <button style={styles.noResultBtn} onClick={() => setQuery("")}>
                    검색 지우기
                  </button>
                </div>
              ) : (
                <div style={styles.noResult}>
                  {filterActive ? "조건에 맞는 프로젝트가 없습니다." : "이 보기에는 프로젝트가 없습니다."}
                  <button
                    style={styles.noResultBtn}
                    onClick={() => setViewOpts({ ...DEFAULT_HOME_VIEW_OPTIONS })}
                  >
                    전체 보기로
                  </button>
                </div>
              )
            ) : homeView.mode === "grouped" ? (
              renderGroups()
            ) : (
              // 검색 결과는 시리즈가 섞이므로 시리즈 이름을 흐리게 함께 보인다.
              <div>{homeView.items.map((p) => renderRow(p, searching))}</div>
            )}
          </section>
            </div>
          </div>
        )}
        {/* #435 6·8단계 — 모바일 FAB·고정 선택 막대가 마지막 행을 가리지 않게 아래 여백. */}
        {isMobile && <div style={styles.mobileBottomSpacer} aria-hidden="true" />}
      </div>
      {/* #435 6단계 — 모바일 "+ 새로 만들기" FAB + 바텀시트(F1·F3·F2). 선택 모드에서는 선택 막대에 자리를 내준다. */}
      {isMobile && <NewProjectFab {...newActions} hidden={anySelected} />}
      {/* #435 8단계 — 모바일 "시리즈로 이동" 바텀시트. */}
      {isMobile && (
        <MoveToSeriesSheet
          open={moveSheetOpen && anySelected}
          onClose={() => setMoveSheetOpen(false)}
          series={seriesNav.series}
          count={selectedIds.size}
          onPick={(target, isNew) => { void handleMoveSelectedToSeries(target, isNew); }}
        />
      )}
      {/* #407 — 템플릿 선택 모달. 홈 화면에서만 노출. */}
      <TemplatePickerModal
        open={templatePickerOpen}
        onClose={() => setTemplatePickerOpen(false)}
        onPick={handlePickTemplate}
      />
      <SfxLibraryModal open={sfxLibraryOpen} onClose={() => setSfxLibraryOpen(false)} />
    </div>
  );
}
