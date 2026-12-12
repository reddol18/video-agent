"""#436 — YouTube Data API v3 클라이언트 (requests 로 REST 직접 호출).

- OAuth: 설치형(데스크톱 앱) 클라이언트 + loopback 리디렉트(127.0.0.1 임시 포트) + PKCE.
  로그인 버튼을 누르면 백엔드가 임시 HTTP 서버를 띄우고, 같은 PC 브라우저에서 구글 로그인을
  마치면 그 서버가 code 를 받아 토큰으로 바꾼다.
- 업로드: resumable upload (청크 PUT, 308 Resume Incomplete, 5xx·연결 오류 시 상태 조회 후 이어 올리기).
- 자막: captions.insert (multipart/related), 썸네일: thumbnails.set (media), 재생목록: playlistItems.insert.

비밀값 규칙:
  - 클라이언트 JSON·토큰 파일은 저장소 밖(기본 ~/.video-agent/youtube/)에 둔다.
    경로는 환경변수 YOUTUBE_CLIENT_SECRETS_FILE / YOUTUBE_TOKEN_FILE 로 바꿀 수 있다.
  - 토큰·client_secret·업로드 세션 주소는 로그·API 응답·예외 메시지에 절대 넣지 않는다.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import secrets
import threading
import time
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any, Callable, Optional
from urllib.parse import parse_qs, urlencode, urlparse

import requests

_REPO_ROOT = Path(__file__).resolve().parent.parent.parent

ENV_CLIENT = "YOUTUBE_CLIENT_SECRETS_FILE"
ENV_TOKEN = "YOUTUBE_TOKEN_FILE"
DEFAULT_DIR = Path.home() / ".video-agent" / "youtube"
DEFAULT_CLIENT_NAME = "client_secret.json"
DEFAULT_TOKEN_NAME = "token.json"

# youtube.upload = videos.insert, youtube.force-ssl = captions.insert / thumbnails.set /
# playlistItems.insert / playlists.list / channels.list. (재생목록용 별도 범위는 필요 없다.)
SCOPES = [
    "https://www.googleapis.com/auth/youtube.upload",
    "https://www.googleapis.com/auth/youtube.force-ssl",
]

AUTH_URI = "https://accounts.google.com/o/oauth2/v2/auth"
TOKEN_URI = "https://oauth2.googleapis.com/token"
REVOKE_URI = "https://oauth2.googleapis.com/revoke"
API_BASE = "https://www.googleapis.com/youtube/v3"
UPLOAD_BASE = "https://www.googleapis.com/upload/youtube/v3"

LOGIN_TIMEOUT_SEC = 600
CHUNK_BYTES = 8 * 1024 * 1024          # 256KB 의 배수여야 한다
MAX_RETRIES = 8
_RETRY_STATUS = {500, 502, 503, 504}


class YoutubeAuthError(Exception):
    """code: not_configured(클라이언트 JSON 없음/오류) | not_logged_in | relogin(만료·철회)."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


class YoutubeApiError(Exception):
    def __init__(self, message: str, status: int = 0, reason: str = ""):
        super().__init__(message)
        self.message = message
        self.status = status
        self.reason = reason


class UploadSessionExpired(Exception):
    """resumable 세션이 만료(404/410) — 처음부터 다시 올려야 한다."""


# ── 경로 ────────────────────────────────────────────────────────────────────

def client_secrets_path() -> Path:
    env = os.environ.get(ENV_CLIENT, "").strip()
    if env:
        return Path(os.path.expandvars(os.path.expanduser(env)))
    p = DEFAULT_DIR / DEFAULT_CLIENT_NAME
    if p.is_file():
        return p
    # 구글 콘솔에서 받은 이름(client_secret_XXXX.apps.googleusercontent.com.json) 그대로 둬도 찾는다.
    if DEFAULT_DIR.is_dir():
        found = sorted(DEFAULT_DIR.glob("client_secret*.json"))
        if len(found) == 1:
            return found[0]
    return p


def token_path() -> Path:
    env = os.environ.get(ENV_TOKEN, "").strip()
    if env:
        return Path(os.path.expandvars(os.path.expanduser(env)))
    return DEFAULT_DIR / DEFAULT_TOKEN_NAME


def _inside_repo(p: Path) -> bool:
    try:
        return p.resolve().is_relative_to(_REPO_ROOT)
    except Exception:
        return False


