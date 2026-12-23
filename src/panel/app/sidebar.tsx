import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { debug, debugHref, getJson, href, navigate, on, post, refresh, route } from "./api.ts";
import { type Mine, todoCount } from "./todo.tsx";
import type { Req } from "./thread.tsx";
import { tooltip } from "./tooltip.ts";
import { showWork, WORK_ICON, workOpen } from "./work.tsx";

type Node = { id: string; title?: string; topic?: string; open: boolean; origin: { interface: string }; agent?: string; auto?: boolean; parent?: string; causeType?: string; channel?: true; temp?: true; widget?: string; kind?: "dispatch"; at?: string };
type Row = { node: Node; depth: number };
type Item = { row: Row };
type AmpRow = { id: string; title: string; updated?: string };
/** How many recent external conversations (Amp and Claude together) the sidebar lists; the Amp page has the rest. */
const AMP_ROWS = 8;
type ExtRow = AmpRow & { kind: "amp" | "cc" };

/**
 * The marks of the clouds an external conversation runs on: the agent's own logo with a small cloud (Lucide's) at its
 * bottom right. Claude: its spark (Simple Icons, CC0) in brand orange. Amp: its app icon, the wordmark on the dark green tile.
 */
const AMP_WORDMARK =
  "M236.014 20C260.431 20.0001 280.602 37.4115 280.603 64.7432C280.602 93.5337 260.065 114.166 233.52 114.166C224.158 114.166 215.639 112.422 208.63 108.49C202.886 105.27 198.203 100.605 194.919 94.3379L188.115 141.822L187.946 143.016H174.214L174.448 141.423L191.772 22.4941H205.372L203.937 31.3369C212.143 23.8608 223.2 20.0002 236.014 20ZM47.082 20.1543C56.4435 20.1543 65.0012 21.8991 72.0488 25.8486C77.8222 29.0831 82.5323 33.7713 85.8271 40.085L88.1201 23.6924L88.2861 22.4932H101.863L89.1611 110.633L88.9873 111.826H75.4092L76.7227 102.855C68.5854 110.456 57.3981 114.323 44.5889 114.323C20.1709 114.323 0.000167223 96.9087 0 69.5771C0.000149745 40.7854 20.54 20.1549 47.082 20.1543ZM116.234 110.636L116.061 111.827H102.485L115.351 23.6855L115.521 22.4941H129.083L116.234 110.636ZM140.673 110.636L140.499 111.827H126.924L139.789 23.6855L139.96 22.4941H153.521L140.673 110.636ZM177.958 22.4941L165.108 110.636L164.935 111.827H151.36L164.225 23.6855L164.396 22.4941H177.958ZM48.4854 31.9844C27.8638 31.985 14.0133 48.3799 14.0127 68.9521C14.0127 77.7907 16.8094 86.1771 22.3145 92.334C27.7973 98.4657 36.0631 102.493 47.2402 102.493C67.8534 102.493 81.7122 85.9487 81.7129 65.3682C81.7129 55.4076 78.2493 47.0792 72.4131 41.2441C66.5794 35.4088 58.2871 31.9844 48.4854 31.9844ZM233.362 31.8291C212.749 31.8297 198.89 48.3716 198.89 68.9521C198.89 78.9123 202.356 87.2403 208.189 93.0742C214.023 98.9107 222.315 102.336 232.116 102.336C252.738 102.335 266.589 85.9407 266.59 65.3682C266.59 56.5296 263.795 48.1424 258.29 41.9863C252.807 35.8551 244.542 31.8291 233.362 31.8291Z";
const CLOUD = "M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z";
const CLAUDE_SPARK =
  "m4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z";
const EXT_MARK = { amp: { name: "Amp Cloud" }, cc: { name: "Claude Cloud" } } as const;

