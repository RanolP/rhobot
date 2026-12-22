import { z } from "zod";
import type { Item } from "./log-types.ts";

/** One tool as the storybook shows it: name, description and its arguments (from the zod shape). */
export type ToolEntry = { name: string; description: string; group?: string; params: { name: string; type: string; optional: boolean; description?: string }[] };

/** Reads the argument list of a tool's zod shape; a schema that cannot be read shows as "unknown". */
export function toolEntry(t: { name: string; description: string; shape: z.ZodRawShape }): ToolEntry {
  const params = Object.entries(t.shape).map(([name, schema]) => {
    try {
      const json = z.toJSONSchema(schema as z.ZodType, { io: "input", unrepresentable: "any" }) as { type?: string | string[]; description?: string };
      const type = Array.isArray(json.type) ? json.type.join("|") : (json.type ?? "any");
      return { name, type, optional: (schema as z.ZodType).safeParse(undefined).success, ...(json.description ? { description: json.description } : {}) };
    } catch {
      return { name, type: "unknown", optional: false };
    }
  });
  return { name: t.name, description: t.description, params };
}

const text = (id: string, t: string, variant?: string) => ({ id, component: "Text", text: t, ...(variant ? { variant } : {}) });

/** Sample A2UI surfaces, one per kind of data the show_ui guidance names; each is drawn by the same client script as a real surface. */
const SAMPLES: { title: string; note: string; surface: { components: unknown[]; dataModel?: unknown } }[] = [
  {
    title: "Card: 대상 하나의 상세",
    note: "Jira 카드·PR 하나. 제목, 상태, 담당자 + Divider 아래 본문 + 동작 Button",
    surface: {
      components: [
        { id: "root", component: "Card", child: "col" },
        { id: "col", component: "Column", children: ["title", "r1", "div", "body", "go"] },
        text("title", "ACME-1234 로그인 실패 수정", "h3"),
        { id: "r1", component: "Row", children: ["st", "who"], justify: "spaceBetween" },
        text("st", "In Progress"),
        text("who", "ranolp"),
        { id: "div", component: "Divider" },
        text("body", "토큰 갱신이 실패할 때 재시도하지 않는 문제."),
        { id: "go", component: "Button", child: "gol", variant: "primary" },
        text("gol", "열기"),
      ],
    },
  },
  {
    title: "List + Card: 같은 종류 항목 여럿",
    note: "검색 결과, 알림 묶음. 데이터 모델 바인딩으로 항목마다 템플릿 반복",
    surface: {
      components: [
        { id: "root", component: "List", children: { path: "/items", componentId: "item" } },
        { id: "item", component: "Card", child: "row" },
        { id: "row", component: "Row", children: ["k", "s"], justify: "spaceBetween" },
        { id: "k", component: "Text", text: { "@path": "key" } },
        { id: "s", component: "Text", text: { "@path": "status" } },
      ],
      dataModel: { items: [{ key: "ACME-1", status: "To Do" }, { key: "ACME-2", status: "Done" }, { key: "ACME-3", status: "In Review" }] },
    },
  },
  {
    title: "Tabs: 범주가 여럿",
    note: "범주마다 탭 하나",
    surface: {
      components: [
        { id: "root", component: "Tabs", tabs: [{ title: "열림", child: "a" }, { title: "닫힘", child: "b" }] },
        text("a", "열린 항목 3개"),
        text("b", "닫힌 항목 12개"),
      ],
    },
  },
  {
    title: "폼: 값이 여럿인 입력",
    note: "TextField, ChoicePicker, CheckBox + 제출 Button",
    surface: {
      components: [
        { id: "root", component: "Card", child: "col" },
        { id: "col", component: "Column", children: ["name", "pick", "chk", "send"] },
        { id: "name", component: "TextField", label: "제목", value: { "@path": "/form/title" } },
        { id: "pick", component: "ChoicePicker", label: "우선순위", options: [{ label: "높음", value: "high" }, { label: "낮음", value: "low" }], value: { "@path": "/form/prio" } },
        { id: "chk", component: "CheckBox", label: "알림 받기", value: { "@path": "/form/notify" } },
        { id: "send", component: "Button", child: "sl", variant: "primary" },
        text("sl", "제출"),
      ],
      dataModel: { form: { title: "", prio: ["low"], notify: true } },
    },
  },
];

/** Example values keyed by argument name, so a sample call reads like a real one. */
const EXAMPLES: Record<string, unknown> = {
  url: "https://example.com", file_path: "/repo/src/main.ts", path: "/repo/src/main.ts", query: "로그인 실패", key: "ACME-1234", repo: "acme/web",
  pattern: "refreshToken", jql: "project = ACME AND status = \"In Progress\"", purpose: "Send 버튼이 보이는지", target: "Send 버튼", text: "샘플 텍스트",
  title: "샘플 작업", message: "샘플 변경", emoji: "👌", label: "human", name: "sample", command: "log", in: "10m", question: "어느 쪽으로 할까?",
  options: ["A", "B"], what: "샘플 할 일", why: "샘플 근거", verdict: "wait", status: "done", instructions: "샘플 지시", content: "샘플 내용",
  old_string: "const a = 1;", new_string: "const a = 2;", description: "샘플 설명", args: ["-n", "5"],
};

/** A plausible input for a tool, every argument filled (by name, else by type), so its chat rendering shows everything it can. */
export function sampleInput(t: ToolEntry): Record<string, unknown> {
  const byType = (p: ToolEntry["params"][number]): unknown => {
    const type = p.type.split("|")[0];
    if (type === "number" || type === "integer") return 1;
    if (type === "boolean") return true;
    if (type === "array") return ["a", "b"];
    if (type === "object") return { a: 1 };
    return `<${p.name}>`;
  };
  return Object.fromEntries(t.params.map((p) => [p.name, p.name in EXAMPLES ? EXAMPLES[p.name] : byType(p)]));
}

export type StoryTool = ToolEntry & { item?: Item; error?: string };
export type Story = { samples: { title: string; note: string; item: Item }[]; count: number; groups: { name: string; tools: StoryTool[] }[] };

/**
 * The storybook page's data: the sample surfaces, then every tool with the item its call is in a chat (a sample input
 * through the chat's own path), one group per tool server (core first). No item: the tool is not shown in chats.
 */
export function storybook(tools: ToolEntry[], callOf: (name: string, input: unknown) => Item | undefined): Story {
  const groups = new Map<string, StoryTool[]>();
  for (const t of tools) {
    let drawn: { item?: Item; error?: string };
    // One tool that chokes on the sample input shows the error in its row, not a broken page.
    try {
      const item = callOf(t.name, sampleInput(t));
      drawn = item === undefined ? {} : { item };
    } catch (e) {
      drawn = { error: e instanceof Error ? e.message : String(e) };
    }
    groups.set(t.group ?? "기타", [...(groups.get(t.group ?? "기타") ?? []), { ...t, ...drawn }]);
  }
  return {
    samples: SAMPLES.map((s, i) => ({ title: s.title, note: s.note, item: { id: `story${i}`, kind: "surface", surface: `story${i}`, components: s.surface.components, dataModel: s.surface.dataModel ?? {} } })),
    count: tools.length,
    groups: [...groups].sort(([a], [b]) => (a === "core" ? -1 : b === "core" ? 1 : a.localeCompare(b))).map(([name, list]) => ({ name, tools: list.sort((a, b) => a.name.localeCompare(b.name)) })),
  };
}