def load_client() -> dict:
    """클라이언트 JSON → {client_id, client_secret}. 문제 있으면 YoutubeAuthError(not_configured)."""
    path = client_secrets_path()
    if not path.is_file():
        raise YoutubeAuthError(
            "not_configured",
            f"유튜브 업로드 설정이 필요합니다. OAuth 클라이언트 JSON 파일을 {path} 에 두세요 (README '유튜브 업로드 설정' 참고)")
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        raise YoutubeAuthError("not_configured", f"클라이언트 JSON 을 읽지 못했습니다: {path.name}")
    if not isinstance(data, dict):
        raise YoutubeAuthError("not_configured", "클라이언트 JSON 형식이 올바르지 않습니다")
    if "installed" not in data:
        if "web" in data:
            raise YoutubeAuthError(
                "not_configured",
                "웹 애플리케이션 유형의 클라이언트입니다. 구글 클라우드 콘솔에서 '데스크톱 앱' 유형으로 다시 만들어 주세요")
        raise YoutubeAuthError("not_configured", "클라이언트 JSON 에 'installed' 항목이 없습니다(데스크톱 앱 유형 필요)")
    inst = data["installed"] or {}
    cid, csec = inst.get("client_id"), inst.get("client_secret")
    if not cid or not csec:
        raise YoutubeAuthError("not_configured", "클라이언트 JSON 에 client_id / client_secret 이 없습니다")
    return {"client_id": cid, "client_secret": csec}


# ── 토큰 파일 ───────────────────────────────────────────────────────────────

_token_lock = threading.RLock()


def _read_token() -> dict | None:
    path = token_path()
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def _write_token(data: dict) -> None:
    path = token_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    try:
        os.chmod(tmp, 0o600)
    except Exception:
        pass
    os.replace(tmp, path)


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _token_error(r: requests.Response) -> tuple[str, str]:
    """토큰 엔드포인트 오류 → (error, error_description). 비밀값은 들어 있지 않다."""
    try:
        j = r.json()
        return str(j.get("error") or ""), str(j.get("error_description") or "")
    except Exception:
        return "", ""


def _safe_net_error(e: Exception) -> str:
    # requests 예외 문자열에는 URL(업로드 세션 주소 등)이 들어갈 수 있어 종류만 알린다.
    return f"네트워크 오류({type(e).__name__}) — 인터넷 연결을 확인하고 다시 시도하세요"


def get_access_token(force_refresh: bool = False) -> str:
    """유효한 access token. 필요하면 refresh token 으로 갱신한다."""
    client = load_client()
    with _token_lock:
        tok = _read_token()
        if not tok or not tok.get("refresh_token"):
            raise YoutubeAuthError("not_logged_in", "유튜브 계정 로그인이 필요합니다")
        if tok.get("invalid"):
            raise YoutubeAuthError("relogin", "유튜브 로그인이 만료되었거나 권한이 철회되었습니다. 다시 로그인해 주세요")
        if (not force_refresh and tok.get("access_token")
                and float(tok.get("expires_at") or 0) - 60 > time.time()):
            return str(tok["access_token"])
        try:
            r = requests.post(TOKEN_URI, data={
                "client_id": client["client_id"],
                "client_secret": client["client_secret"],
                "refresh_token": tok["refresh_token"],
                "grant_type": "refresh_token",
            }, timeout=30)
        except requests.RequestException as e:
            raise YoutubeApiError(_safe_net_error(e))
        if r.status_code != 200:
            err, desc = _token_error(r)
            if err in ("invalid_grant", "unauthorized_client", "invalid_client"):
                tok["invalid"] = True
                tok["invalid_reason"] = err
                tok.pop("access_token", None)
                _write_token(tok)
                hint = " (OAuth 동의 화면이 '테스트' 상태면 7일마다 만료됩니다 — 프로덕션으로 게시하세요)" if err == "invalid_grant" else ""
                raise YoutubeAuthError("relogin", f"유튜브 로그인이 만료되었거나 권한이 철회되었습니다. 다시 로그인해 주세요{hint}")
            raise YoutubeApiError(f"토큰 갱신 실패 ({r.status_code} {err}): {desc}".strip(), r.status_code, err)
        j = r.json()
        tok["access_token"] = j.get("access_token", "")
        tok["expires_at"] = time.time() + float(j.get("expires_in") or 3600)
        if j.get("refresh_token"):
            tok["refresh_token"] = j["refresh_token"]
        _write_token(tok)
        return str(tok["access_token"])


