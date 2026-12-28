// Checks: what the panel's message box suggests: quick replies and feedforward hints. Run alone: node scripts/checks/<file>.ts.
import assert from "node:assert/strict";
import { finish } from "../check-light.ts";

let passed = false;
try {
  // bt1q. Quick replies to a selected phrase come from the model's answer, not a fixed list; junk in the answer is dropped.
  {
    const { parseQuickReplies, claudeQuickReplies } = await import("../../src/panel/quick-replies.ts");
    assert.deepEqual(parseQuickReplies('네.\n["지워", "남겨 둬", "지워", 3, ""]'), ["지워", "남겨 둬"]);
    assert.deepEqual(parseQuickReplies("no json"), []);
    const fake = (async () => new Response(JSON.stringify({ content: [{ type: "text", text: '["왜?", "더 자세히"]' }], usage: { input_tokens: 10, output_tokens: 5 } }))) as unknown as typeof fetch;
    assert.deepEqual(await claudeQuickReplies({ oauthToken: "t", fetchImpl: fake })("그대로 지워도 돼?", "로그 그대로 지워도 돼?"), ["왜?", "더 자세히"]);
  }

  // bt1r. Feedforward: only words that are in the message and matter get a hint; a mark follows its words through edits
  // elsewhere, goes when they are edited, and words already answered in parentheses are not marked again.
  {
    const { parseHints, hintRanges, claudeFeedforward } = await import("../../src/panel/feedforward.ts");
    const { hintField, marksOf, setHints } = await import("../../src/panel/app/hints.ts");
    const { EditorState } = await import("@codemirror/state");
    const { EditorView } = await import("@codemirror/view");
    const text = "다음 주에 애들이랑 갈 데 찾아 줘";
    const answer = JSON.stringify([
      { quote: "애들", ask: "몇 살이야?", ui: "scale", options: [3, "", 6, 9], guess: 2, impact: 5 },
      { quote: "다음 주", ask: "언제?", ui: "dates", options: [{ label: "주말", from: "2027-01-02", to: "2027-01-03" }, { label: "없는 날", from: "2027-02-30" }], guess: 0, impact: 4 },
      { quote: "갈 데", ask: "어떤 데?", ui: "choice", options: ["공원", "박물관"], guess: 0, impact: 2 },
      { quote: "없는 말", ask: "?", ui: "choice", options: ["a", "b"], impact: 5 },
      { quote: "찾아", ask: "?", ui: "choice", options: ["하나"], impact: 5 },
    ]);
    const hints = parseHints(`네.\n${answer}`, text);
    assert.deepEqual(hints, [
      { quote: "애들", ask: "몇 살이야?", ui: "scale", options: [{ label: "3" }, { label: "6" }, { label: "9" }], guess: 1 },
      { quote: "다음 주", ask: "언제?", ui: "dates", options: [{ label: "주말", from: "2027-01-02", to: "2027-01-03" }], guess: 0 },
    ]);
    // A shape missing its data on any option falls back to the list; with it, the data is kept.
    const one = (h: object) => parseHints(JSON.stringify([{ quote: "애들", ask: "?", impact: 5, ...h }]), text)[0];
    const points = [{ label: "담백", x: -1, y: 3, note: "안녕하세요." }, { label: "발랄", x: 1, y: 0 }];
    assert.equal(one({ ui: "pad", options: points })?.ui, "choice");
    assert.deepEqual(one({ ui: "pad", options: points, axes: { x: ["차분", "신남"], y: ["짧게", "길게"] } })?.options[0], { label: "담백", x: -1, y: 1, note: "안녕하세요." });
    assert.equal(one({ ui: "colors", options: [{ label: "남색", color: "#112233" }, { label: "빨강", color: "red;x" }] })?.ui, "choice");
    assert.deepEqual(one({ ui: "choice", options: [{ label: "야외", emoji: "🌳", note: "공원" }, { label: "실내", emoji: "in" }] })?.options, [{ label: "야외", emoji: "🌳", note: "공원" }, { label: "실내" }]);
    const { feedforwardPrompt } = await import("../../src/panel/feedforward.ts");
    assert.ok(feedforwardPrompt(text, "", new Date(2026, 11, 22)).includes("2026-12-22 Tue, 2026-12-23 Wed"));
    const { rangeText } = await import("../../src/panel/app/hint-card.ts");
    assert.equal(rangeText("2026-12-28", "2027-01-03", "2026-12-22"), "12월 28일(월)~1월 3일(일)");
    assert.equal(rangeText("2026-12-26", "2026-12-26", "2026-12-22"), "12월 26일(토)");
    assert.equal(rangeText("2028-05-01", "2028-05-02", "2026-12-22"), "2028년 5월 1일(월)~2일(화)");
    // Regression caught: a video cut off by a restart of the host stayed dead, and pressing it again showed nothing at all.
    const { errorJudge } = await import("../../src/panel/app/player.ts");
    const judged = (...errors: [number, number, boolean][]) => {
      const judge = errorJudge();
      return errors.map((e) => judge.next(...e));
    };
    // A load begun during the restart ends as code 4: once the host answers again it is loaded, also when a reload met the restart.
    assert.deepEqual(judged([4, 502, true], [4, 0, false], [4, 206, false]), ["wait", "wait", "load"]);
    assert.deepEqual(judged([2, 206, true], [4, 0, true], [4, 206, false]), ["load", "wait", "load"]);
    assert.deepEqual(judged([4, 502, true], [4, 206, false], [4, 0, true], [4, 206, false]), ["wait", "load", "wait", "load"]);
    assert.match(judged([4, 404, true])[0] ?? "", /없어졌어/);
    assert.match(judged([4, 206, true], [4, 206, true])[1] ?? "", /못 여는/);
    assert.match(judged(...Array.from({ length: 10 }, (): [number, number, boolean] => [2, 0, false])).at(-1) ?? "", /다시 누르면/);
    assert.deepEqual(parseHints("no json", text), []);
    const fake = (async () => new Response(JSON.stringify({ content: [{ type: "text", text: answer }] }))) as unknown as typeof fetch;
    assert.equal((await claudeFeedforward({ oauthToken: "t", fetchImpl: fake })(text, "")).length, 2);
    assert.deepEqual(hintRanges(text, hints).map((r) => text.slice(r.from, r.to)), ["다음 주", "애들"]);
    assert.deepEqual(hintRanges("애들(9)이랑 가", hints), []);
    let state = EditorState.create({ doc: text, extensions: [hintField] });
    const quotes = () => marksOf(state.field(hintField).deco).map((m) => state.sliceDoc(m.from, m.to));
    state = state.update({ effects: setHints.of(hintRanges(text, hints)) }).state;
    state = state.update({ changes: { from: 0, insert: "혹시 " } }).state;
    assert.deepEqual(quotes(), ["다음 주", "애들"]);
    // Regression caught: the underline is a decoration inside the text, which the editor does not draw while an IME is composing there (every Korean message at rest).
    assert.equal(state.facet(EditorView.decorations).length, 0);
    state = state.update({ changes: { from: state.doc.toString().indexOf("들"), to: state.doc.toString().indexOf("들") + 1 } }).state;
    assert.deepEqual(quotes(), ["다음 주"]);
  }
  // The phone's side drawer: a finger going right pulls it out, one going down scrolls the chat; let go, it goes where it was flicked or to the nearer side.
  {
    const { intent, pulled, staysOut } = await import("../../src/panel/app/drawer-drag.ts");
    assert.deepEqual([intent(2, 1, false), intent(12, 3, false), intent(-12, 3, false), intent(-12, 3, true), intent(8, 9, false)], [undefined, "pull", "other", "pull", "other"]);
    assert.deepEqual([pulled(120, false, 300), pulled(900, false, 300), pulled(-100, true, 300), pulled(50, true, 300)], [120, 300, 200, 300]);
    assert.deepEqual([staysOut(40, 300, 0.8), staysOut(260, 300, -0.8), staysOut(160, 300, 0), staysOut(140, 300, 0.1)], [true, false, true, false]);
  }
  // Regression caught: a deploy reloaded the page under a half-written chat message (the editor is a contenteditable, not a textarea) and the message was gone.
  {
    const { createDrafts, holdsText } = await import("../../src/panel/app/drafts.ts");
    const kept = new Map<string, string>();
    const tab = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) };
    const before = createDrafts(tab);
    before.keepDraft("a", "쓰던 말");
    before.keepDraft("b", "보낸 말");
    before.keepDraft("b", "");
    const after = createDrafts(tab);
    assert.deepEqual([after.draftOf("a"), after.draftOf("b")], ["쓰던 말", ""]);
    kept.set("rhobot.drafts", "{broken");
    assert.equal(createDrafts(tab).draftOf("a"), "");
    const editor = (empty: boolean) => ({ isContentEditable: true, querySelector: () => (empty ? {} : null) });
    const field = (value: string) => ({ value, isContentEditable: false, querySelector: () => null });
    assert.deepEqual([editor(false), editor(true), field("x"), field(" "), null].map(holdsText), [true, false, true, false, false]);
  }
  passed = true;
} finally {
  await finish(passed);
}
