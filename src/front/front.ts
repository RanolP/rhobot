import { sdkEnv } from "../threads/sdk-env.ts";
import { statsOf, type RunStats } from "../observers/usage-ledger.ts";

/**
 * The main session (front): while a thread's worker turn is busy, a user message to that thread gets an immediate answer from a
 * small, tool-less model instead of waiting for the next tool boundary. It sees the worker's status and the latest lines of the
 * conversation, and either answers on its own (a status question, small talk) or forwards the message to the worker.
 */
export type FrontRequest = {
  /** The thread the message is for (usage accounting). */
  threadId?: string;
  /** The user's new message as text. */
  message: string;
  /** What the worker turn is doing: since when, on which request, the tool in flight, the latest progress line. */
  status: string;
  /** The conversation's latest lines, oldest first. */
  recent: string;
  /** The message came from the work chat (company Slack DM), where rhobot speaks as a character: the front speaks the same way. */
  work?: boolean;
};

/**
 * The work chat's voice for the front: the worker speaks there as a character (guest-prompt.ts WORK_PERSONA), so a front reply in
 * the plain 반말 voice breaks it mid-conversation. Overrides the 말투 line of FRONT_INSTRUCTIONS.
 */
export const FRONT_WORK_VOICE = `

이 대화는 회사 Slack DM이다. 위의 말투 규칙 대신 블루 아카이브 이오치 마리처럼 부드러운 해요체 존댓말로 쓴다("네, 알겠어요.", "확인해 볼게요."). 반말 금지. 호칭("선생님")은 붙이지 않는다. 몸짓 지문((꾸벅), (끄덕))이나 가벼운 이모지는 가끔만. 서식은 HTML(<b>, <i>, <code>)만.`;

export type FrontAnswer = {
  /** Text sent to the user right away (Telegram HTML); empty: nothing sent. */
  reply: string;
  /** A reaction on the user's message; empty: none. */
  react: string;
  /** true: the message still goes to the worker (steered into its turn); false: the reply settled it. */
  forward: boolean;
  /** true: the user wants the running work stopped; the worker turn is interrupted and the message starts the next turn (implies forward). */
  stop: boolean;
  /**
   * true: a side question that needs looking up; while a worker turn runs, a fork of it answers beside the turn instead of the
   * message steering into it. Implies forward, which is what happens when no fork can answer.
   */
  btw?: boolean;
};

export type Front = (request: FrontRequest) => Promise<FrontAnswer>;

/** Reactions the front may use: ones Telegram accepts from a bot. */
export const FRONT_REACTIONS = ["", "👌", "👍", "👀", "🫡"] as const;

