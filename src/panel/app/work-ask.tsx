import { onSettled } from "solid-js";
import { insist, post, refresh } from "./api.ts";
import { type Composer, createComposer } from "./composer.ts";
import { draftOf, keepDraft } from "./drafts.ts";

/** Room this box, and the chat's form in its place, take at the canvas's foot before they grow; the camera keeps the windows above it (and above rhobot, who sits on it). */
export const ASK_ROOM = 76;
export const FORM_ROOM = 124;

/** Sends go out one after another, in the order they were typed. */
let chain = Promise.resolve();

/** The box floating at the foot of a canvas beside a page, which has no chat window whose form would be there: says something to the conversation (thread) whose desk is up. draft: where its unsent text is kept; onSay: it is on its way; onFail: it did not arrive. */
export function WorkAsk(props: { thread: string; draft: string; onSay: (text: string) => void; onFail: () => void }) {
  let box!: HTMLDivElement;
  let composer: Composer | undefined;
  let gone = false;
  const submit = () => {
    const { thread, draft } = props;
    const text = (composer?.value ?? "").trim();
    if (text === "") return;
    composer?.set("");
    composer?.focus();
    props.onSay(text);
    chain = chain.then(async () => {
      const id = crypto.randomUUID();
      const why = await insist(() => post("/api/chat/send", { id, threadId: thread, text, images: [], uploads: [] })).then(async (r) => (r.ok ? undefined : (await r.text()) || `HTTP ${r.status}`), (e: unknown) => String(e));
      if (why === undefined) return refresh();
      // The words come back, in front of whatever was typed since.
      keepDraft(draft, [text, draftOf(draft)].filter((s) => s !== "").join("\n"));
      if (!gone) props.onFail();
      toast(`보내지 못했어: ${why}`);
    });
  };
  onSettled(() => {
    composer = createComposer(box, {
      draft: props.draft,
      placeholder: "rhobot에게 말하기",
      onSubmit: submit,
      onFiles: (files) => {
        if ((files?.length ?? 0) === 0) return false;
        toast("파일은 그 대화를 열어서 보낼 수 있어");
        return true;
      },
    });
    return () => {
      gone = true;
      composer?.dispose();
    };
  });
  return (
    <div class="wk-ask">
      <div class="wk-ask-text" ref={box} />
      <button type="button" aria-label="보내기" title="보내기 (Enter)" onClick={submit}>↑</button>
    </div>
  );
}