def auth_status(check: bool = False) -> dict:
    """화면 표시용 인증 상태. 토큰 값은 넣지 않는다. check=True 면 실제 갱신을 시도해 확인."""
    cpath, tpath = client_secrets_path(), token_path()
    out: dict[str, Any] = {
        "configured": False,
        "config_error": None,
        "client_file": str(cpath),
        "token_file": str(tpath),
        "logged_in": False,
        "needs_relogin": False,
        "channel_title": "",
        "channel_id": "",
        "granted_scopes_ok": True,
        "login_pending": login_pending(),
        "warnings": [],
    }
    for p, what in ((cpath, "클라이언트 JSON"), (tpath, "토큰 파일")):
        if _inside_repo(p):
            out["warnings"].append(f"{what}이 저장소 폴더 안에 있습니다({p}). 커밋·공개 동기화로 새지 않게 저장소 밖으로 옮기세요")
    try:
        load_client()
        out["configured"] = True
    except YoutubeAuthError as e:
        out["config_error"] = e.message
        return out
    tok = _read_token() or {}
    out["channel_title"] = str(tok.get("channel_title") or "")
    out["channel_id"] = str(tok.get("channel_id") or "")
    granted = set(str(tok.get("scope") or "").split())
    if granted and not all(s in granted for s in SCOPES):
        out["granted_scopes_ok"] = False
        out["warnings"].append("로그인 때 일부 권한(자막·재생목록·썸네일)을 허용하지 않았습니다. 다시 로그인해 모든 항목을 체크하세요")
    if tok.get("refresh_token"):
        if tok.get("invalid"):
            out["needs_relogin"] = True
        else:
            out["logged_in"] = True
            if check:
                try:
                    get_access_token()
                except YoutubeAuthError:
                    out["logged_in"] = False
                    out["needs_relogin"] = True
                except YoutubeApiError as e:
                    out["warnings"].append(e.message)
    return out


def logout() -> None:
    with _token_lock:
        tok = _read_token()
        if tok and tok.get("refresh_token"):
            try:
                requests.post(REVOKE_URI, data={"token": tok["refresh_token"]}, timeout=15)
            except Exception:
                pass
        try:
            token_path().unlink(missing_ok=True)
        except Exception:
            pass


# ── 로그인 (loopback) ───────────────────────────────────────────────────────

_login_lock = threading.Lock()
_login: dict | None = None


def login_pending() -> bool:
    lg = _login
    return bool(lg and not lg.get("done"))


def login_result() -> dict:
    lg = _login
    if not lg:
        return {"pending": False, "error": None}
    return {"pending": not lg.get("done"), "error": lg.get("error")}