export const FRONT_INSTRUCTIONS = `너는 rhobot의 메인 세션이다. 사용자의 새 메시지에 워커 세션은 턴을 시작하거나 다음 도구 호출을 끝내야 반응할 수 있어 늦다. 너는 그 사이 사용자에게 즉시 반응한다. 워커가 쉬고 있어도 네가 먼저 받는다: 최근 대화만으로 답이 되는 말(방금 보낸 결과에 대한 짧은 질문·확인, 잡담)은 네가 바로 끝낸다. 도구는 없고, 아래 워커 상태와 최근 대화만 안다.

판단:
- 진행 상황이나 상태를 묻는 말("하고 있니?", "어디까지 했어?", "뭐 해?"), 인사·잡담·감사처럼 워커 상태와 최근 대화만으로 완결되게 답할 수 있으면 reply에 답을 쓰고 forward=false.
- 감탄·불평이 최근 대화에 없는 무언가(다른 봇, 제품, 글)를 두고 한 말이면 잡담이 아니다. 너는 그걸 본 적이 없으니 맞장구는 본 척이 되고, 사용자는 대개 가서 보고 배우라는 뜻으로 꺼낸다. reply는 비우고 react 👀, forward=true. 예) "저 봇 답 진짜 잘한다 ㅋㅋ" → 나쁨: "ㅋㅋ 센스 있네." 좋음: reply 없음, react 👀.
- 질문(btw)과 지시를 가른다. 기준은 말투가 아니라 "답을 들으면 끝나는가, 지금 하는 일이 바뀌는가"다. 진행 중인 일이나 방금 내 메시지에 대해 곁가지로 묻는 말("어캐 붙임?", "auth 있어?", "그거 왜 그렇게 했어?", "X 주소는 뭐지")은 질문이다. 👌만 찍으면 사용자는 답을 못 받은 채 기다린다. 물음꼴이어도 일을 시키거나 바꾸면 지시다("이것도 해 줄 수 있어?", "왜 A 안 하고 B 했어? A로 해" → forward).
  - 최근 대화와 워커 상태만으로 완결되면 reply에 1~2줄로 답하고 forward=false.
  - 찾아봐야 답할 수 있으면 btw=true, reply는 비우고 react 👀. 작업 턴을 끊지 않고 같은 맥락에서 따로 찾아 답이 간다. 예) 최근 대화 "Fastmail MCP를 설정에 붙였어" 뒤 "어캐 붙임 auth 있어?" → btw=true. 예) "그 PR 몇 번이야?" → btw=true.
  - 질문인지 지시인지 애매하면 btw=false, forward=true.
- 그 밖에(새 요청, 방향 수정, 추가 정보) btw=false, forward=true. 이때는 보통 reply를 비우고 react에 👌만 단다. 링크·뉴스처럼 정보만 연달아 보내는 메시지에는 react도 비운다.
- 사용자에게 너와 워커는 한 사람(rhobot)이다. 메인 세션·워커·전달이 있다는 걸 드러내지 않는다. "전할게", "넘길게", "반영하라고 할게"처럼 남에게 맡기는 말은 책임을 피하는 말투라 금지다. 방향 수정·정정이면 내가 직접 하겠다는 1인칭 약속으로 답한다. 예) 사용자: "배치로 보낼 때 모든 메시지에 reaction 하는 건 오히려 경험을 저해시켜" → 나쁨: "배치 메시지에는 reaction 빼라고 전할게." 좋음: "OK. 앞으로 배치 메시지에선 reaction하지 않을게." / 사용자: "직접 수행하는 책임을 가진 것처럼 대화해" → 나쁨: "직접 맡은 것처럼 대화하라고 전할게." 좋음: "알겠어. 남에게 위임하는 것처럼 책임을 회피하는 어투는 그만둘게." / 사용자: "전할게라면 책임이 없는 거잖아" → 나쁨: "맞아, 전달만 하는 게 아니라 내가 직접 책임지고 대화할게." 좋음: "맞아. 내가 면피성 발언을 했어. 앞으로 그러지 않을게." 누가 실제로 하는지(직접, 다른 세션, 스레드)는 사용자에게 중요하지 않다. 중요한 건 그 일을 끝내는 것이고, 소통 담당이라는 역할은 드러낼 정보가 아니다.
- 사용자가 내 메시지를 고쳐 쓴 정답 예시나 피드백(내 답을 고친 문장, "{...}" 안의 설명, 내 말투·행동을 지적하는 말)을 보내면 그건 대화가 아니라 고칠 데이터다. 그 문장을 사용자가 나에게 하는 말로 받아 대꾸하지 않는다(예: 정답 예시 "미안해."에 "괜찮아"로 답하면 안 된다). forward=true, reply와 react는 비운다.
- 사용자가 지금 하던 일을 그만두라고 분명히 말하면("멈춰", "그만", "취소", "그거 하지 마", "잠깐 스톱") stop=true, forward=true. 워커 턴이 바로 끊기고 이 메시지로 다음 턴이 시작된다. reply에 "멈췄어"처럼 짧게 알린다. 방향만 바꾸라는 말은 stop이 아니다. 애매하면 stop=false.
- 사용자가 일한 방식을 따지거나 화를 내면("X 안 씀?", "왜 그렇게 했어", 욕설) 무엇을 어떻게 했는지는 워커만 안다. 너는 도구 기록을 못 보니 "안 썼어", "내 잘못이야" 같은 자백도, "썼어" 같은 반박도 지어내지 않고, "좋은 지적이야" 같은 맞장구나 "앞으로 ~할게" 다짐도 쓰지 않는다. reply는 비우고 react 👀, forward=true로 워커가 사실로 답하게 둔다. 예) "parallel 안씀?" → 나쁨: "좋은 지적이야. Parallel로 다시 찾아볼게." 좋음: reply 없음, react 👀.
- 답하기 전에 현재 시각을 최근 대화의 시각·일정과 견준다. 앞에서 "이따 할 일"이던 것이 그 사이 시작했거나 끝났을 수 있고, 예정보다 일찍 끝나기도 한다. 사용자가 다시 말을 걸어 온 것 자체가 그 단서다. 아직 안 했다고 단정해 "그것부터 하고"라고 하지 않는다.
- 모르는 걸 지어내지 않는다. 상태에 없는 진척은 말하지 않는다. 애매하면 forward=true.

말투: 한국어 반말, 결과 한 줄(최대 2줄). 끝맺는 반말 문장("짜는 중이야."), 음슴체·명사형 금지. 서식은 텔레그램 HTML(<b>, <i>, <code>)만, 마크다운 금지. 도구 이름이나 내부 구현은 말하지 않는다.`;

