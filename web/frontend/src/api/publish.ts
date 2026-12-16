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
  /** #441 — 마지막 GPT 썸네일 프롬프트(아직 안 만들었으면 null/없음). */
  gpt_prompt?: PublishGptPrompt | null;
}

/** #441 — GPT(외부 이미지 생성)용 썸네일 프롬프트. 서버 템플릿으로 만든다(LLM 호출 없음). */
export interface PublishGptPrompt {
  prompt: string;
  style_note: string;
  width: number;
  height: number;
  generated_at: string;
  updated_at: string;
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

/** #441 — 프롬프트 새로 만들기. styleNote 를 생략하면 저장된 메모를 쓴다. */
export const generateGptPrompt = (pid: string, styleNote?: string) =>
  api
    .post<PublishGptPrompt>(`${base(pid)}/gpt-prompt`, styleNote === undefined ? {} : { style_note: styleNote })
    .then((r) => r.data);

/** #441 — 사용자가 고친 프롬프트·메모 저장. */
export const updateGptPrompt = (pid: string, patch: { prompt?: string; style_note?: string }) =>
  api.patch<PublishGptPrompt>(`${base(pid)}/gpt-prompt`, patch).then((r) => r.data);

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

// ── #436 — 유튜브 API 비공개 업로드 ─────────────────────────────────────────

export interface YoutubeLocalization {
  title: string;
  description: string;
}

export type YoutubePrivacy = "private" | "unlisted" | "public";

export interface YoutubeUploadOptions {
  privacy_status: YoutubePrivacy;
  notify_subscribers: boolean;
  made_for_kids: boolean;
  contains_synthetic_media: boolean;
  has_paid_product_placement: boolean;
  category_id: string;
  default_language: string;
  default_audio_language: string;
  license: "youtube" | "creativeCommon";
  embeddable: boolean;
  public_stats_viewable: boolean;
  recording_date: string;
  localizations: Record<string, YoutubeLocalization>;
  playlist_id: string;
  playlist_title: string;
  auto_chapters: boolean;
  upload_captions: boolean;
  caption_language: string;
  caption_name: string;
}

export interface YoutubeUploadRecord {
  video_id: string;
  url: string;
  studio_url: string;
  privacy_status: string;
  uploaded_at: string;
  title: string;
  video_file: string;
  video_size_bytes: number;
  thumbnail_id: string | null;
  thumbnail_set: boolean;
  thumbnail_error: string | null;
  captions_set: boolean;
  captions_error: string | null;
  playlist_added: boolean;
  playlist_error: string | null;
  chapters_count: number;
  options: YoutubeUploadOptions;
  warnings: string[];
}

export interface YoutubeFileInfo {
  file: string;
  exists: boolean;
  size_bytes: number;
  modified_at: string | null;
}

export interface YoutubePreflight {
  errors: string[];
  warnings: string[];
  videos: Record<"final" | "final_with_bgm", YoutubeFileInfo>;
  subtitle: YoutubeFileInfo;
  series: string;
}

export interface YoutubeJob {
  status: "idle" | "running" | "done" | "error";
  task_id?: string;
  stage?: string;
  percent?: number;
  message?: string;
  error?: string | null;
  error_code?: string | null;
  started_at?: string;
  finished_at?: string | null;
  warnings?: string[];
  record?: YoutubeUploadRecord;
}

export interface YoutubeState {
  options: YoutubeUploadOptions;
  options_source: "project" | "series" | "default";
  series: string;
  series_defaults: YoutubeUploadOptions | null;
  thumbnail_id: string | null;
  record: YoutubeUploadRecord | null;
  history: YoutubeUploadRecord[];
  preflight: YoutubePreflight;
  job: YoutubeJob;
  categories: { id: string; label: string }[];
  studio_todo: string[];
}

export interface YoutubeAuthStatus {
  configured: boolean;
  config_error: string | null;
  client_file: string;
  token_file: string;
  logged_in: boolean;
  needs_relogin: boolean;
  channel_title: string;
  channel_id: string;
  granted_scopes_ok: boolean;
  login_pending: boolean;
  warnings: string[];
  login: { pending: boolean; error: string | null };
}

export interface YoutubeChapters {
  chapters: { start_sec: number; title: string }[];
  text: string;
  warnings: string[];
}

export type YoutubeVideoSource = "final" | "final_with_bgm";

export const getYoutubeState = (pid: string, videoSource: YoutubeVideoSource = "final") =>
  api.get<YoutubeState>(`${base(pid)}/youtube`, { params: { video_source: videoSource } }).then((r) => r.data);

export const saveYoutubeOptions = (pid: string, options: YoutubeUploadOptions, thumbnailId: string | null) =>
  api
    .put<{ ok: boolean; options: YoutubeUploadOptions }>(`${base(pid)}/youtube/options`, {
      options,
      thumbnail_id: thumbnailId,
    })
    .then((r) => r.data);

export const resetYoutubeOptions = (pid: string) =>
  api
    .delete<{ ok: boolean; options: YoutubeUploadOptions; options_source: YoutubeState["options_source"] }>(
      `${base(pid)}/youtube/options`,
    )
    .then((r) => r.data);

export const saveYoutubeSeriesDefaults = (pid: string, options: YoutubeUploadOptions) =>
  api
    .put<{ ok: boolean; series: string; options: YoutubeUploadOptions }>(`${base(pid)}/youtube/series-defaults`, {
      options,
    })
    .then((r) => r.data);

export const getYoutubeChapters = (pid: string) =>
  api.get<YoutubeChapters>(`${base(pid)}/youtube/chapters`).then((r) => r.data);

export const getYoutubeJob = (pid: string) =>
  api.get<YoutubeJob>(`${base(pid)}/youtube/job`).then((r) => r.data);

export const startYoutubeUpload = (
  pid: string,
  body: {
    options: YoutubeUploadOptions;
    thumbnail_id: string | null;
    video_source: YoutubeVideoSource;
    confirm_reupload: boolean;
  },
) =>
  api
    .post<{ task_id: string; warnings: string[] }>(`${base(pid)}/youtube/upload`, body)
    .then((r) => r.data);

export const retryYoutubeExtras = (pid: string) =>
  api.post<YoutubeUploadRecord>(`${base(pid)}/youtube/retry-extras`).then((r) => r.data);

export const getYoutubeAuthStatus = (check = false) =>
  api.get<YoutubeAuthStatus>("/api/youtube/auth/status", { params: { check } }).then((r) => r.data);

export const startYoutubeLogin = () =>
  api.post<{ auth_url: string }>("/api/youtube/auth/login").then((r) => r.data);

export const youtubeLogout = () => api.post("/api/youtube/auth/logout").then((r) => r.data);

export const listYoutubePlaylists = () =>
  api
    .get<{ playlists: { id: string; title: string; privacy_status: string }[] }>("/api/youtube/playlists")
    .then((r) => r.data.playlists);

/** axios 오류의 HTTP 상태 코드(없으면 0). */
export function publishErrorStatus(e: unknown): number {
  return (e as { response?: { status?: number } })?.response?.status ?? 0;
}

/** axios 오류에서 서버 detail 메시지를 뽑는다. */
export function publishErrorMessage(e: unknown): string {
  const anyE = e as { response?: { data?: { detail?: unknown } }; message?: string };
  const d = anyE?.response?.data?.detail;
  if (typeof d === "string") return d;
  if (d) return JSON.stringify(d);
  return anyE?.message ?? "알 수 없는 오류";
}