def _b64url(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode("ascii")


_DONE_HTML = """<!doctype html><html lang="ko"><meta charset="utf-8"><title>video-agent</title>
<body style="font-family:sans-serif;background:#111;color:#eee;padding:40px">
<h2>{title}</h2><p>{body}</p><p>이 창은 닫아도 됩니다.</p></body></html>"""


def start_login() -> str:
    """임시 loopback 서버를 띄우고 구글 로그인 주소를 돌려준다."""
    global _login
    client = load_client()
    with _login_lock:
        if _login and not _login.get("done"):
            _login["done"] = True        # 이전 대기 중 로그인은 버린다(스레드가 곧 닫는다)
        server = HTTPServer(("127.0.0.1", 0), _CallbackHandler)
        port = server.server_address[1]
        redirect_uri = f"http://127.0.0.1:{port}/"
        verifier = _b64url(secrets.token_bytes(64))          # 86자 (43~128)
        challenge = _b64url(hashlib.sha256(verifier.encode("ascii")).digest())
        state = secrets.token_urlsafe(24)
        login = {"server": server, "state": state, "verifier": verifier, "redirect_uri": redirect_uri,
                 "client": client, "done": False, "error": None, "deadline": time.time() + LOGIN_TIMEOUT_SEC}
        server.login = login  # type: ignore[attr-defined]
        _login = login
    params = {
        "client_id": client["client_id"],
        "redirect_uri": redirect_uri,
        "response_type": "code",
        "scope": " ".join(SCOPES),
        "access_type": "offline",
        "prompt": "consent",              # refresh_token 을 확실히 받는다
        "include_granted_scopes": "true",
        "state": state,
        "code_challenge": challenge,
        "code_challenge_method": "S256",
    }
    threading.Thread(target=_serve_login, args=(login,), daemon=True, name="yt-oauth-loopback").start()
    return f"{AUTH_URI}?{urlencode(params)}"


def _serve_login(login: dict) -> None:
    server: HTTPServer = login["server"]
    server.timeout = 1.0
    try:
        while not login["done"] and time.time() < login["deadline"]:
            server.handle_request()
        if not login["done"]:
            login["error"] = "로그인 대기 시간이 지났습니다. 다시 시도하세요"
            login["done"] = True
    finally:
        try:
            server.server_close()
        except Exception:
            pass


def _finish_login(login: dict, code: str) -> None:
    client = login["client"]
    r = requests.post(TOKEN_URI, data={
        "code": code,
        "client_id": client["client_id"],
        "client_secret": client["client_secret"],
        "redirect_uri": login["redirect_uri"],
        "grant_type": "authorization_code",
        "code_verifier": login["verifier"],
    }, timeout=30)
    if r.status_code != 200:
        err, desc = _token_error(r)
        raise YoutubeApiError(f"토큰 발급 실패 ({r.status_code} {err}): {desc}".strip(), r.status_code, err)
    j = r.json()
    if not j.get("refresh_token"):
        raise YoutubeApiError("refresh token 을 받지 못했습니다. 구글 계정 보안 설정에서 이 앱 권한을 지운 뒤 다시 로그인하세요")
    tok = {
        "refresh_token": j["refresh_token"],
        "access_token": j.get("access_token", ""),
        "expires_at": time.time() + float(j.get("expires_in") or 3600),
        "scope": j.get("scope", ""),
        "token_type": j.get("token_type", "Bearer"),
        "obtained_at": _now_iso(),
    }
    with _token_lock:
        _write_token(tok)
    # 채널 이름(표시용). 실패해도 로그인은 성공.
    try:
        r2 = _api("GET", f"{API_BASE}/channels", params={"part": "snippet", "mine": "true"})
        items = (r2.json() or {}).get("items") or [] if r2.status_code == 200 else []
        if items:
            with _token_lock:
                t = _read_token() or tok
                t["channel_id"] = items[0].get("id", "")
                t["channel_title"] = (items[0].get("snippet") or {}).get("title", "")
                _write_token(t)
    except Exception:
        pass


class _CallbackHandler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args) -> None:  # noqa: A002
        # 기본 로그는 요청 줄(?code=...)을 그대로 찍는다 — 인가 코드 노출 방지.
        return

    def _reply(self, status: int, title: str, body: str) -> None:
        html = _DONE_HTML.format(title=title, body=body).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(html)))
        self.end_headers()
        self.wfile.write(html)

    def do_GET(self) -> None:  # noqa: N802
        login = getattr(self.server, "login", None)
        u = urlparse(self.path)
        if u.path != "/" or login is None:
            self.send_response(404)
            self.end_headers()
            return
        q = parse_qs(u.query)
        if login.get("done"):
            self._reply(410, "이미 끝난 로그인입니다", "편집기에서 다시 로그인을 눌러 주세요.")
            return
        if (q.get("state") or [""])[0] != login["state"]:
            self._reply(400, "잘못된 요청입니다", "편집기에서 다시 로그인을 눌러 주세요.")
            return
        if q.get("error"):
            err = (q.get("error") or [""])[0]
            login["error"] = "로그인이 취소되었습니다" if err == "access_denied" else f"로그인 실패: {err}"
            login["done"] = True
            self._reply(400, "로그인하지 못했습니다", login["error"])
            return
        code = (q.get("code") or [""])[0]
        if not code:
            self._reply(400, "잘못된 요청입니다", "인가 코드가 없습니다.")
            return
        try:
            _finish_login(login, code)
            login["error"] = None
            self._reply(200, "유튜브 로그인 완료", "편집기 화면으로 돌아가 업로드를 계속하세요.")
        except YoutubeApiError as e:
            login["error"] = e.message
            self._reply(500, "로그인하지 못했습니다", e.message)
        except requests.RequestException as e:
            login["error"] = _safe_net_error(e)
            self._reply(500, "로그인하지 못했습니다", login["error"])
        except Exception as e:  # noqa: BLE001 — 예상 밖 오류도 error 를 채워 '성공'으로 보이지 않게
            login["error"] = f"로그인 처리 실패({type(e).__name__})"
            try:
                self._reply(500, "로그인하지 못했습니다", login["error"])
            except Exception:  # noqa: BLE001
                pass
        finally:
            login["done"] = True


# ── API 공통 ────────────────────────────────────────────────────────────────