function ExtMark(props: { kind: "amp" | "cc" }) {
  return (
    <svg class="platform" viewBox="0 0 24 24" width="15" height="15" role="img" aria-label={EXT_MARK[props.kind].name} style={{ "vertical-align": "-3px", "margin-right": "0.3em", "flex-shrink": "0", overflow: "visible" }}>
      <title>{EXT_MARK[props.kind].name}</title>
      <Show when={props.kind === "cc"} fallback={<><rect x="0.5" y="0.5" width="23" height="23" rx="5" fill="#13261C" /><path d={AMP_WORDMARK} fill="#DFDFC1" transform="translate(2.8 7.4) scale(0.0656)" /></>}>
        <path d={CLAUDE_SPARK} fill="#D97757" />
      </Show>
      {/* The cloud badge at the bottom right, ringed in the sidebar's background so it reads over the mark. */}
      <path d={CLOUD} transform="translate(14.6 15.2) scale(0.42)" style={{ fill: "var(--text)", stroke: "var(--bg)", "stroke-width": "4.5", "paint-order": "stroke", "stroke-linejoin": "round" }} />
    </svg>
  );
}
type Side ={ live: Row[]; ended: Row[]; waiting: Record<string, number>; unread?: Record<string, number>; busy: string[]; main?: string[]; todos?: Req[]; mine?: Mine[] };

/**
 * The chat platform a thread talks on, as its official logo before the title (title attribute names it).
 * Telegram and Discord marks: Simple Icons (CC0) paths in the brands' own colours. The web chat is rhobot's own and has no brand: a globe.
 */
type Platform = { path: string; color: string; name: string; stroke?: boolean; viewBox?: string; parts?: { d: string; color: string }[] };

/** A platform mark's paths: one path in one colour, or a multicolour mark's parts. */
function PlatformPaths(props: { p: Platform | undefined }) {
  return (
    <Show when={props.p?.parts} fallback={<path d={props.p?.path} fill={props.p?.stroke ? "none" : props.p?.color} stroke={props.p?.stroke ? props.p?.color : "none"} stroke-width={props.p?.stroke ? "2" : undefined} stroke-linejoin="round" />}>
      <For each={props.p?.parts ?? []}>{(part) => <path d={part.d} fill={part.color} />}</For>
    </Show>
  );
}

