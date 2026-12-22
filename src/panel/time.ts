/** Time as the panel writes it, shared by the server and the page. */

/** A KST wall-clock time ("2026-12-14 10:00:00"); empty when unknown. */
export const kst = (iso: string | undefined): string => (iso === undefined ? "" : new Date(iso).toLocaleString("sv-SE", { timeZone: "Asia/Seoul" }));

/** How long ago, in the coarsest unit that fits; empty when unknown. */
export function ago(at: string | undefined): string {
  const t = at === undefined ? NaN : Date.parse(at);
  if (Number.isNaN(t)) return "";
  const m = Math.max(0, Math.floor((Date.now() - t) / 60_000));
  return m < 1 ? "방금" : m < 60 ? `${m}분 전` : m < 1440 ? `${Math.floor(m / 60)}시간 전` : `${Math.floor(m / 1440)}일 전`;
}