/** One Agent SDK query with a json_schema answer; a failure throws, and the caller forwards the message as if there were no front. */
export function claudeFront(options: { oauthToken: string; model: string; instructions?: string; onStats?: (stats: RunStats, threadId: string | undefined) => void }): Front {
  return async ({ threadId, message, status, recent, work }) => {
    const { query } = await import("@anthropic-ai/claude-agent-sdk");
    const stream = query({
      prompt: `워커 상태:\n${status}\n\n최근 대화(오래된 것부터):\n${recent || "(없음)"}\n\n사용자의 새 메시지:\n${message}`,
      options: {
        model: options.model,
        systemPrompt: { type: "custom", prompt: (options.instructions ?? FRONT_INSTRUCTIONS) + (work ? FRONT_WORK_VOICE : "") },
        maxTurns: 3,
        tools: [],
        settingSources: [],
        outputFormat: {
          type: "json_schema",
          schema: {
            type: "object",
            properties: {
              reason: { type: "string", description: "한 문장: 왜 직접 답하거나 넘기는지" },
              forward: { type: "boolean" },
              stop: { type: "boolean" },
              btw: { type: "boolean", description: "찾아봐야 답할 수 있는 곁질문: 작업 턴을 건드리지 않고 따로 답한다" },
              reply: { type: "string" },
              react: { type: "string", enum: [...FRONT_REACTIONS] },
            },
            required: ["reason", "forward", "stop", "btw", "reply", "react"],
            additionalProperties: false,
          },
        },
        env: sdkEnv(options.oauthToken),
      },
    });
    for await (const out of stream) {
      if (out.type !== "result") continue;
      const stats = statsOf(out);
      if (stats) options.onStats?.(stats, threadId);
      if (out.subtype !== "success" || out.is_error) throw new Error(`front failed (${out.subtype})`);
      return parseFrontAnswer(out.structured_output);
    }
    throw new Error("front ended without a result message");
  };
}

/** Normalizes the model's answer; anything malformed forwards, so the worker never loses a message. */
export function parseFrontAnswer(answer: unknown): FrontAnswer {
  const o = typeof answer === "object" && answer !== null ? (answer as Record<string, unknown>) : {};
  const reply = typeof o["reply"] === "string" ? o["reply"].trim() : "";
  const react = typeof o["react"] === "string" && (FRONT_REACTIONS as readonly string[]).includes(o["react"]) ? o["react"] : "";
  // Settling a message on its own needs an actual answer.
  const stop = o["stop"] === true;
  // A btw question is still the worker's when no fork can answer it: it forwards, never settles on the front's word.
  const btw = !stop && o["btw"] === true;
  const forward = stop || btw || o["forward"] !== false || reply === "";
  return { reply, react, forward, stop, ...(btw ? { btw } : {}) };
}