const PLATFORM: Record<string, Platform> = {
  TelegramDM: {
    name: "Telegram",
    color: "#26A5E4",
    // Only the paper plane of the mark (the circle dropped), framed by its own viewBox so it fills the icon box.
    viewBox: "4.4 6.0 13.3 13.3",
    path: "M16.906 7.224c.1-.002.321.023.465.14a.506.506 0 0 1 .171.325c.016.093.036.306.02.472-.18 1.898-.962 6.502-1.36 8.627-.168.9-.499 1.201-.82 1.23-.696.065-1.225-.46-1.9-.902-1.056-.693-1.653-1.124-2.678-1.8-1.185-.78-.417-1.21.258-1.91.177-.184 3.247-2.977 3.307-3.23.007-.032.014-.15-.056-.212s-.174-.041-.249-.024c-.106.024-1.793 1.14-5.061 3.345-.48.33-.913.49-1.302.48-.428-.008-1.252-.241-1.865-.44-.752-.245-1.349-.374-1.297-.789.027-.216.325-.437.893-.663 3.498-1.524 5.83-2.529 6.998-3.014 3.332-1.386 4.025-1.627 4.476-1.635z",
  },
  DiscordDM: {
    name: "Discord",
    color: "#5865F2",
    path: "M20.317 4.3698a19.7913 19.7913 0 00-4.8851-1.5152.0741.0741 0 00-.0785.0371c-.211.3753-.4447.8648-.6083 1.2495-1.8447-.2762-3.68-.2762-5.4868 0-.1636-.3933-.4058-.8742-.6177-1.2495a.077.077 0 00-.0785-.037 19.7363 19.7363 0 00-4.8852 1.515.0699.0699 0 00-.0321.0277C.5334 9.0458-.319 13.5799.0992 18.0578a.0824.0824 0 00.0312.0561c2.0528 1.5076 4.0413 2.4228 5.9929 3.0294a.0777.0777 0 00.0842-.0276c.4616-.6304.8731-1.2952 1.226-1.9942a.076.076 0 00-.0416-.1057c-.6528-.2476-1.2743-.5495-1.8722-.8923a.077.077 0 01-.0076-.1277c.1258-.0943.2517-.1923.3718-.2914a.0743.0743 0 01.0776-.0105c3.9278 1.7933 8.18 1.7933 12.0614 0a.0739.0739 0 01.0785.0095c.1202.099.246.1981.3728.2924a.077.077 0 01-.0066.1276 12.2986 12.2986 0 01-1.873.8914.0766.0766 0 00-.0407.1067c.3604.698.7719 1.3628 1.225 1.9932a.076.076 0 00.0842.0286c1.961-.6067 3.9495-1.5219 6.0023-3.0294a.077.077 0 00.0313-.0552c.5004-5.177-.8382-9.6739-3.5485-13.6604a.061.061 0 00-.0312-.0286zM8.02 15.3312c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9555-2.4189 2.157-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.9555 2.4189-2.1569 2.4189zm7.9748 0c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9554-2.4189 2.1569-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.946 2.4189-2.1568 2.4189Z",
  },
  // Slack left Simple Icons, so its four-colour hash is drawn from parts, each in the brand's own colour.
  Slack: {
    name: "Slack",
    color: "#4A154B",
    path: "",
    parts: [
      { color: "#E01E5A", d: "M5.042 15.165a2.528 2.528 0 0 1-2.52 2.523A2.528 2.528 0 0 1 0 15.165a2.527 2.527 0 0 1 2.522-2.52h2.52v2.52zM6.313 15.165a2.527 2.527 0 0 1 2.521-2.52 2.527 2.527 0 0 1 2.521 2.52v6.313A2.528 2.528 0 0 1 8.834 24a2.528 2.528 0 0 1-2.521-2.522v-6.313z" },
      { color: "#36C5F0", d: "M8.834 5.042a2.528 2.528 0 0 1-2.521-2.52A2.528 2.528 0 0 1 8.834 0a2.528 2.528 0 0 1 2.521 2.522v2.52H8.834zM8.834 6.313a2.528 2.528 0 0 1 2.521 2.521 2.528 2.528 0 0 1-2.521 2.521H2.522A2.528 2.528 0 0 1 0 8.834a2.528 2.528 0 0 1 2.522-2.521h6.312z" },
      { color: "#2EB67D", d: "M18.956 8.834a2.528 2.528 0 0 1 2.522-2.521A2.528 2.528 0 0 1 24 8.834a2.528 2.528 0 0 1-2.522 2.521h-2.522V8.834zM17.688 8.834a2.528 2.528 0 0 1-2.523 2.521 2.527 2.527 0 0 1-2.52-2.521V2.522A2.527 2.527 0 0 1 15.165 0a2.528 2.528 0 0 1 2.523 2.522v6.312z" },
      { color: "#ECB22E", d: "M15.165 18.956a2.528 2.528 0 0 1 2.523 2.522A2.528 2.528 0 0 1 15.165 24a2.527 2.527 0 0 1-2.52-2.522v-2.522h2.52zM15.165 17.688a2.527 2.527 0 0 1-2.52-2.523 2.526 2.526 0 0 1 2.52-2.52h6.313A2.527 2.527 0 0 1 24 15.165a2.528 2.528 0 0 1-2.522 2.523h-6.313z" },
    ],
  },
  // A globe (Lucide's, as one stroked path): the chat that lives on the web.
  WebChat: { name: "웹챗", color: "currentColor", stroke: true, path: "M22 12A10 10 0 1 1 2 12a10 10 0 0 1 20 0ZM12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20M2 12h20" },
};

/**
 * The custom views, each a topic channel's widget. A page whose widget a live channel declared is that channel (listed
 * under 채널, opened as widget beside chat); until one does, it stays a page row here so it is never out of reach.
 */
export const PAGES = [
  { path: "/todo", label: "할 일", widget: "todo" },
  { path: "/scrum", label: "스크럼", widget: "scrum" },
  { path: "/bookmarks", label: "Inbox", widget: "bookmarks" },
  { path: "/notes", label: "노트", widget: "notes" },
  { path: "/news", label: "What's New", widget: "news" },
  { path: "/storybook", label: "Storybook", widget: "storybook" },
];

