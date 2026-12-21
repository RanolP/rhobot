import { createSignal, onSettled } from "solid-js";
import { every, getJson, post } from "./api.ts";
import { GitCard } from "./git.tsx";

/** Each page's last drawn content, so coming back paints it at once (like a thread's view) while the fresh one loads. */
const pages = new Map<string, { title: string; html: string }>();
/** Older Amp items added per "더 보기" (the server's AMP_PAGE). */
const AMP_PAGE = 30;

/** Status, Settings or Journal: the server draws the content; the view polls it and runs its buttons. */
export function InfoView(props: { page: string }) {
  const cached = pages.get(props.page);
  const [title, setTitle] = createSignal(cached?.title ?? "");
  let main!: HTMLElement;
  let last = "";
  let gone = false;
  // The Git card is the app's own (it fetches on demand, not on every poll): made once, and moved back into the server's
  // #git-slot after each repaint, so an open diff or a push's output survives the Status page's polling.
  const git = props.page === "status" ? ((<div class="git-host"><GitCard /></div>) as HTMLElement) : undefined;
  const load = async () => {
    // A select being picked would close under a repaint, and text being typed would be lost.
    if (main.contains(document.activeElement) && ["SELECT", "INPUT", "TEXTAREA"].includes(document.activeElement?.tagName ?? "")) return;
    // A message half-written in the Amp composer survives a repaint even when the box lost focus: it is carried over.
    const v = await getJson<{ title: string; html: string }>(`/api/page/${props.page}${ampShow > 0 ? `?n=${ampShow}` : ""}`);
    if (!v || gone) return;
    if (main.contains(document.activeElement) && document.activeElement?.tagName === "TEXTAREA") return;
    const draft = main.querySelector<HTMLTextAreaElement>("[data-amp-text]")?.value ?? "";
    pages.set(props.page, v);
    paint(v);
    const box = main.querySelector<HTMLTextAreaElement>("[data-amp-text]");
    if (box && draft !== "" && box.value === "") box.value = draft;
  };
  // An Amp thread reads like a chat: it opens at the bottom, stays there while new turns arrive if you were there,
  // and keeps your place when older turns are loaded on top.
  const amp = props.page.startsWith("amp/");
  let ampShow = 0;
  let painted = false;
  const paint = (v: { title: string; html: string }) => {
    setTitle(v.title);
    document.title = `${v.title} · rhobot`;
    if (v.html !== last) {
      const fromBottom = main.scrollHeight - main.scrollTop;
      const atBottom = fromBottom - main.clientHeight < 80;
      last = v.html;
      main.innerHTML = v.html;
      for (const s of main.querySelectorAll(".surface")) renderSurface(s);
      if (git) main.querySelector("#git-slot")?.append(git);
      if (amp) main.scrollTop = !painted || atBottom ? main.scrollHeight : main.scrollHeight - fromBottom;
      if (v.html !== "") painted = true;
    }
  };
  onSettled(() => {
    delete document.body.dataset.thread;
    if (cached) paint(cached);
    main.dataset.schedView = localStorage.getItem("rhobot.schedView") ?? "list";
    const stop = every(5000, load);
    return () => {
      gone = true;
      stop();
    };
  });
  const again = () => {
    last = "";
    void load();
  };

  const act = async (button: HTMLButtonElement) => {
    const a = button.dataset.act ?? "";
    if (a === "jira-login" || a === "jira-site") {
      const site = a === "jira-site";
      button.disabled = true;
      const res = await post(site ? "/api/jira/site" : "/api/jira/login", site ? { siteId: main.querySelector<HTMLSelectElement>("[data-jira-site]")?.value } : { force: button.dataset.force === "true" });
      if (!res.ok) toast(await res.text());
      return again();
    }
    if (a === "deploy-approve" || a === "deploy-discard") {
      const approve = a === "deploy-approve";
      const item = button.closest<HTMLElement>(".item");
      const id = item?.dataset.id ?? "";
      // Optimistic: the item shows its new state at once; a failure reloads the real state and says why.
      item?.classList.add("settled");
      for (const b of item?.querySelectorAll("button") ?? []) b.disabled = true;
      button.textContent = approve ? "Deploying…" : "Discarded";
      const res = await post("/api/deploy/decide", { id, approve });
      if (!res.ok) toast(await res.text());
      return again();
    }
    if (a === "mcp-login") {
      button.disabled = true;
      const res = await post("/api/mcp/login", { server: button.dataset.server });
      if (!res.ok) toast(await res.text());
      return again();
    }
    if (a === "gemini-app-login" || a === "gemini-app-complete") {
      button.disabled = true;
      const res = a === "gemini-app-login"
        ? await post("/api/gemini-app/login", { acceptTerms: main.querySelector<HTMLInputElement>("[data-gemini-app-terms]")?.checked === true })
        : await post("/api/gemini-app/complete", { url: main.querySelector<HTMLInputElement>("[data-gemini-app-redirect]")?.value ?? "" });
      if (!res.ok) toast(await res.text());
      return again();
    }
    if (a === "amp-send") {
      const box = main.querySelector<HTMLTextAreaElement>("[data-amp-text]");
      const text = box?.value.trim() ?? "";
      if (!box || text === "") return;
      button.disabled = true;
      box.disabled = true;
      const res = await post("/api/amp/send", { id: button.dataset.id, text });
      box.disabled = false;
      button.disabled = false;
      if (!res.ok) return toast(await res.text());
      box.value = "";
      return again();
    }
    if (a === "amp-more") {
      button.disabled = true;
      ampShow = main.querySelectorAll(".amp-thread > .msg, .amp-thread > .calls-fold").length + AMP_PAGE;
      return again();
    }
    if (a === "sched-view") {
      // Pure view switch: CSS shows the matching Schedules view; remembered across visits.
      const view = button.dataset.view ?? "list";
      main.dataset.schedView = view;
      localStorage.setItem("rhobot.schedView", view);
      return;
    }
    if (a === "drop-all") {
      const items = [...main.querySelectorAll<HTMLElement>("#inbox .item")];
      button.disabled = true;
      for (const el of items) el.remove();
      const fails = (await Promise.all(items.map((el) => post("/api/inbox/drop", { id: el.dataset.id })))).filter((r) => !r.ok);
      if (fails[0]) toast(await fails[0].text());
      return again();
    }
    const item = button.closest<HTMLElement>(".item");
    if (!item) return;
    const id = item.dataset.id;
    const body = a === "drop" ? { id } : a === "send-new" ? { id, newThread: true } : { id, threadId: item.querySelector("select")?.value };
    item.remove();
    const res = await post(a === "drop" ? "/api/inbox/drop" : "/api/inbox/send", body);
    if (!res.ok) toast(await res.text());
    again();
  };

  return (
    <div class="chat">
      <header>
        <h1>{title()}</h1>
      </header>
      <main
        id="content"
        ref={main}
        onClick={(e) => {
          const button = (e.target as Element).closest<HTMLButtonElement>("button[data-act]");
          if (button) void act(button);
        }}
        onKeyDown={(e) => {
          if (e.key !== "Enter" || !(e.metaKey || e.ctrlKey) || !(e.target as Element).matches("[data-amp-text]")) return;
          e.preventDefault();
          const b = main.querySelector<HTMLButtonElement>('button[data-act="amp-send"]');
          if (b) void act(b);
        }}
      />
    </div>
  );
}