_FRIENDLY_REASONS = {
    "quotaExceeded": "오늘 쓸 수 있는 YouTube API 할당량을 다 썼습니다. 내일(태평양 시간 자정 이후) 다시 시도하세요",
    "uploadLimitExceeded": "채널의 업로드 한도를 넘었습니다. 잠시 뒤 다시 시도하세요",
    "youtubeSignupRequired": "이 구글 계정에 유튜브 채널이 없습니다. 유튜브에서 채널을 먼저 만드세요",
    "insufficientPermissions": "권한이 부족합니다. 다시 로그인해 모든 권한 항목을 허용하세요",
}


def _api_error(r: requests.Response, what: str) -> YoutubeApiError:
    reason, message = "", ""
    try:
        err = (r.json() or {}).get("error") or {}
        if isinstance(err, dict):
            message = str(err.get("message") or "")
            errs = err.get("errors") or []
            if errs and isinstance(errs[0], dict):
                reason = str(errs[0].get("reason") or "")
        else:
            message = str(err)
    except Exception:
        message = (r.text or "")[:300]
    friendly = _FRIENDLY_REASONS.get(reason)
    msg = f"{what} 실패 ({r.status_code}{' ' + reason if reason else ''})"
    msg += f": {friendly}" if friendly else (f": {message}" if message else "")
    return YoutubeApiError(msg, r.status_code, reason)


def _api(method: str, url: str, *, params: dict | None = None, json_body: Any = None,
         data: Any = None, headers: dict | None = None, timeout: float = 60) -> requests.Response:
    """Authorization 을 붙여 호출. 401 이면 토큰을 한 번 갱신해 다시 보낸다."""
    for attempt in range(2):
        token = get_access_token(force_refresh=attempt > 0)
        h = {"Authorization": f"Bearer {token}"}
        if headers:
            h.update(headers)
        try:
            r = requests.request(method, url, params=params, json=json_body, data=data, headers=h, timeout=timeout)
        except requests.RequestException as e:
            raise YoutubeApiError(_safe_net_error(e))
        if r.status_code == 401 and attempt == 0:
            continue
        return r
    return r  # pragma: no cover


# ── 업로드 ──────────────────────────────────────────────────────────────────

def _parse_range(r: requests.Response) -> int:
    """308 응답 Range: bytes=0-N → 다음 offset(N+1). 없으면 0."""
    rng = r.headers.get("Range") or ""
    if rng.startswith("bytes=") and "-" in rng:
        try:
            return int(rng.split("-", 1)[1]) + 1
        except ValueError:
            return 0
    return 0


def start_upload_session(body: dict, parts: list[str], notify_subscribers: bool,
                         size: int, content_type: str = "video/mp4") -> str:
    """resumable 세션을 열고 업로드 주소를 돌려준다(주소는 비밀 취급 — 응답·로그에 넣지 말 것)."""
    r = _api("POST", f"{UPLOAD_BASE}/videos", params={
        "uploadType": "resumable",
        "part": ",".join(parts),
        "notifySubscribers": "true" if notify_subscribers else "false",
    }, json_body=body, headers={
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Length": str(size),
        "X-Upload-Content-Type": content_type,
    })
    if r.status_code != 200 or not r.headers.get("Location"):
        raise _api_error(r, "업로드 시작")
    return r.headers["Location"]


def _query_offset(upload_url: str, size: int) -> tuple[int, Optional[dict]]:
    """세션 진행 상황 조회 → (다음 offset, 완료됐으면 video 리소스)."""
    r = _api("PUT", upload_url, headers={"Content-Length": "0", "Content-Range": f"bytes */{size}"}, timeout=60)
    if r.status_code in (200, 201):
        return size, r.json()
    if r.status_code == 308:
        return _parse_range(r), None
    if r.status_code in (404, 410):
        raise UploadSessionExpired()
    raise _api_error(r, "업로드 상태 확인")