// The sidebar's list lives at module level: the router reads from it which channel declared a widget.
const [data, setData] = createSignal<Side>({ live: [], ended: [], waiting: {}, busy: [] });
/** The live channel that declared this widget as its own (the newest, when several did). */
/** A channel is named by its fixed topic (the title it was split off with, else its widget's page); the conversation's own title goes under it. */
const channelName = (n: Node): string => n.topic ?? PAGES.find((p) => p.widget === n.widget)?.label ?? n.title ?? n.id;

export const channelOf =(widget: string): string | undefined =>
  data().live.filter((r) => r.node.open && r.node.widget === widget).sort((a, b) => (b.node.at ?? "").localeCompare(a.node.at ?? ""))[0]?.node.id;
/** How many of rhobot's messages in this thread are unread; undefined when none. */
const unread = (id: string | undefined): number | undefined => (id === undefined ? undefined : data().unread?.[id]);
/** The widget a thread declared, undefined when it has none or the list has not arrived. */
export const widgetOf = (id: string): string | undefined => data().live.find((r) => r.node.id === id)?.node.widget;

/** Status and Settings are tools, not places the user works in: icon buttons at the sidebar's foot (Lucide activity and settings, stroked). */
const FOOT = [
  { path: "/status", label: "Status", d: ["M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2"] },
  {
    path: "/settings",
    label: "Settings",
    d: [
      "M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z",
      "M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0z",
    ],
  },
];

