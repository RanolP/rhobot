import { For, Show } from "solid-js";

/** What she is seen doing. Each says something true of rhobot: a tool in use, thinking, an open question to the user, nothing; walk: on her way to the window it uses next. */
export type Pose = "work" | "think" | "ask" | "rest" | "walk";

/** The line of the drawing she sits on, from its top: a window's upper edge goes there and her legs hang below it. */
export const ARA_EDGE = 88;

const ARMS: Record<Pose, readonly [string, readonly [number, number], readonly [number, number]]> = {
  work: ["M31 68Q24 77 33 85M57 68Q64 77 55 85", [34, 85], [54, 85]],
  think: ["M31 68Q24 78 32 85M57 68Q66 72 56 60", [33, 85], [54, 59]],
  ask: ["M31 68Q24 78 32 85M57 68Q73 72 80 59", [33, 85], [81, 57]],
  rest: ["M31 68Q25 79 36 85M57 68Q63 79 52 85", [38, 85], [50, 85]],
  walk: ["M31 68Q21 74 19 82M57 68Q67 74 69 82", [18.5, 83], [69.5, 83]],
};
/** Where she looks: down at the window's work, up in thought, else at the user. */
const LOOK: Partial<Record<Pose, string>> = { work: "translate(-1.6 1.2)", think: "translate(1.6 -2)" };
const MOUTH: Partial<Record<Pose, string>> = { ask: "M41 52.500q3-1 6 0-.5 4.500-3 4.500t-3-4.500z", think: "M42.500 54q1.500-1.200 3 0" };

/** rhobot as the user meets it on the canvas: Ara, the character of their own chats (threads/persona.ts). */
export function Ara(props: { pose: Pose; left: boolean; onClick: () => void }) {
  const arms = () => ARMS[props.pose];
  return (
    <svg class={`wk-bot ${props.pose}${props.left ? " left" : ""}`} viewBox="0 0 88 120" width="88" height="120" aria-hidden="true" onClick={() => props.onClick()}>
      <path class="deep ink" d="M14 40C11 14 27 5 44 5s33 9 30 35c1 13-1 22-7 28-7-5-39-5-46 0-6-6-8-15-7-28z" />
      <For each={[33, 46]}>
        {(x) => (
          <g class="leg">
            <path class="skin ink" d={`M${x} 84h9v24h-9z`} />
            <path class="cream ink" d={`M${x - 0.4} 99h9.800v10h-9.800z`} />
            <path class="cloth ink" d={`M${x - 2} 114c0-5 3-6 6.500-6s6.500 1 6.500 6q-6.500 2.500-13 0z`} />
          </g>
        )}
      </For>
      <path class="cloth ink" d="M34 60c-8 4-11 16-11 27q21 6 42 0c0-11-3-23-11-27z" />
      <path class="cream ink" d="M36 61q8 9 16 0l2 3q-10 11-20 0z" />
      <path class="line ink" d="M40 69v6M48 69v6" />
      <path class="line edge" d={arms()[0]} /><path class="line sleeve" d={arms()[0]} />
      <path class="skin ink" d="M21 36c0 16 10 26 23 26s23-10 23-26c0-12-10-19-23-19s-23 7-23 19z" />
      <ellipse class="blush" cx="28" cy="50.500" rx="3.800" ry="2" /><ellipse class="blush" cx="60" cy="50.500" rx="3.800" ry="2" />
      <Show when={props.pose !== "rest"} fallback={<path class="line ink lid" d="M28 43q5 4 10 0M50 43q5 4 10 0" />}>
        <g class="eyes">
          <ellipse class="white" cx="33" cy="42.500" rx="5" ry="6.400" /><ellipse class="white" cx="55" cy="42.500" rx="5" ry="6.400" />
          <g transform={LOOK[props.pose] ?? ""}>
            <For each={[33, 55]}>{(x) => <><ellipse class="iris" cx={x} cy="42.700" rx="4.100" ry="5.600" /><ellipse class="glow" cx={x} cy="45" rx="2.900" ry="3" /><circle class="white" cx={x - 1.4} cy="40.300" r="1.700" /></>}</For>
          </g>
          {/* Highest towards the nose: the other way round she frowns. */}
          <path class="line ink lid" d="M27 41.500q3.500-6 11-5M61 41.500q-3.500-6-11-5" />
        </g>
      </Show>
      <path class={props.pose === "ask" ? "mouth ink" : "line ink"} d={MOUTH[props.pose] ?? "M41 53q1.500 2 3 0 1.500 2 3 0"} />
      <path class="hair ink" d="M17 45C12 20 27 8 44 8s32 12 27 37c-2-6-5-10-7-15-1 4-3 6-5 7-1-4-3-7-6-10-1 5-4 9-9 11 0-4-1-8-3-11-3 6-8 10-14 12 0-3 0-6-.5-8-4 4-7 8-9.500 14z" />
      <path class="hair ink" d="M17 40c-3 10-2 20 3 27 4-6 5-15 4-26zM71 40c3 10 2 20-3 27-4-6-5-15-4-26z" />
      <path class="line curl" d="M43 8C40 1 47-2 52 1" /><path class="line shine" d="M26 21q6-7 14-8" />
      <path class="line band" d="M15 36C13-2 75-2 73 36" /><path class="line band in" d="M15 36C13-2 75-2 73 36" />
      <rect class="cream ink" x="9" y="32" width="10" height="18" rx="5" /><rect class="cream ink" x="69" y="32" width="10" height="18" rx="5" />
      <circle class="cloth" cx="14" cy="41" r="2" /><circle class="cloth" cx="74" cy="41" r="2" />
      <circle class="skin ink" cx={arms()[1][0]} cy={arms()[1][1]} r="4" /><circle class="skin ink" cx={arms()[2][0]} cy={arms()[2][1]} r="4" />
    </svg>
  );
}
