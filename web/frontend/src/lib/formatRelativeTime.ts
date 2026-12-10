/**
 * #435 — 홈 카드용 상대 시각 표기.
 *
 *   오늘      → "오늘 01:12"
 *   어제      → "어제"
 *   2~6일 전  → "3일 전"
 *   그 이전   → "11/20" (올해) / "2025/11/20" (다른 해)
 *
 * 날짜 차이는 시각이 아니라 로컬 달력 날짜 기준으로 센다(어제 23시 → 오늘 1시 = "어제").
 * 잘못된 값이면 빈 문자열. 미래 시각(기기 시계 차이)은 같은 날이면 "오늘 HH:MM", 아니면 날짜로 표기.
 */
export function formatRelativeTime(iso: string | undefined | null, now: Date = new Date()): string {
  if (!iso) return "";
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return "";

  const startOf = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const dayDiff = Math.round((startOf(now) - startOf(t)) / 86_400_000);
  const pad = (n: number) => String(n).padStart(2, "0");

  if (dayDiff === 0) return `오늘 ${pad(t.getHours())}:${pad(t.getMinutes())}`;
  if (dayDiff === 1) return "어제";
  if (dayDiff >= 2 && dayDiff <= 6) return `${dayDiff}일 전`;
  const md = `${t.getMonth() + 1}/${t.getDate()}`;
  return t.getFullYear() === now.getFullYear() ? md : `${t.getFullYear()}/${md}`;
}

/** 툴팁용 전체 일시(기존 카드 표기와 같은 형식). 잘못된 값이면 빈 문자열. */
export function formatFullDateTime(iso: string | undefined | null): string {
  if (!iso) return "";
  const t = new Date(iso);
  return Number.isNaN(t.getTime()) ? "" : t.toLocaleString("ko-KR");
}
