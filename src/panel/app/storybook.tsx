import { createSignal, For, onSettled, Show } from "solid-js";
import type { Story, StoryTool } from "../storybook.ts";
import { getJson, tellLine } from "./api.ts";
import { Row } from "./messages.tsx";

/** Every sample surface and tool call as a chat draws it, through the chat's own rows. */
export function StorybookView() {
  const [story, setStory] = createSignal<Story | undefined>(undefined);
  let box!: HTMLDivElement;
  onSettled(() => {
    void getJson<{ story: Story }>("/api/page/storybook").then((v) => {
      if (!v) return;
      setStory(v.story);
      tellLine("storybook", `UI 샘플 ${v.story.samples.length}개 · 툴 ${v.story.count}개`);
    });
  });
  return (
    <div class="app-scroll" ref={box}>
      <Show when={story()}>
        {(s) => (
          <>
            <h2>UI 샘플 (show_ui)</h2>
            <For each={s().samples}>{(x) => <section class="item"><h3>{x.title}</h3><p class="meta">{x.note}</p><Row item={x.item} /></section>}</For>
            <h2>툴 {s().count}개 (채팅 렌더링)</h2>
            <p class="meta"><For each={s().groups}>{(g) => <><button type="button" class="quiet" onClick={() => box.querySelector(`[data-tools="${g.name}"]`)?.scrollIntoView({ block: "start" })}>{g.name} {g.tools.length}</button>{" "}</>}</For></p>
            <For each={s().groups}>
              {(g) => (
                <>
                  <h3 data-tools={g.name}>{g.name} <span class="meta">{g.tools.length}개</span></h3>
                  <For each={g.tools}>{(t) => <Tool tool={t} />}</For>
                </>
              )}
            </For>
          </>
        )}
      </Show>
    </div>
  );
}

function Tool(props: { tool: StoryTool }) {
  return (
    <section class="item">
      <p><code>{props.tool.name}</code> <span class="meta">{props.tool.description.split(/(?<=[.。])\s/)[0]?.slice(0, 140)}</span></p>
      <Show when={props.tool.item} fallback={<p class="meta">{props.tool.error === undefined ? "채팅에 안 보이는 툴" : `⚠ 렌더링 실패: ${props.tool.error}`}</p>}>
        {(i) => <Row item={i()} />}
      </Show>
      <details>
        <summary class="meta">설명·인자 {props.tool.params.length}개</summary>
        <p>{props.tool.description}</p>
        <ul>
          <For each={props.tool.params}>{(p) => <li><code>{p.name}{p.optional ? "?" : ""}</code> <span class="meta">{p.type}{p.description ? ` · ${p.description}` : ""}</span></li>}</For>
        </ul>
      </details>
    </section>
  );
}
