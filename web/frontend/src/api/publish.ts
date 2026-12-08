// #431 — 유튜브 업로드 준비(제목·설명·태그 + 썸네일 최대 3개) API 클라이언트.
// 백엔드는 LLM 을 부르지 않는다. 사용자의 요청은 큐에 쌓이고 Claude Code 에이전트가 처리한다.
// 타입은 generated.ts 를 건드리지 않도록 여기서 수동 정의한다.
import { api } from "./client";

export interface PublishMetadata {
  title: string;
  description: string;
  tags: string[];
  updated_at: string;
  updated_by: string;
}

/** 레이아웃 JSON — 스키마는 src/thumbnail_render.py 문서 참조. 화면은 원문 JSON 으로 다룬다. */
export type ThumbnailLayout = Record<string, unknown>;

export interface PublishThumbnail {
  id: string;
  label: string;
  layout: ThumbnailLayout;
  image_filename: string | null;
  image_url: string | null;
  size_bytes: number;
  rendered_at: string | null;
  render_error: string | null;
  render_warnings: string[];
  created_at: string;
  updated_at: string;
}

export interface PublishFrame {
  id: string;
  filename: string;
  url: string;
  path: string;
  scene_id: number | null;
  source_file: string;
  time_sec: number;
  created_at: string;
}

export type PublishTarget = "metadata" | "thumbnail";

export interface PublishRequest {
  id: string;
  target: PublishTarget;
  thumbnail_id: string | null;
  message: string;
  status: "open" | "done";
  created_at: string;
  author: string;
  resolved_at: string | null;
  resolved_by: string | null;
  resolution_note: string | null;
}

export interface PublishState {
  metadata: PublishMetadata;
  thumbnails: PublishThumbnail[];
  frames: PublishFrame[];
  requests: PublishRequest[];
}

export interface FrameCaptureItem {
  scene_id?: number;
  offset_sec?: number;
  file?: string;
  time_sec?: number;
  final_time_sec?: number;
}

const base = (pid: string) => `/api/projects/${pid}/publish`;

export const getPublishState = (pid: string) =>
  api.get<PublishState>(base(pid)).then((r) => r.data);

export const updatePublishMetadata = (
  pid: string,
  patch: { title?: string; description?: string; tags?: string[] },
) =>
  api
    .patch<PublishMetadata>(`${base(pid)}/metadata`, { ...patch, updated_by: "user" })
    .then((r) => r.data);

export const createPublishThumbnail = (pid: string, label = "", layout?: ThumbnailLayout) =>
  api
    .post<PublishThumbnail>(`${base(pid)}/thumbnails`, { label, ...(layout ? { layout } : {}) })
    .then((r) => r.data);

export const updatePublishThumbnail = (
  pid: string,
  thumbnailId: string,
  patch: { label?: string; layout?: ThumbnailLayout },
) =>
  api
    .patch<PublishThumbnail>(`${base(pid)}/thumbnails/${thumbnailId}`, patch)
    .then((r) => r.data);

export const deletePublishThumbnail = (pid: string, thumbnailId: string) =>
  api.delete(`${base(pid)}/thumbnails/${thumbnailId}`).then((r) => r.data);

export const renderPublishThumbnail = (pid: string, thumbnailId: string) =>
  api
    .post<PublishThumbnail>(`${base(pid)}/thumbnails/${thumbnailId}/render`)
    .then((r) => r.data);

export const capturePublishFrames = (pid: string, items: FrameCaptureItem[] = []) =>
  api
    .post<{ frames: PublishFrame[]; errors: string[] }>(`${base(pid)}/frames`, { items })
    .then((r) => r.data);

export const deletePublishFrame = (pid: string, frameId: string) =>
  api.delete(`${base(pid)}/frames/${frameId}`).then((r) => r.data);

export const createPublishRequest = (
  pid: string,
  target: PublishTarget,
  message: string,
  thumbnailId?: string | null,
) =>
  api
    .post<PublishRequest>(`${base(pid)}/requests`, {
      target,
      message,
      thumbnail_id: thumbnailId ?? null,
    })
    .then((r) => r.data);

export const deletePublishRequest = (pid: string, requestId: string) =>
  api.delete(`${base(pid)}/requests/${requestId}`).then((r) => r.data);

/** 사용자가 직접 "완료" 처리할 때(에이전트 대신). */
export const resolvePublishRequestByUser = (pid: string, requestId: string, note?: string) =>
  api
    .post<PublishRequest>(`${base(pid)}/requests/${requestId}/resolve`, {
      resolution_note: note ?? null,
      resolved_by: "user",
    })
    .then((r) => r.data);

/** axios 오류에서 서버 detail 메시지를 뽑는다. */
export function publishErrorMessage(e: unknown): string {
  const anyE = e as { response?: { data?: { detail?: unknown } }; message?: string };
  const d = anyE?.response?.data?.detail;
  if (typeof d === "string") return d;
  if (d) return JSON.stringify(d);
  return anyE?.message ?? "알 수 없는 오류";
}
