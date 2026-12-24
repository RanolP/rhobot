import { onSettled } from "solid-js";
import { post, refresh } from "./api.ts";
import { type Composer, createComposer, drafts } from "./composer.ts";

/** Room the box takes at the canvas's foot; the camera keeps the window in use above it. */
export const ASK_ROOM = 76;

/** Sends go out one after another, in the order they were typed. */
let chain = Promise.resolve();

/** The box floating at the canvas's foot: says something to the conversation (thread) whose desk is up. draft: where its unsent text is kept; onSay: it is on its way; onFail: it did not arrive. */
export function WorkAsk(props: { thread: string; draft: string; onSay: (text: string) => void; onFail: () => void }) {
  let box!: HTMLDivElement;
  let composer: Composer | undefined;
  let gone = false;
  const submit = () => {
    const { thread, draft } = props;
    const text = (composer?.value ?? "").trim();
    if (text === "") return;
    composer?.set("");
    drafts.delete(draft);
    composer?.focus();
    props.onSay(text);
    chain = chain.then(async () => {
      const why = await post("/api/chat/send", { threadId: thread, text, images: [], uploads: [] }).then(async (r) => (r.ok ? undefined : (await r.text()) || `HTTP ${r.status}`), (e: unknown) => String(e));
      if (why === undefined) return refresh();
      // The words come back, in front of whatever was typed since.
      const back = [text, drafts.get(draft) ?? ""].filter((s) => s !== "").join("\n");
      drafts.set(draft, back);
      if (!gone) {
        composer?.set(back);
        props.onFail();
      }
      toast(`보내지 못했어: ${why}`);
    });
  };
  onSettled(() => {
    const draft = props.draft;
    composer = createComposer(box, {
      value: drafts.get(draft) ?? "",
      placeholder: "rhobot에게 말하기",
      onChange: (text) => drafts.set(draft, text),
      onSubmit: submit,
      onFiles: (files) => {
        if ((files?.length ?? 0) === 0) return false;
        toast("파일은 대화 창을 열어서 보낼 수 있어");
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