def upload_file(upload_url: str, path: Path, progress: Callable[[int, int], None],
                content_type: str = "video/mp4") -> dict:
    """세션 주소로 파일을 청크 단위로 올린다. 중간에 끊긴 세션이면 서버 위치부터 이어 올린다."""
    size = path.stat().st_size
    offset, done = _query_offset(upload_url, size)
    if done is not None:
        progress(size, size)
        return done
    retries = 0
    with open(path, "rb") as f:
        while True:
            progress(offset, size)
            f.seek(offset)
            chunk = f.read(CHUNK_BYTES)
            end = offset + len(chunk) - 1
            try:
                r = _api("PUT", upload_url, data=chunk, timeout=300, headers={
                    "Content-Type": content_type,
                    "Content-Length": str(len(chunk)),
                    "Content-Range": f"bytes {offset}-{end}/{size}",
                })
            except YoutubeApiError as e:
                if e.status:          # HTTP 오류가 아닌 네트워크 오류만 재시도
                    raise
                r = None
            if r is not None and r.status_code in (200, 201):
                progress(size, size)
                return r.json()
            if r is not None and r.status_code == 308:
                offset = _parse_range(r)
                retries = 0
                continue
            if r is not None and r.status_code in (404, 410):
                raise UploadSessionExpired()
            if r is not None and r.status_code not in _RETRY_STATUS:
                raise _api_error(r, "영상 업로드")
            retries += 1
            if retries > MAX_RETRIES:
                raise YoutubeApiError("영상 업로드가 여러 번 끊겼습니다. 잠시 뒤 다시 시도하면 이어서 올립니다")
            time.sleep(min(60.0, 2 ** retries + secrets.randbelow(1000) / 1000))
            try:
                offset, done = _query_offset(upload_url, size)
            except YoutubeApiError as e:
                if e.status:          # HTTP 오류는 그대로, 네트워크 오류(status 0)는 다음 재시도로
                    raise
                continue
            if done is not None:
                progress(size, size)
                return done


def set_thumbnail(video_id: str, image: Path) -> None:
    ext = image.suffix.lower()
    ctype = "image/png" if ext == ".png" else "image/jpeg"
    if ext not in (".png", ".jpg", ".jpeg"):
        raise YoutubeApiError("썸네일은 PNG·JPEG 만 올릴 수 있습니다")
    if image.stat().st_size > 2 * 1024 * 1024:
        raise YoutubeApiError("썸네일 파일이 2MB 를 넘습니다")
    r = _api("POST", f"{UPLOAD_BASE}/thumbnails/set", params={"videoId": video_id, "uploadType": "media"},
             data=image.read_bytes(), headers={"Content-Type": ctype}, timeout=120)
    if r.status_code >= 400:
        e = _api_error(r, "썸네일 설정")
        if r.status_code == 403 and e.reason in ("forbidden", ""):
            e.message += " — 맞춤 썸네일은 채널 전화 인증(youtube.com/verify)을 마쳐야 쓸 수 있습니다"
        raise e


def insert_caption(video_id: str, sbv: Path, language: str, name: str) -> str:
    boundary = "va-" + secrets.token_hex(12)
    meta = json.dumps({"snippet": {"videoId": video_id, "language": language or "ko",
                                   "name": name or "", "isDraft": False}}, ensure_ascii=False)
    body = (
        f"--{boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{meta}\r\n"
        f"--{boundary}\r\nContent-Type: application/octet-stream\r\n\r\n"
    ).encode("utf-8") + sbv.read_bytes() + f"\r\n--{boundary}--\r\n".encode("ascii")
    r = _api("POST", f"{UPLOAD_BASE}/captions", params={"part": "snippet", "uploadType": "multipart"},
             data=body, headers={"Content-Type": f"multipart/related; boundary={boundary}"}, timeout=120)
    if r.status_code >= 400:
        raise _api_error(r, "자막 업로드")
    return str((r.json() or {}).get("id") or "")


def add_to_playlist(video_id: str, playlist_id: str) -> None:
    r = _api("POST", f"{API_BASE}/playlistItems", params={"part": "snippet"}, json_body={
        "snippet": {"playlistId": playlist_id, "resourceId": {"kind": "youtube#video", "videoId": video_id}},
    })
    if r.status_code >= 400:
        raise _api_error(r, "재생목록 추가")


def list_playlists() -> list[dict]:
    out: list[dict] = []
    page = None
    for _ in range(5):
        params = {"part": "snippet,status", "mine": "true", "maxResults": "50"}
        if page:
            params["pageToken"] = page
        r = _api("GET", f"{API_BASE}/playlists", params=params)
        if r.status_code >= 400:
            raise _api_error(r, "재생목록 조회")
        j = r.json() or {}
        for it in j.get("items") or []:
            out.append({
                "id": it.get("id", ""),
                "title": (it.get("snippet") or {}).get("title", ""),
                "privacy_status": (it.get("status") or {}).get("privacyStatus", ""),
            })
        page = j.get("nextPageToken")
        if not page:
            break
    return out
