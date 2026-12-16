# 유튜브 업로드 준비 — 에이전트 처리 절차 (#431)

백엔드는 LLM 을 부르지 않는다. 사용자가 편집기 "📺 업로드 준비" 화면에서 남긴 요청을
Claude Code 에이전트가 아래 순서로 처리한다. 모든 경로는 `http://localhost:8000` 기준.

## 1. 큐 조회

- 어느 프로젝트에 요청이 있는지: `GET /api/publish/pending`
- 프로젝트별 작업 + 문맥: `GET /api/projects/{pid}/publish/agent-queue`
  - `tasks[]`: open 요청. `target`(metadata|thumbnail|gpt_prompt), `thumbnail_id`(없으면 "새 썸네일"), `message`,
    같은 대상의 이전 대화 `history`, `patch_url`/`render_url`/`resolve_url`.
  - `target=gpt_prompt`: task `note`(크기 `size` 포함)대로 ChatGPT 이미지 생성용 썸네일 프롬프트를 한국어로 써서
    `PATCH /api/projects/{pid}/publish/gpt-prompt` `{"prompt": "...", "updated_by": "agent"}` 로 저장한 뒤 resolve 한다.
  - `context`: 씬 제목·나레이션 요약, `scene_index_path`(장면 설명 데이터, 있으면 읽는다),
    `final_video`, 현재 `metadata`·`metadata_limits`, `thumbnails`(layout·image_url·image_path·render_error),
    `frames`(썸네일 재료 — `source: "frame:<id>"`, `path` 로 직접 볼 수 있음), `layout_schema`, `api`.

이 응답 하나로 판단한다. `state.json` 을 직접 읽거나 쓰지 않는다(서버 메모리 캐시와 어긋남).

## 2. 결과 PATCH

- 메타데이터: `PATCH /api/projects/{pid}/publish/metadata`
  `{"title": "...", "description": "...", "tags": ["..."], "updated_by": "agent"}` — 생략한 필드는 유지.
  제한: 제목 100자, 설명 5000자, 태그 합계 500자, `<` `>` 금지(위반 시 400).
  "후보 3개" 같은 요청은 1안을 저장하고 나머지 후보는 resolve 메모에 적는다.
- 썸네일 재료가 필요하면: `POST /api/projects/{pid}/publish/frames`
  `{"items": [{"scene_id": 3, "offset_sec": 1.5}, {"file": "a.mp4", "time_sec": 12}, {"final_time_sec": 40}]}`
  (빈 items = 씬에서 8장 자동). 캡처 이미지는 응답의 `path` 를 Read 로 직접 보고 고른다.
- 새 썸네일: `POST /api/projects/{pid}/publish/thumbnails` `{"label": "B안", "layout": {...}}` (최대 3개, 초과 409)
- 기존 썸네일: `PATCH /api/projects/{pid}/publish/thumbnails/{tid}` `{"layout": {...}}`
  레이아웃 스키마는 큐 응답 `context.layout_schema` 와 `src/thumbnail_render.py` 상단 주석.
  footage 는 루트 파일명만(`footage:파일명.png`), 동영상은 frame 캡처 후 `frame:<id>`. 이모지 금지(폰트 글리프 없음).

## 3. render

`POST /api/projects/{pid}/publish/thumbnails/{tid}/render` → 응답 `render_error` 가 null 인지 확인.
`image_url` 의 PNG(`context.thumbnails[].image_path`)를 Read 로 직접 열어 글자 잘림·가독성을 확인하고,
문제 있으면 2 → 3 을 반복한다.

## 4. resolve

`POST /api/projects/{pid}/publish/requests/{rid}/resolve`
`{"resolution_note": "사용자에게 보일 답변(무엇을 바꿨는지, 다른 후보 등)", "resolved_by": "agent"}`
메모는 화면 대화창에 에이전트 답변으로 표시된다. 이미 done 이면 409.
