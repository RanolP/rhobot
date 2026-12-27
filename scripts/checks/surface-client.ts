// Checks: an app's part that runs in the browser. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { SURFACE_SCRIPT } from "../../src/panel/surface-client.ts";
import { finish } from "../check-light.ts";

let passed = false;
try {
    // The browser's side of it, on a bare stand-in for the DOM. Regression caught: a value set but not sent yet is undone by an
    // older view of the server's, the agent's later value never shows, or the user's own input come back paints over a button.
    {
      type Node = { kids: Node[]; on: Record<string, () => void>; dataset: Record<string, string>; checked?: boolean; value?: string; [k: string]: unknown };
      let painted = 0;
      const node = (): Node => {
        const n: Node = { kids: [], on: {}, dataset: {}, style: {}, scrollTop: 0, appendChild: (k: Node) => n.kids.push(k), addEventListener: (type: string, f: () => void) => { n.on[type] = f; } };
        Object.defineProperty(n, "textContent", { set: (t: string) => { if (t === "") { n.kids = []; painted++; } } });
        return n;
      };
      const sent: { url: string; body: { threadId: string; edits?: unknown; dataModel?: unknown } }[] = [];
      const timers: (() => void)[] = [];
      const body = { dataset: { thread: "here" } };
      const heard: Record<string, (e: unknown) => void> = {};
      const frames: Node[] = [];
      const client = new Function("document", "fetch", "toast", "addEventListener", "setTimeout", "clearTimeout", `${SURFACE_SCRIPT}; return { renderSurface };`)(
        { createElement: node, body, querySelectorAll: () => frames },
        async (url: string, init: { body: string }) => { sent.push({ url, body: JSON.parse(init.body) as (typeof sent)[number]["body"] }); return { ok: true, json: async () => ({ rev: 7 }) }; },
        () => {}, (type: string, f: (e: unknown) => void) => { heard[type] = f; }, (f: () => void) => timers.push(f), () => {},
      ) as { renderSurface: (el: Node) => void };
      const el = node();
      el.dataset["surface"] = "plan";
      const components = [{ id: "root", component: "Column", children: ["done", "pin", "go"] }, { id: "done", component: "CheckBox", label: "x", value: { "@path": "/done" } }, { id: "pin", component: "TextField", variant: "obscured", value: { "@path": "/pin" } }, { id: "go", component: "Button", child: "t", action: { event: { name: "go" } } }, { id: "t", component: "Text", text: "go" }];
      const show = (rev: number | undefined, dataModel: object) => { el.dataset["json"] = JSON.stringify({ rev, components, dataModel }); client.renderSurface(el); };
      const part = (i: number) => el.kids[0]?.kids[i] as Node;
      const box = () => part(0).kids[0] as Node;
      const flushed = () => new Promise((r) => setImmediate(r));
      show(3, { done: false, by: "bus" });
      const pin = part(1).kids[0] as Node;
      pin.value = "1234";
      pin.on["input"]?.();
      box().checked = true;
      box().on["change"]?.();
      show(4, { done: false, by: "train" });
      assert.equal(box().checked, true, "an unsent value was undone");
      body.dataset.thread = "elsewhere";
      timers.at(-1)?.();
      await flushed();
      assert.deepEqual(sent.map((s) => [s.url, s.body.threadId, s.body.edits]), [["/api/ui/edit", "here", [{ path: "/done", value: true }]]]);
      show(6, { done: false, by: "train" });
      assert.equal(box().checked, true, "a view older than the edit undid it");
      const before = painted;
      show(7, { done: true, by: "train" });
      assert.equal(painted, before, "what is on screen already was painted again");
      show(8, { done: false, by: "train" });
      assert.equal(box().checked, false, "the agent's later value does not show");
      box().checked = true;
      box().on["change"]?.();
      part(2).on["click"]?.();
      await flushed();
      assert.deepEqual(sent.slice(1).map((s) => s.url), ["/api/ui/edit", "/api/ui/action"]);
      assert.deepEqual(sent.at(-1)?.body.dataModel, { done: true, by: "train", pin: "1234" });
      assert.ok(!JSON.stringify(sent.filter((s) => s.url === "/api/ui/edit")).includes("1234"), "a password was written down");
      // Html: the agent's page is shut in (no same origin, no network), a value cannot close its script, and only its own frame sets the bound value.
      const page = node();
      page.dataset["surface"] = "roll";
      page.dataset["json"] = JSON.stringify({ rev: 1, components: [{ id: "root", component: "Html", html: "<b>roll</b>", value: { "@path": "/notes" } }], dataModel: { notes: ["</script>"] } });
      client.renderSurface(page);
      const frame = page.kids[0] as Node;
      assert.equal(frame["sandbox"], "allow-scripts allow-downloads");
      const doc = String(frame["srcdoc"]);
      assert.ok(doc.includes("default-src 'none'") && doc.includes("<b>roll</b>") && doc.split("</script>").length === 2, doc);
      frame["contentWindow"] = {};
      frames.push(frame);
      heard["message"]?.({ source: {}, data: { rhobotSet: true, value: ["stranger"] } });
      heard["message"]?.({ source: frame["contentWindow"], data: { rhobotSet: true, value: ["C3"] } });
      timers.at(-1)?.();
      await flushed();
      assert.deepEqual(sent.at(-1)?.body.edits, [{ path: "/notes", value: ["C3"] }]);
    }
  passed = true;
} finally {
  await finish(passed);
}