/** The thread list: lives for the whole app, so its scroll, folds and the ended section survive every view change. */
export function Sidebar() {
  const [archived, setArchived] = createSignal<Set<string>>(new Set());
  const [amp, setAmp] = createSignal<AmpRow[]>([]);
  const [cc, setCc] = createSignal<AmpRow[]>([]);
  // The server pushes the list when it changes; refresh() (after an archive) reads it at once.
  onSettled(() => {
    const stopPush = on("sidebar", (d) => setData(d as Side));
    const read = async () => {
      const d = await getJson<Side>("/api/sidebar");
      if (d) setData(d);
    };
    addEventListener("rhobot:refresh", read);
    // Amp threads live outside rhobot: read once when the panel opens and again when the window comes back into focus (no polling).
    const readAmp = async () => {
      const [d, c] = await Promise.all([getJson<{ threads: AmpRow[] }>("/api/amp/threads"), getJson<{ threads: AmpRow[] }>("/api/cc/sessions")]);
      if (d) setAmp(d.threads);
      if (c) setCc(c.threads);
    };
    void readAmp();
    addEventListener("focus", readAmp);
    return () => {
      stopPush();
      removeEventListener("rhobot:refresh", read);
      removeEventListener("focus", readAmp);
    };
  });
  const current = createMemo(() => /^\/threads\/(.+)$/.exec(route())?.[1]);
  const external = createMemo<ExtRow[]>(() =>
    [...amp().map((t) => ({ ...t, kind: "amp" as const })), ...cc().map((t) => ({ ...t, kind: "cc" as const }))]
      .sort((a, b) => (b.updated ?? "").localeCompare(a.updated ?? ""))
      .slice(0, AMP_ROWS),
  );
  // Optimistic archive: the row leaves the live list on click; a failure puts it back.
  const archive = async (id: string, _name: string) => {
    setArchived((s) => new Set(s).add(id));
    if (current() === id) navigate("/");
    const res = await post("/api/threads/close", { id });
    if (!res.ok) {
      setArchived((s) => { const n = new Set(s); n.delete(id); return n; });
      return void toast(await res.text());
    }
    const { result } = (await res.json()) as { result?: string };
    if (result === "after-turn") toast(`Thread ${id} is mid-turn; it is archived when the turn finishes.`, "ok");
    refresh();
  };
  // An archived row shows as ended at once (dimmed, no ×) until the server's list catches up.
  const row = (r: () => Row) => <ThreadRow row={archived().has(r().node.id) && r().node.open ? { ...r(), node: { ...r().node, open: false } } : r()}current={r().node.id === current()} busy={data().busy.includes(r().node.id)} waiting={data().waiting[r().node.id]} onArchive={archive} />;
  // Live threads by what they ask of the user (Amp's sidebar: what needs you, then what runs, then the rest).
  // Ended dispatches are not listed as a group: the server keeps only those that ended a short while ago, shown inline.
  const sections = createMemo(() => {
    const d = data();
    const groups: Row[][] = [];
    for (const r of d.live) {
      if (r.depth === 0 || groups.length === 0) groups.push([r]);
      else groups[groups.length - 1]!.push(r);
    }
    const main: Item[] = [], need: Item[] = [], running: Item[] = [], rest: Item[] = [];
    for (const g of groups) {
      const items: Item[] = g.map((r) => ({ row: r }));
      const head = g[0]!.node.id;
      // The main conversations (one per chat platform, Claude Duet's one ongoing thread) stay pinned on top whatever they are doing.
      if (d.main?.includes(head)) main.push(...items);
      else if (g.some((r) => d.waiting[r.node.id])) need.push(...items);
      else if (g.some((r) => d.busy.includes(r.node.id))) running.push(...items);
      else rest.push(...items);
    }
    // Outside debug mode the user talks only in the main conversations; the short-lived threads behind them are debug views.
    return [
      { label: "💬 메인 대화", items: main },
      ...(debug()
        ? [
            { label: "답 기다림", items: need },
            { label: "작업 중", items: running },
            { label: "열린 스레드", items: rest },
          ]
        : []),
    ].filter((s) => s.items.length > 0);
  });
  // The web main conversation, where "+ New chat" leads outside debug mode (the chat page starts it while there is none).
  const webMain = createMemo(() => data().live.find((r) => r.depth === 0 && data().main?.includes(r.node.id) && r.node.origin.interface === "WebChat")?.node.id);
  // The other platforms' main conversations (Telegram, Discord, Slack), each shown as its platform, not as a thread.
  const channels = createMemo(() => data().live.filter((r) => r.depth === 0 && data().main?.includes(r.node.id) && r.node.origin.interface !== "WebChat"));
  // Topic channels (Claude Duet's channels): only threads opened as a standing channel (split_thread channel: true).
  // A carved-out job or a question that opened its own thread is not a channel, even when it hangs under the main conversation. Latest activity first.
  const topics = createMemo(() =>
    data()
      .live.filter((r) => r.node.channel === true && !archived().has(r.node.id))
      .sort((a, b) => (b.node.at ?? "").localeCompare(a.node.at ?? "")),
  );
  // Temporary topics: split-off threads that are not standing channels and Slack mentions' threads (ended ones too: they end once answered), under the chat they came from. The server drops the mark after 72 quiet hours, an hour after the end for an ended one (dimmed).
  const tempRows = (iface: string) => (
    <For each={[...data().live, ...data().ended].filter((r) => r.node.temp === true && r.node.origin.interface === iface && !archived().has(r.node.id)).sort((a, b) => (b.node.at ?? "").localeCompare(a.node.at ?? ""))} keyed={(r: Row) => r.node.id}>
      {(r) => (
        <li style={{ "padding-left": "0.9rem" }}>
          <span class="twig">└</span>
          <a href={href(`/threads/${encodeURIComponent(r().node.id)}`)} class={{ ended: !r().node.open, current: current() === r().node.id, "has-unread": unread(r().node.id) !== undefined }} aria-current={current() === r().node.id ? "page" : undefined} title={`${channelName(r().node)} · ${r().node.open ? "임시 토픽(72시간 조용하면 목록에서 감춰진다)" : "끝난 스레드(1시간 조용하면 목록에서 감춰진다)"}`}>
            <span class="tt">
              <Marks busy={data().busy.includes(r().node.id)} waiting={data().waiting[r().node.id]} unread={unread(r().node.id)} />
              {channelName(r().node)}
            </span>
          </a>
          <Show when={r().node.open}>
            <button type="button" title="이 토픽을 닫는다(기록은 남고 다시 쓰면 열림)" aria-label={`Archive topic ${channelName(r().node)}`} onClick={() => archive(r().node.id, channelName(r().node))}>
              ×
            </button>
          </Show>
        </li>
      )}
    </For>
  );
  return (
    <nav id="side">
      {/* The pages are sidebar rows like the conversations below (one column, one hit area, the badge at the row's right end), not a wrapping row of tabs. */}
      <ul class="tree pages">
        {/* Not a page: it opens beside whatever is on screen. The dot says something is running to watch. */}
        <li>
          <a href="#work" role="button" aria-pressed={workOpen() ? "true" : "false"} class={{ current: workOpen() }} onClick={(e) => { e.preventDefault(); showWork(!workOpen()); }}>
            <span class="tt">
              <Marks busy={data().busy.length > 0} waiting={undefined} />
              <svg class="platform" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style={{ "vertical-align": "-2px", "margin-right": "0.3em" }}>
                <For each={WORK_ICON}>{(d) => <path d={d} />}</For>
              </svg>
              작업 화면
            </span>
          </a>
        </li>
        {/* 할 일 is its own page (a dashboard); the row carries how many ask for the user now. */}
        <For each={PAGES.filter((p) => channelOf(p.widget) === undefined)}>
          {(p) => (
            <li>
              <a href={href(p.path)} class={{ current: route() === p.path }} aria-current={route() === p.path ? "page" : undefined}>
                <span class="tt">
                  <Show when={p.path === "/todo" && todoCount(data()) > 0}>
                    <span class="marks">
                      <span class="badge">{todoCount(data())}</span>
                    </span>
                  </Show>
                  {p.label}
                </span>
              </a>
            </li>
          )}
        </For>
        <li>
          <Show when={!debug()} fallback={<span class="meta debug" title="이 탭은 모든 스레드(이벤트·파견·끝난 것)를 보고, + New chat이 새 스레드를 연다">🛠 디버그 탭</span>}>
            <a class="debug" href={debugHref()} target="_blank" rel="noopener" title="모든 스레드(이벤트·파견·끝난 것)를 보는 디버그 화면을 새 탭으로 연다">
              <span class="tt">디버그로 열기 ↗</span>
            </a>
          </Show>
        </li>
      </ul>
      {/* Outside debug mode there are no threads, only the conversations: one row per chat platform, like a messenger's chat list. */}
      <Show when={!debug()}>
        <ul class="tree channels">
          <li>
            <a href={href(webMain() === undefined ? "/" : `/threads/${encodeURIComponent(webMain()!)}`)} class={{ current: webMain() === undefined ? route() === "/" : current() === webMain(), "has-unread": unread(webMain()) !== undefined }}>
              <ChannelName iface="WebChat" unread={unread(webMain())} busy={webMain() !== undefined && data().busy.includes(webMain()!)} waiting={webMain() === undefined ? undefined : data().waiting[webMain()!]} />
            </a>
          </li>
          {tempRows("WebChat")}
          <For each={channels()} keyed={(r: Row) => r.node.id}>
            {(r) => (
              <>
                <li>
                  <a href={href(`/threads/${encodeURIComponent(r().node.id)}`)} class={{ current: current() === r().node.id }} title={r().node.title ?? r().node.id}>
                    <ChannelName iface={r().node.origin.interface} busy={data().busy.includes(r().node.id)} waiting={data().waiting[r().node.id]} />
                  </a>
                </li>
                {tempRows(r().node.origin.interface)}
              </>
            )}
          </For>
        </ul>
        <Show when={topics().length > 0}>
          <p class="side-section">채널</p>
          <ul class="tree channels topics">
            <For each={topics()} keyed={(r: Row) => r.node.id}>
              {(r) => (
                <li>
                  <a href={href(`/threads/${encodeURIComponent(r().node.id)}`)} class={{ current: current() === r().node.id, "has-unread": unread(r().node.id) !== undefined }} aria-current={current() === r().node.id ? "page" : undefined} title={`${r().node.title ?? r().node.id} · ${PLATFORM[r().node.origin.interface]?.name ?? r().node.origin.interface}에서 열림`}>
                    <span class="tt">
                      <Marks busy={data().busy.includes(r().node.id)} waiting={data().waiting[r().node.id]} unread={unread(r().node.id)} />
                      <span class="hash" aria-hidden="true"># </span>
                      {channelName(r().node)}
                    </span>
                    <Show when={r().node.title !== undefined && r().node.title !== channelName(r().node)}>
                      <span class="tt sub">{r().node.title}</span>
                    </Show>
                    <Show when={ago(r().node.at)}>
                      {" "}
                      <span class="meta">{ago(r().node.at)}</span>
                    </Show>
                  </a>
                  <button type="button" title="이 채널을 닫는다(기록은 남고 다시 쓰면 열림)" aria-label={`Archive channel ${r().node.title ?? r().node.id}`} onClick={() => archive(r().node.id, r().node.title ?? r().node.id)}>
                    ×
                  </button>
                </li>
              )}
            </For>
          </ul>
        </Show>
        {/* Conversations of agents outside rhobot (Amp threads, Claude Code cloud sessions) as one list, newest first; each row's mark says whose cloud it runs on. Opening one draws it here. */}
        <Show when={external().length > 0}>
          <p class="side-section">External</p>
          <ul class="tree channels topics amp">
            <For each={external()} keyed={(t: ExtRow) => `${t.kind}:${t.id}`}>
              {(t) => (
                <li>
                  <a href={href(`/${t().kind}/${encodeURIComponent(t().id)}`)} class={{ current: route() === `/${t().kind}/${t().id}` }} aria-current={route() === `/${t().kind}/${t().id}` ? "page" : undefined} title={`${t().title} · ${EXT_MARK[t().kind].name}`}>
                    <span class="tt">
                      <ExtMark kind={t().kind} />
                      {t().title}
                    </span>
                    <Show when={ago(t().updated)}>
                      {" "}
                      <span class="meta">{ago(t().updated)}</span>
                    </Show>
                  </a>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </Show>
      <Show when={debug()}>
        <ul class="tree">
          <li>
            <a href={href("/")} class={{ current: route() === "/" }}>+ New chat</a>
          </li>
        </ul>
      </Show>
      <For each={debug() ? sections() : []} keyed={(s: { label: string }) => s.label}>
        {(s) => (
          <>
            <Show when={sections().length > 1 || s().items === sections()[0]?.items && (data().main ?? []).length > 0}>
              <p class="side-section">{s().label}</p>
            </Show>
            <ul class="tree">
              <For each={s().items} keyed={(i: Item) => i.row.node.id}>
                {(i) => row(() => i().row)}
              </For>
            </ul>
          </>
        )}
      </For>
      <details hidden={!debug()}>
        <summary>끝난 스레드</summary>
        <Show when={data().ended.length > 0} fallback={<p class="meta">None.</p>}>
          <ul class="tree">
            <For each={data().ended} keyed={(r: Row) => r.node.id}>{row}</For>
          </ul>
        </Show>
      </details>
      <div class="side-foot">
        <For each={FOOT}>
          {(f) => (
            <a href={href(f.path)} class={{ icon: true, current: route() === f.path }} aria-current={route() === f.path ? "page" : undefined} aria-label={f.label} ref={tooltip(f.label)}>
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <For each={f.d}>{(d) => <path d={d} />}</For>
              </svg>
            </a>
          )}
        </For>
      </div>
    </nav>
  );
}

/** How long ago a channel last moved, in a few characters (방금, 12분, 3시간, 5일); nothing when unknown. */
function ago(at: string | undefined): string {
  const t = at === undefined || at === "" ? NaN : Date.parse(at);
  if (Number.isNaN(t)) return "";
  const m = Math.max(0, Math.floor((Date.now() - t) / 60_000));
  return m < 1 ? "방금" : m < 60 ? `${m}분` : m < 1440 ? `${Math.floor(m / 60)}시간` : `${Math.floor(m / 1440)}일`;
}

/** A conversation in the channel list: the platform's mark and name, with what it asks of the user. */
const CHANNEL_LABEL: Record<string, string> = { WebChat: "웹", TelegramDM: "텔레그램", DiscordDM: "디스코드", Slack: "슬랙" };
function ChannelName(props: { iface: string; busy: boolean; waiting: number | undefined; unread?: number | undefined }) {
  const p = () => PLATFORM[props.iface];
  return (
    <span class="tt">
      <Marks busy={props.busy} waiting={props.waiting} unread={props.unread} />
      <Show when={p()} fallback={<>💬 </>}>
        <svg class="platform" viewBox={p()?.viewBox ?? "0 0 24 24"} width="13" height="13" role="img" aria-label={p()?.name} style={{ "vertical-align": "-2px", "margin-right": "0.3em", "flex-shrink": "0" }}>
          <PlatformPaths p={p()} />
        </svg>
      </Show>
      {CHANNEL_LABEL[props.iface] ?? props.iface}
    </span>
  );
}

/** The working dot and the waiting count, floated to the row's right end (first in the DOM so the title ellipsizes before them). */
function Marks(props: { busy: boolean; waiting: number | undefined; unread?: number | undefined }) {
  return (
    <Show when={props.busy || props.waiting || props.unread}>
      <span class="marks">
        <Show when={props.busy}>
          <span class="busy dot" title="thinking..." />
        </Show>
        <Show when={props.unread}>
          <span class="unread" title={`안 읽은 메시지 ${props.unread}개`}>{props.unread}</span>
        </Show>
        <Show when={props.waiting}>
          <span class="badge" title={`답 대기 ${props.waiting}건`}>{props.waiting}</span>
        </Show>
      </span>
    </Show>
  );
}

/** Threads the user started by writing: their cause says nothing the title does not. */
const USER_CAUSES = new Set(["webchat.message", "telegram.message", "user.input", "user.decision", "ui.action"]);

function ThreadRow(props: { row: Row; current: boolean; busy: boolean; waiting: number | undefined; onArchive: (id: string, name: string) => void }) {
  const n = () => props.row.node;
  // Machine metadata (cause type, agent) goes to the tooltip; the second line only says what a person would want to know: an event opened it, or it ended.
  const tip = () => `${n().id} · ${n().causeType ?? n().origin.interface}${n().agent === undefined ? "" : ` · ${n().agent}`}${n().parent === undefined ? "" : ` · ${n().parent}에서 열림`}`;
  // A dispatch (파견) is a fork working for its parent: it says so, and ends by itself (no archive button).
  const dispatch = () => n().kind === "dispatch";
  const platform = () => PLATFORM[n().origin.interface];
  const meta = () => (dispatch() ? (n().open ? "파견 중" : "파견 · 끝남") : [n().causeType !== undefined && !USER_CAUSES.has(n().causeType as string) ? n().causeType : "", n().open ? "" : "끝남"].filter(Boolean).join(" · "));
  return (
    <li style={props.row.depth === 0 ? undefined : { "padding-left": `${(props.row.depth * 0.9).toFixed(1)}rem` }}>
      <Show when={props.row.depth > 0}>
        <span class="twig">└</span>
      </Show>
      <a href={href(`/threads/${encodeURIComponent(n().id)}`)} class={{ ended: !n().open, current: props.current }} aria-current={props.current ? "page" : undefined} title={tip()}>
        <span class="tt">
          <Marks busy={props.busy} waiting={props.waiting} />
          <Show when={dispatch()}>🚩 </Show>
          <Show when={platform()}>
            <svg class="platform" viewBox={platform()?.viewBox ?? "0 0 24 24"} width="13" height="13" role="img" aria-label={platform()?.name} style={{ "vertical-align": "-2px", "margin-right": "0.3em", "flex-shrink": "0" }}>
              <title>{platform()?.name}</title>
              <PlatformPaths p={platform()} />
            </svg>
          </Show>
          {n().title ?? n().id}
        </span>
        <Show when={meta()}>
          {" "}
          <span class="meta">{meta()}</span>
        </Show>
      </a>
      <Show when={n().open && !dispatch()}>
        <button type="button" title="Archive (end) this thread" aria-label={`Archive thread ${n().id}`} onClick={() => props.onArchive(n().id, n().title ?? n().id)}>
          ×
        </button>
      </Show>
    </li>
  );
}
