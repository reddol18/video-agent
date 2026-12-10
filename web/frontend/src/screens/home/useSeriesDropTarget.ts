import { useEffect, useState } from "react";
import { DND_PROJECT_MIME } from "./homeStyles";

/**
 * #435 5단계 — 프로젝트 행 드래그(DND_PROJECT_MIME)를 받는 드롭 대상 공통 훅.
 * SeriesGroupView 머리글·빈 묶음 상자와 사이드바 시리즈/미편성 항목이 함께 쓴다.
 *
 * - 행 드래그일 때만 드롭을 허용한다(파일 드롭 등과 구분).
 * - 드롭 대상 안의 자식 요소로 옮겨 갈 때 생기는 dragleave 는 무시한다(강조 깜빡임 방지).
 * - 드래그가 다른 곳에서 끝나도(drop/dragend) 강조를 풀어 둔다.
 * - 실제 이동 대상 결정(선택 집합 포함)은 호출 측 onDropProject → resolveDragMoveTargets 가 맡는다.
 *
 * @param onDropProject 드롭된 project_id 를 받는다.
 * @param enabled       false 면 드롭을 받지 않는다(핸들러는 아무것도 하지 않음).
 */
export function useSeriesDropTarget(onDropProject: (draggedProjectId: string) => void, enabled = true) {
  const [dragOver, setDragOver] = useState(false);

  useEffect(() => {
    if (!dragOver) return;
    const reset = () => setDragOver(false);
    document.addEventListener("drop", reset);
    document.addEventListener("dragend", reset);
    return () => {
      document.removeEventListener("drop", reset);
      document.removeEventListener("dragend", reset);
    };
  }, [dragOver]);

  function onDragOver(e: React.DragEvent) {
    if (!enabled) return;
    if (e.dataTransfer.types.includes(DND_PROJECT_MIME)) {
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      if (!dragOver) setDragOver(true);
    }
  }

  function onDragLeave(e: React.DragEvent) {
    const next = e.relatedTarget as Node | null;
    if (next && e.currentTarget.contains(next)) return;
    setDragOver(false);
  }

  function onDrop(e: React.DragEvent) {
    if (!enabled) return;
    e.preventDefault();
    setDragOver(false);
    const id = e.dataTransfer.getData(DND_PROJECT_MIME);
    if (id) onDropProject(id);
  }

  return { dragOver, dropProps: { onDragOver, onDragLeave, onDrop } };
}
