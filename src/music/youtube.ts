import { runEgo } from "../browser/ego.ts";
import type { Playlists, Row } from "./playlist.ts";

/**
 * YouTube playlists through the user's logged-in ego lite browser. The page scrolls only a few hundred lines, so the
 * script asks the site's own endpoints from inside the page, signed as the site signs its requests: the cookie is read and
 * used in the page and never reaches this process.
 */
const PAGE = String.raw`
  const find = (o, k, acc = []) => { if (o && typeof o === "object") { if (o[k] !== undefined) acc.push(o[k]); for (const v of Object.values(o)) find(v, k, acc); } return acc; };
  const text = (x) => x?.simpleText ?? x?.runs?.map((r) => r.text).join("") ?? "";
  const call = async (path, body) => {
    const sid = /(?:^|; )(?:SAPISID|__Secure-3PAPISID)=([^;]+)/.exec(document.cookie)?.[1];
    if (!sid || !ytcfg.get("LOGGED_IN")) throw new Error("not logged in to YouTube");
    const t = Math.floor(Date.now() / 1000);
    const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(t + " " + sid + " " + location.origin));
    const hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    const page = ytcfg.get("DELEGATED_SESSION_ID");
    const r = await fetch("/youtubei/v1/" + path + "?prettyPrint=false", {
      method: "POST", credentials: "include",
      headers: { "content-type": "application/json", authorization: "SAPISIDHASH " + t + "_" + hash, "x-origin": location.origin, "x-goog-authuser": String(ytcfg.get("SESSION_INDEX") ?? 0), ...(page ? { "x-goog-pageid": page } : {}) },
      body: JSON.stringify({ context: ytcfg.get("INNERTUBE_CONTEXT"), ...body }),
    });
    if (!r.ok) throw new Error(path + " answered " + r.status);
    return r.json();
  };
  const edit = async (list, actions) => {
    for (let i = 0; i < actions.length; i += 50) {
      const r = await call("browse/edit_playlist", { playlistId: list, actions: actions.slice(i, i + 50) });
      if (r.status !== "STATUS_SUCCEEDED") throw new Error("edit " + i + ": " + r.status);
    }
  };
`;

/** wgYCCAA= also lists private and deleted videos, which the page hides. */
const READ = String.raw`
  const rows = [];
  let body = { browseId: "VL" + arg.list, params: "wgYCCAA%3D" };
  for (;;) {
    const json = await call("browse", body);
    if (body.browseId && !json.contents && !json.header) throw new Error("not a playlist's answer");
    // Below a short list the page also offers suggested videos, in the same shape and behind a token of their own: only the list's own items count.
    const items = find(json, "playlistVideoListRenderer").flatMap((l) => l.contents ?? []).concat(find(json, "appendContinuationItemsAction").flatMap((a) => a.continuationItems ?? []));
    if (items.length === 0 && find(json, "messageRenderer").length === 0) throw new Error("no list in the answer: YouTube changed its format");
    const got = items.flatMap((i) => i.playlistVideoRenderer ?? []);
    for (const r of got) rows.push({ set: r.setVideoId, id: r.videoId, title: text(r.title), channel: text(r.shortBylineText), seconds: Number(r.lengthSeconds ?? 0), playable: r.isPlayable === true });
    const token = items.flatMap((i) => find(i.continuationItemRenderer ?? i.continuationItemViewModel, "continuationCommand"))[0]?.token;
    if (!token) break;
    if (got.length === 0) throw new Error("the list broke off after " + rows.length + " lines");
    body = { continuation: token };
  }
  if (rows.some((r) => !r.set || !r.id)) throw new Error("a line without its id: YouTube changed its format");
  return rows;
`;
const REMOVE = String.raw`await edit(arg.list, arg.sets.map((setVideoId) => ({ action: "ACTION_REMOVE_VIDEO", setVideoId }))); return [];`;
const CREATE = String.raw`
  const made = await call("playlist/create", { title: arg.title, privacyStatus: "PRIVATE", videoIds: arg.ids.slice(0, 50) });
  if (!made.playlistId) throw new Error("no playlist was made");
  await edit(made.playlistId, arg.ids.slice(50).map((addedVideoId) => ({ action: "ACTION_ADD_VIDEO", addedVideoId })));
  return [made.playlistId];
`;

const MARK = "@@rhobot ";

/** Runs code in a YouTube page of a space of its own and returns the list it gives, printed in pieces and counted. */
async function inPage(code: string, arg: unknown, ego: typeof runEgo): Promise<unknown[]> {
  const space = `youtube playlist ${Date.now()}`;
  const script = `
const task = await createTaskSpace(${JSON.stringify(space)});
const page = task.page("p1");
// Its notification prompt would hand the space to the user and stop the script.
const { targetInfo } = await page.cdp("Target.getTargetInfo");
await page.cdp("Browser.setPermission", { permission: { name: "notifications" }, setting: "denied", origin: "https://www.youtube.com", browserContextId: targetInfo.browserContextId });
await page.goto("https://www.youtube.com/feed/playlists");
await page.evaluate((arg) => {
  const run = window.__rhobot = { done: false };
  (async () => { ${PAGE}\n${code} })().then((out) => { run.out = out; }, (e) => { run.error = String(e); }).finally(() => { run.done = true; });
}, ${JSON.stringify(arg)});
await page.waitForFunction(() => window.__rhobot.done, undefined, { timeout: 100000 });
const { error, count } = await page.evaluate(() => ({ error: window.__rhobot.error, count: window.__rhobot.out?.length }));
console.log(${JSON.stringify(MARK)} + JSON.stringify({ error, count }));
for (let i = 0; i < (count ?? 0); i += 500) console.log(${JSON.stringify(MARK)} + JSON.stringify(await page.evaluate((i) => window.__rhobot.out.slice(i, i + 500), i)));
`;
  try {
    const out = await ego(["nodejs"], script);
    const [head, ...pieces] = out.split("\n").filter((l) => l.startsWith(MARK)).map((l) => JSON.parse(l.slice(MARK.length)) as unknown);
    const { error, count } = (head ?? { error: `the browser script stopped: ${out.slice(-800)}` }) as { error?: string; count?: number };
    if (error !== undefined) throw new Error(error);
    const all = (pieces as unknown[][]).flat();
    if (all.length !== count) throw new Error(`read ${all.length} of ${count}`);
    return all;
  } finally {
    await ego(["nodejs"], `const task = await useTaskSpace(${JSON.stringify(space)}); await task.finish({ keep: [] });`).catch((error: unknown) => console.error(`youtube playlist: could not close its browser space: ${error instanceof Error ? error.message : String(error)}`));
  }
}

export const youtubePlaylists = (ego: typeof runEgo = runEgo): Playlists => ({
  read: async (list) => (await inPage(READ, { list }, ego)) as Row[],
  remove: async (list, sets) => { await inPage(REMOVE, { list, sets }, ego); },
  create: async (title, ids) => String((await inPage(CREATE, { title, ids }, ego))[0]),
});
