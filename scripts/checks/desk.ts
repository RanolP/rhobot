// Checks: where the canvas puts its windows, and what stays in sight. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { columnsFault, WIN_IDS, WORK_APPS } from "../../src/panel/window-list.ts";
import { finish } from "../check-light.ts";

let passed = false;
try {
        // Each desk is kept apart, as the user left it; one never touched is not written, and the oldest give way.
        const { readDesks, writeDesk } = await import("../../src/panel/desk.ts");
        const cam = { x: 5, y: 6, k: 0.5 };
        let kept = writeDesk(writeDesk(null, "t1", { spots: { editor: { x: 1, y: 2 } } }), "t2", { spots: {}, cam });
        assert.deepEqual(readDesks(kept), [["t1", { spots: { editor: { x: 1, y: 2 } } }], ["t2", { spots: {}, cam }]]);
        kept = writeDesk(kept, "t2", { spots: {} });
        assert.deepEqual(readDesks(kept).map(([id]) => id), ["t1"]);
        for (let i = 0; i < 100; i++) kept = writeDesk(kept, `n${i}`, { spots: {}, cam });
        assert.deepEqual([readDesks(kept).length, readDesks(kept)[0]?.[0]], [100, "n0"]);
        // The chat is a window of the canvas, in sight together with the window in use.
        const { center, chatInSight, reveal, revealBoth, revealChat, stretch, windowHome } = await import("../../src/panel/desk.ts");
        // The second is what a low screen leaves above the form at its foot: the chat still fits in it whole.
        for (const pane of [{ w: 760, h: 700 }, { w: 1000, h: 480 }, { w: 1000, h: 600 }, { w: 1240, h: 724 }, { w: 2200, h: 1300 }]) {
          const [ed, chat] = (["editor", "chat"] as const).map((a) => windowHome(a, pane, [], ["editor"]));
          assert.ok(ed && chat);
          const cam = revealBoth(center(ed, pane), chat, ed, pane);
          assert.ok(chatInSight(chat, cam, pane) && (ed.x + ed.w) * cam.k + cam.x <= pane.w && ed.x + cam.x >= 0, JSON.stringify({ pane, ed, cam }));
          assert.equal(revealBoth(cam, chat, ed, pane), cam);
          // One the user put where it does not fit beside it: the last named wins, and asked again the camera stays put. (The widest pane holds even this.)
          if (pane.w > 2000) continue;
          const far = { ...ed, x: ed.x - ed.w - 60 };
          const talking = revealBoth(center(ed, pane), far, chat, pane);
          assert.ok(chatInSight(chat, talking, pane) && revealBoth(talking, far, chat, pane) === talking, JSON.stringify(talking));
          const watching = revealBoth(talking, chat, far, pane);
          assert.ok(!chatInSight(chat, watching, pane) && reveal(watching, far, pane) === watching && revealBoth(watching, chat, far, pane) === watching, JSON.stringify(watching));
        }
        // The panel's screens are windows too: each stands clear of the chat, of the others and of the tools' windows, and is read with the chat beside it.
        const pages = ["bookmarks", "notes"] as const;
        for (const pane of [{ w: 1000, h: 480 }, { w: 1240, h: 724 }, { w: 2200, h: 1300 }]) {
          const apps = WORK_APPS;
          const [first, second, chat, ...tools] = ([...pages, "chat", ...apps] as const).map((a) => windowHome(a, pane, pages, apps));
          assert.ok(first && second && chat);
          const row = [chat, first, second];
          row.forEach((r, i) => assert.ok(i === 0 || (row[i - 1]?.x ?? 0) + (row[i - 1]?.w ?? 0) < r.x, "screens stand in a row"));
          for (const t of tools) assert.ok(row.every((r) => t.x + t.w <= r.x || t.x >= r.x + r.w), JSON.stringify({ pane, t }));
          const cam = revealBoth(center(first, pane), chat, first, pane);
          assert.ok(chatInSight(chat, cam, pane) && reveal(cam, first, pane) === cam, JSON.stringify({ pane, first, cam }));
        }
        const phone = { w: 390, h: 640 };
        {
          // rhobot's own layout: its columns stand clear of each other around a chat that stays put, and the rest makes way.
          const { windowPlace } = await import("../../src/panel/desk.ts");
          const columns = [{ windows: ["memory" as const] }, { windows: ["chat" as const] }, { windows: ["notes" as const, "todo" as const] }, { windows: ["scrum" as const, "editor" as const], width: "wide" as const }];
          const out = ["bookmarks", "notes", "todo", "scrum"] as const;
          for (const pane of [{ w: 1000, h: 480 }, { w: 1240, h: 724 }, { w: 2200, h: 1300 }]) {
            const place = (win: Parameters<typeof windowPlace>[0]) => windowPlace(win, pane, out, columns, ["terminal", "browser", "web", "tools"]);
            assert.deepEqual(place("chat"), windowHome("chat", pane));
            const all = (["chat", "memory", "notes", "todo", "scrum", "editor", "bookmarks", "terminal", "browser", "web", "tools"] as const).map((a) => ({ a, r: place(a) }));
            for (const [i, { a, r }] of all.entries()) for (const { a: b, r: s } of all.slice(i + 1)) assert.ok(r.x + r.w <= s.x || s.x + s.w <= r.x || r.y + r.h <= s.y || s.y + s.h <= r.y, `${a} and ${b} overlap: ${JSON.stringify({ pane, r, s })}`);
            assert.ok(place("memory").x < place("chat").x && place("notes").x > place("chat").x && place("scrum").x > place("notes").x && place("todo").y > place("notes").y);
            assert.deepEqual(windowPlace("todo", pane, out), windowHome("todo", pane, out));
          }
          const small = windowPlace("notes", phone, ["notes"], [{ windows: ["notes"], width: "wide" }]);
          assert.ok(small.w <= phone.w && small.h <= phone.h);
          assert.equal(columnsFault(columns), undefined);
          assert.match(columnsFault([{ windows: ["notes"] }, { windows: ["notes"] }]) ?? "", /two places/);
          assert.match(columnsFault([{ windows: ["chat", "notes"] }]) ?? "", /column of its own/);
          assert.deepEqual(readDesks(writeDesk(null, "t", { spots: {}, laid: "a1" })), [["t", { spots: {}, laid: "a1" }]]);
        }
        assert.ok(windowHome("notes", phone, ["notes"]).w <= phone.w && windowHome("notes", phone, ["notes"]).h <= phone.h);
        // Which are out is kept, in their order; none at all is a choice too, and what is no screen is left out.
        assert.deepEqual(readDesks(writeDesk(null, "t", { spots: {}, pages: [...pages] })), [["t", { spots: {}, pages: [...pages] }]]);
        assert.deepEqual(readDesks(writeDesk(null, "t", { spots: {}, pages: [] })), [["t", { spots: {}, pages: [] }]]);
        assert.deepEqual(readDesks('[["t",{"spots":{},"pages":["todo","todo","editor",7]}]]'), [["t", { spots: {}, pages: ["todo"] }]]);
        {
          // The dock holds what the user keeps there, none at all included; the rest is opened by a few letters of its name or id.
          const { findWins, readDock } = await import("../../src/panel/desk.ts");
          assert.deepEqual([readDock(null), readDock("nope"), readDock("[]"), readDock('["scrum","chat","gone",7]')], [["chat", "todo", "bookmarks", "notes"], ["chat", "todo", "bookmarks", "notes"], [], ["chat", "scrum"]]);
          const all = [{ win: "scrum" as const, name: "스크럼" }, { win: "news" as const, name: "What's New" }, { win: "notes" as const, name: "노트" }];
          assert.deepEqual(["", " 스크", "NEW", "not", "없음"].map((q) => findWins(all, q).map((w) => w.win)), [["scrum", "news", "notes"], ["scrum"], ["news"], ["notes"], []]);
          assert.equal(new Set(WIN_IDS).size, WIN_IDS.length);
        }
        {
          // Apps made in the conversation: out until put away, gone with their surface, and standing clear of what is beside them.
          const { readDock, sheetsOut, windowPlace } = await import("../../src/panel/desk.ts");
          const [plan, vote] = ["ui:plan" as const, "ui:vote" as const];
          assert.deepEqual(sheetsOut({}, ["scrum"], [plan]), ["scrum", plan]);
          assert.deepEqual(sheetsOut({ pages: [plan, "notes"], away: [vote] }, ["scrum"], [vote, plan]), [plan, "notes"]);
          assert.deepEqual(sheetsOut({ pages: [plan, "notes"] }, [], []), ["notes"]);
          const desk = { spots: { [plan]: { x: 1, y: 2 } }, pages: ["notes" as const, plan], away: [vote] };
          assert.deepEqual(readDesks(writeDesk(null, "t", desk)), [["t", desk]]);
          assert.deepEqual(readDock('["ui:plan","chat","ui:"]'), ["chat", plan]);
          const out = [plan, "notes", vote] as const;
          for (const pane of [{ w: 1000, h: 480 }, { w: 1240, h: 724 }, { w: 2200, h: 1300 }]) for (const columns of [[], [{ windows: ["chat" as const] }, { windows: [vote, "todo" as const] }]]) {
            const all = (["chat", ...out, "editor", "browser", "memory", "web"] as const).map((a) => ({ a, r: windowPlace(a, pane, out, columns, ["editor", "browser", "memory", "web"]) }));
            for (const [i, { a, r }] of all.entries()) for (const { a: b, r: s } of all.slice(i + 1)) assert.ok(r.x + r.w <= s.x || s.x + s.w <= r.x || r.y + r.h <= s.y || s.y + s.h <= r.y, `${a} and ${b} overlap: ${JSON.stringify({ pane, r, s })}`);
          }
          assert.ok(windowHome(plan, phone, [plan]).w <= phone.w);
        }
        const box = { x: 500, y: 100, w: 400, h: 500 };
        const stage = { w: 1200, h: 800 };
        // Off to a side, its foot below the stage or above it, or too small to read: not in sight, until it is brought there.
        for (const c of [{ x: -700, y: 0, k: 1 }, { x: 0, y: 250, k: 1 }, { x: 0, y: -400, k: 1 }, { x: 300, y: 200, k: 0.4 }]) {
          assert.ok(!chatInSight(box, c, stage) && chatInSight(box, revealChat(c, box, stage), stage), JSON.stringify(c));
        }
        assert.ok(chatInSight(box, { x: 0, y: 0, k: 1 }, stage) && chatInSight({ ...box, h: 2000 }, revealChat({ x: 0, y: 0, k: 1 }, { ...box, h: 2000 }, stage), stage));
        assert.deepEqual([stretch(box, "w", { x: -100, y: 9 }), stretch(box, "nw", { x: 999, y: 999 }), stretch(box, "se", { x: 50, y: -999 })], [{ x: 400, y: 100, w: 500, h: 500 }, { x: 580, y: 340, w: 320, h: 260 }, { x: 500, y: 100, w: 450, h: 260 }]);
        // Windows the user's last request has no use for wait in the dock.
        {
          const { OUT_MAX, outOfDock } = await import("../../src/panel/desk.ts");
          const turn = (id: string, at: string) => ({ id: `${id}:turn`, kind: "turn" as const, at, text: id });
          const call = (app: "editor" | "browser" | "memory" | "tools") => ({ id: app, kind: "call" as const, app, verb: "x" });
          const words = (id: string, at: string) => ({ id, at, text: id });
          const [t1, t2, t3] = ["2026-12-20T10:00:00+09:00", "2026-12-20T10:10:00+09:00", "2026-12-20T10:20:00+09:00"];
          const see = (entries: Parameters<typeof outOfDock>[0] & object, desk: Parameters<typeof outOfDock>[1] = { spots: {} }) => { const r = outOfDock(entries, desk); return [[...r.out].sort().join(), r.active]; };
          const first = [turn("m1", t1), call("memory"), call("tools")];
          assert.deepEqual(see({ entries: first, heard: words("m1", t1) }), ["memory,tools", "tools"]);
          const asked = { entries: [...first, turn("m2", t2), call("editor")], heard: words("m2", t2) };
          assert.deepEqual(see(asked), ["editor", "editor"]);
          // More kinds of work than the row has room for: the latest used are out. Taking a tool out does not take the big place.
          const every = WORK_APPS.map((app) => ({ id: app, kind: "call" as const, app, verb: "x" }));
          assert.deepEqual(see({ entries: [turn("m1", t1), ...every], heard: words("m1", t1) }), [WORK_APPS.slice(-OUT_MAX).sort().join(), WORK_APPS.at(-1)]);
          assert.deepEqual(see({ entries: [turn("m1", t1), call("editor"), { ...call("tools"), use: { op: "open", at: ["jira/search"] } }], heard: words("m1", t1) }), ["editor,tools", "editor"]);
          // Asked but nothing done yet: rhobot keeps its seat.
          assert.deepEqual(see({ entries: [...first, turn("m2", t2)], heard: words("m2", t2) }), ["tools", "tools"]);
          // An event's turn is no new request, nor are words that went into a running turn.
          assert.deepEqual(see({ entries: [...asked.entries, turn("e1", t3), call("browser")], heard: asked.heard }), ["browser,editor", "browser"]);
          assert.deepEqual(see({ entries: first, heard: words("m2", t2) }), ["memory,tools", "tools"]);
          // Moved by the user, or taken out by hand: it stays; put away by hand it goes, also the one in use, until they ask for more.
          assert.deepEqual(see(asked, { spots: { memory: { x: 1, y: 2 } } }), ["editor,memory", "editor"]);
          const hand = { at: "m2", out: { tools: true, editor: false } };
          assert.deepEqual(see(asked, { spots: {}, hand }), ["tools", "tools"]);
          assert.deepEqual(see(asked, { spots: {}, hand: { ...hand, at: "m1" } }), ["editor", "editor"]);
          assert.deepEqual(readDesks(writeDesk(null, "t", { spots: {}, hand })), [["t", { spots: {}, hand }]]);
          assert.deepEqual(readDesks('[["t",{"spots":{},"hand":{"at":1}}],["u",{"hand":null}]]'), [["t", { spots: {} }], ["u", { spots: {} }]]);
        }
        // Its place and size are kept with the desk's other windows.
        assert.deepEqual(readDesks(writeDesk(null, "t", { spots: { chat: box } })), [["t", { spots: { chat: box } }]]);
        assert.deepEqual(readDesks('[["t",{"spots":{"chat":{"x":1,"y":2,"w":"9"}}}]]'), [["t", { spots: {} }]]);
        assert.deepEqual([readDesks("nope"), readDesks('{"a":1}'), readDesks('[["t",{"spots":{"editor":{"x":"1"}},"cam":{"x":1,"y":1,"k":0}}]]')], [[], [], [["t", { spots: {} }]]]);
        {
          const { broughtUp, center, fitAll, inOrder, OUT_MAX, reveal, windowHome, zoomAt } = await import("../../src/panel/desk.ts");
          type Apps = Parameters<typeof inOrder>[0];
          const apart = (rs: { x: number; y: number; w: number; h: number }[]) => rs.every((r, i) => rs.slice(i + 1).every((s) => r.x + r.w <= s.x || s.x + s.w <= r.x || r.y + r.h <= s.y || s.y + s.h <= r.y));
          for (const pane of [{ w: 390, h: 580 }, { w: 600, h: 800 }, { w: 1000, h: 400 }, { w: 1184, h: 610 }, { w: 2200, h: 1300 }]) {
            // However many are out, the one in use is the big one, and all stand apart, the chat too.
            const all: Apps = WORK_APPS.slice(0, OUT_MAX);
            for (let n = 1; n <= all.length; n++) {
              const order = all.slice(0, n);
              const [big, ...small] = order.map((a) => windowHome(a, pane, [], order));
              assert.ok(big && apart([big, ...small, windowHome("chat", pane)]) && small.every((s) => s.w < big.w + 1 && s.h < big.h && s.y > big.y), JSON.stringify({ pane, big, small }));
              // Beside the chat there is no room left of the column: a row wider than it would be cut off.
              if (pane.w >= 1184) assert.ok(small.every((s) => s.x >= big.x), JSON.stringify({ pane, big, small }));
            }
            // Going on to another window moves the windows, not the view: the next one takes the very place of the last.
            const order: Apps = ["editor", "terminal", "browser"];
            const next = broughtUp(order, "browser");
            assert.deepEqual([next, windowHome("browser", pane, [], next)], [["browser", "editor", "terminal"], windowHome("editor", pane, [], order)]);
            const ed = windowHome("editor", pane, [], order);
            const cam = reveal(center(ed, pane), ed, pane);
            assert.ok(ed.x + cam.x >= 0 && ed.x + ed.w + cam.x <= pane.w, JSON.stringify(cam));
            const rs = order.map((a) => windowHome(a, pane, [], order));
            const fit = fitAll(rs, pane);
            assert.ok(rs.every((r) => r.x * fit.k + fit.x >= 0 && (r.x + r.w) * fit.k + fit.x <= pane.w));
          }
          // What the user takes away or moves leaves the arrangement; what comes stands last until it is brought up.
          assert.deepEqual([inOrder(["editor", "terminal", "web"], ["web", "editor"]), inOrder(["editor"], ["terminal", "editor"]), inOrder([], ["web", "editor"])], [["editor", "web"], ["editor", "terminal"], ["web", "editor"]]);
          const same: Apps = ["web", "editor"];
          assert.equal(broughtUp(same, "web"), same);
          const z = zoomAt({ x: 10, y: 20, k: 1 }, { x: 110, y: 120 }, 1.5);
          assert.deepEqual(z, { x: -40, y: -30, k: 1.5 });
          assert.equal(zoomAt(z, { x: 0, y: 0 }, 100).k, 2);
        }
        {
          // However far and at whatever zoom the canvas is pushed, some of what lies on it stays in sight; until then nothing holds it.
          const { onDesk } = await import("../../src/panel/desk.ts");
          const pane = { w: 1000, h: 600 };
          const rs = [{ x: 0, y: 0, w: 640, h: 500 }, { x: 700, y: 0, w: 400, h: 500 }];
          for (const k of [0.25, 1, 2]) for (const [x, y] of [[-1e5, 0], [1e5, 0], [0, -1e5], [1e5, 1e5]] as const) {
            const c = onDesk({ x, y, k }, rs, pane);
            const [left, up] = [Math.min(1100 * k + c.x, pane.w) - Math.max(c.x, 0), Math.min(500 * k + c.y, pane.h) - Math.max(c.y, 0)];
            assert.ok(c.k === k && left >= 99 && up >= 99, JSON.stringify({ k, x, y, c }));
          }
          const inside = { x: -300, y: 40, k: 1 };
          assert.equal(onDesk(inside, rs, pane), inside);
          assert.equal(onDesk(inside, [], pane), inside);
        }
        {
          // Wherever a push ends, a window is in sight: past a short one beside a tall one, between two set diagonally, by a slip far off.
          const { atRest, onDesk, windowHome } = await import("../../src/panel/desk.ts");
          const pane = { w: 1400, h: 900 };
          const desks = [
            [windowHome("chat", pane), windowHome("ui:x", pane, ["ui:x"])],
            [{ x: 0, y: 0, w: 400, h: 300 }, { x: 4000, y: 3000, w: 400, h: 300 }],
            [windowHome("chat", pane), { x: -5000, y: 2000, w: 220, h: 90 }],
          ];
          const seen = (c: { x: number; y: number; k: number }, r: { x: number; y: number; w: number; h: number }) =>
            Math.min(Math.min((r.x + r.w) * c.k + c.x, pane.w) - Math.max(r.x * c.k + c.x, 0), Math.min((r.y + r.h) * c.k + c.y, pane.h) - Math.max(r.y * c.k + c.y, 0));
          let bare = 0;
          for (const rs of desks) for (const k of [0.25, 1, 2]) for (let x = -9000; x <= 9000; x += 450) for (let y = -9000; y <= 9000; y += 450) {
            const pushed = onDesk({ x, y, k }, rs, pane);
            const c = atRest(pushed, rs, pane);
            if (!rs.some((r) => seen(pushed, r) > 0)) bare++;
            assert.ok(c.k === k && rs.some((r) => seen(c, r) >= Math.min(47, r.h * k - 1)), JSON.stringify({ rs, pushed, c }));
          }
          assert.ok(bare > 0, "the pushes tried lead over bare canvas");
          // What shows is left where it is, and past the middle of a gap it is the far one that is nearest.
          const near = { x: -300, y: -200, k: 1 };
          assert.equal(atRest(near, desks[1]!, pane), near);
          assert.equal(atRest(near, [], pane), near);
          const over = atRest({ x: -2200, y: -1900, k: 1 }, desks[1]!, pane);
          assert.ok(seen(over, desks[1]![1]!) >= 159, JSON.stringify(over));
        }
        {
          // A scroll stays with what it began on: a window the canvas brings under the pointer does not take it over.
          const { scrollOwner } = await import("../../src/panel/desk.ts");
          const owner = scrollOwner<string>();
          const at = (ms: number, under: string | undefined) => owner(ms, () => under, (own) => own === under);
          assert.deepEqual([at(0, undefined), at(16, "log"), at(140, "log"), at(500, "log"), at(516, undefined), at(532, "log")], [undefined, undefined, undefined, "log", undefined, undefined]);
        }
  passed = true;
} finally {
  await finish(passed);
}
