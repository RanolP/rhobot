import type { DeployCard, Item } from "./log-types.ts";

/** Self-deploy approvals as the page shows them: one card and one question per stack, however many layers wait. Shared by server and page. */

/** A self-deploy approval's text split into a card head ("배포 승인 요청", with its stack height) and the stack log below; undefined for any other message. */
export function deployCard(text: string): DeployCard | undefined {
  const m = /^rhobot self-deploy(?: 스택 (\d+)층[^\n]*)?\n/.exec(text);
  if (m === null) return undefined;
  // "기대: …", "되돌릴 신호: …", "리뷰 등급: …" lines become label/value rows; the layer list (● / ○ lines) stays as text.
  const layers: string[] = [];
  const fields: [string, string][] = [];
  for (const line of text.slice(m[0].length).split("\n")) {
    const f = /^([^\s●○:][^:]{0,15}): (.*)$/.exec(line);
    if (f !== null) fields.push([f[1] as string, f[2] as string]);
    else if (fields.length > 0 && line.trim() !== "") (fields[fields.length - 1] as [string, string])[1] += `\n${line}`;
    else layers.push(line);
  }
  return { head: m[1] === undefined ? "🚀 배포 승인 요청" : `🚀 배포 승인 요청 · 스택 ${m[1]}층`, body: layers.join("\n").trim(), fields };
}

/**
 * A stack's cards become one: the newest card lists the layers below it, so an earlier card for one of those layers (or
 * for the same layer asked again) leaves the log and its details move under the newest.
 */
export function foldDeploys(items: Item[]): Item[] {
  const cards = new Map<string, { id: string; line: string; fields: [string, string][] }>();
  const gone = new Set<string>();
  const out = items.map((item): Item => {
    if (item.kind !== "msg" || item.deploy === undefined) return item;
    const card = item.deploy;
    const below: NonNullable<DeployCard["below"]> = [];
    const body: string[] = [];
    let own: { sha: string; line: string } | undefined;
    for (const line of card.body.split("\n")) {
      const l = /^([●○]) (\w+) .*$/.exec(line);
      const known = l === null ? undefined : cards.get(l[2] as string);
      if (known !== undefined) gone.add(known.id);
      if (l?.[1] === "●") own = { sha: l[2] as string, line: line.slice(2) };
      if (l?.[1] === "○" && known !== undefined) below.push({ line: known.line, fields: known.fields });
      else body.push(line);
    }
    if (own !== undefined) cards.set(own.sha, { id: item.id, line: own.line, fields: card.fields });
    return below.length === 0 ? item : { ...item, deploy: { ...card, body: body.join("\n"), below } };
  });
  return gone.size === 0 ? out : out.filter((item) => !gone.has(item.id));
}

/** A waiting layer. held: its own approval is not the user's now (with the AI reviewer, or already approved and settling). */
export type Layer = { id: string; sha: string; reason: string; stat?: string; held?: "review" | "approved" };
export type Ask = { id: string; threadId?: string; layers?: Layer[] };

/** The open questions as they are shown: a thread's stacked approvals are one entry with the whole stack (bottom layer first), any other question is its own. */
export function groupAsks<R extends Ask>(asks: readonly R[]): { key: string; reqs: R[]; stack?: Layer[] }[] {
  const out: { key: string; reqs: R[]; stack?: Layer[] }[] = [];
  const stacks = new Map<string, { key: string; reqs: R[]; stack?: Layer[] }>();
  // Approvals of one stack share its bottom layer; the highest one names every layer below it.
  for (const r of asks) {
    const bottom = r.layers?.[0]?.id;
    const known = bottom === undefined ? undefined : stacks.get(bottom);
    if (known !== undefined) {
      known.reqs.push(r);
      if ((r.layers?.length ?? 0) > (known.stack?.length ?? 0)) known.stack = r.layers as Layer[];
      continue;
    }
    const entry = { key: r.id, reqs: [r], ...(r.layers === undefined ? {} : { stack: r.layers }) };
    if (bottom !== undefined) stacks.set(bottom, entry);
    out.push(entry);
  }
  // A stack keeps its key while layers come and go; one layer alone is an ordinary question.
  return out.map((e) => ((e.stack?.length ?? 0) > 1 ? { ...e, key: `stack:${e.reqs[0]?.threadId ?? ""}` } : { key: e.key, reqs: e.reqs }));
}
