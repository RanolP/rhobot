import { For, Show } from "solid-js";

/** What she is seen doing. Each says something true of rhobot: a tool in use, thinking, an open question to the user, nothing; walk: on her way to the window it uses next. */
export type Pose = "work" | "think" | "ask" | "rest" | "walk";

/** The line of the drawing she sits on, from its top: a window's upper edge goes there and her legs hang below it. */
export const ARA_EDGE = 88;

const ARMS: Record<Pose, readonly [string, readonly [number, number], readonly [number, number]]> = {
  work: ["M30 69Q23 78 33 85M58 69Q65 78 55 85", [34, 85], [54, 85]],
  think: ["M30 69Q23 79 32 85M58 69Q67 73 57 61", [33, 85], [55, 59.5]],
  ask: ["M30 69Q23 79 32 85M58 69Q71 76 73 64", [33, 85], [73, 61.5]],
  rest: ["M30 69Q24 80 36 85M58 69Q64 80 52 85", [38, 85], [50, 85]],
  walk: ["M30 69Q20 75 18 83M58 69Q68 75 70 83", [17.5, 84], [70.5, 84]],
};
/** Where she looks: down at the window's work, up in thought, else at the user. */
const LOOK: Partial<Record<Pose, string>> = { work: "translate(-1.6 1.2)", think: "translate(1.6 -2)" };
const MOUTH: Partial<Record<Pose, string>> = { ask: "M42 53.500q2-1 4 0-.3 3-2 3t-2-3z", think: "M42.500 54.500q1.500-1.200 3 0" };

/**
 * rhobot as the user meets it on the canvas: Ara of the visual novel "정령없는 정령사" (The Spiritless Shaman, TALESshop),
 * drawn after the game's own art. What makes her her, so a redraw keeps it: purple hair in a messy high ponytail with a
 * striped white ribbon, one long stray hair, magenta eyes under worried brows, drop earrings, the white hooded cloak
 * with its gold sun over a plain pleated uniform, dark tights. Timid: a small raised hand, no big wave or grin. No
 * magic around her either: there are no spirits here for her to use.
 */
export function Ara(props: { pose: Pose; left: boolean; onClick: () => void }) {
  const arms = () => ARMS[props.pose];
  return (
    <svg class={`wk-bot ${props.pose}${props.left ? " left" : ""}`} viewBox="0 0 88 120" width="88" height="120" aria-hidden="true" onClick={() => props.onClick()}>
      <path class="hair ink" d="M27 13C13 3 2 16 2 34c0 14-4 24-2 40 5-3 8-7 9-12 1 6 0 12 3 18 6-11 6-23 5-34 0-12 4-19 13-24z" /><path class="line tress" d="M8 30c-2 12-1 20-3 32" />
      <path class="lining ink" d="M34 60c-10 5-18 20-20 33q30 7 60 0c-2-13-10-28-20-33z" />
      <For each={[33, 46]}>
        {(x) => (
          <g class="leg">
            <path class="tights ink" d={`M${x} 84h9v24h-9z`} />
            <path class="white ink" d={`M${x - 2} 114c0-5 1-10 2-10h9c1 0 2.500 4 2.500 10q-6.500 2.500-13.500 0z`} />
            <path class="line strap" d={`M${x - 0.4} 107.500h9.800`} />
          </g>
        )}
      </For>
      <path class="deep ink" d="M20 30C16 45 20 60 25 70q19 5 38 0c5-10 9-25 5-40z" />
      <path class="white ink" d="M36 61h16l2 18h-20z" />
      <path class="skirt ink" d="M34 77h20l6 13q-16 4-32 0z" /><path class="line pleat" d="M37 79l-3 12M41.500 79l-1 13M46.500 79l1 13M51 79l3 12" />
      <path class="white ink" d="M36 60C25 63 17 78 14 93q8 4 15 1 2-16 11-28zM52 60C63 63 71 78 74 93q-8 4-15 1-2-16-11-28z" />
      <path class="line trim" d="M39 67.500q-8 11-10.400 25-6 2.500-13-.300M49 67.500q8 11 10.400 25 6 2.500 13-.300" />
      <path class="line edge" d={arms()[0]} /><path class="line sleeve" d={arms()[0]} />
      <path class="white ink" d="M34 60q10 6 20 0l5 5q-6 5-15 6-9-1-15-6z" />
      <path class="gold" d="M44 64l1.600 3.200 3.400-1.200-1.200 3.400 3.200 1.600-3.200 1.600 1.200 3.400-3.400-1.200-1.600 4.700-1.600-4.700-3.400 1.200 1.200-3.400-3.200-1.600 3.200-1.600-1.200-3.400 3.400 1.200z" /><circle class="deep" cx="44" cy="70.700" r="1.700" />
      <path class="skin ink" d="M21 36c0 16 10 26 23 26s23-10 23-26c0-12-10-19-23-19s-23 7-23 19z" />
      <ellipse class="blush" cx="28" cy="51" rx="3.800" ry="2" /><ellipse class="blush" cx="60" cy="51" rx="3.800" ry="2" />
      <Show when={props.pose !== "rest"} fallback={<path class="line ink lid" d="M28 44q5 4 10 0M50 44q5 4 10 0" />}>
        <g class="eyes">
          <ellipse class="white" cx="33" cy="43" rx="5" ry="6.200" /><ellipse class="white" cx="55" cy="43" rx="5" ry="6.200" />
          <g transform={LOOK[props.pose] ?? ""}>
            <For each={[33, 55]}>{(x) => <><ellipse class="iris" cx={x} cy="43.200" rx="4.100" ry="5.400" /><ellipse class="glow" cx={x} cy="45.400" rx="2.900" ry="3" /><circle class="white" cx={x - 1.4} cy="40.800" r="1.700" /></>}</For>
          </g>
          {/* Highest towards the nose, as the brows: the other way round she frowns. */}
          <path class="line ink lid" d="M27 42.500q3.500-6 11-5.500M61 42.500q-3.500-6-11-5.500" />
        </g>
      </Show>
      <path class={props.pose === "ask" ? "mouth ink" : "line ink"} d={MOUTH[props.pose] ?? "M42 54.500q2-1.300 4 0"} />
      <path class="hair ink" d="M17 38c-4 10-4 17-8 21 4 0 6-1 8-2 0 6 0 11 4 16 5-9 5-22 2-35zM71 38c4 10 4 17 8 21-4 0-6-1-8-2 0 6 0 11-4 16-5-9-5-22-2-35z" />
      <path class="hair ink" d="M17 46C11 21 26 8 44 8s33 13 27 38c-1-7-4-12-7-16 0 4-2 7-4 8-1-5-4-8-7-11-1 6-4 12-10 19 1-7 0-13-2-18-3 6-7 10-13 12 0-3 0-6-.500-8-4 4-8 8-10.500 14z" />
      <path class="line brow" d="M27 34.500q4-.500 8-3.500M61 34.500q-4-.500-8-3.500" />
      <path class="line curl rim" d="M43 9C38-4 50-12 60-4" /><path class="line curl" d="M43 9C38-4 50-12 60-4" /><path class="line shine" d="M34 18q9-4 19 0" />
      <path class="gold" d="M25 59l2 4.500a2 2 0 1 1-4 0zM63 59l2 4.500a2 2 0 1 1-4 0z" />
      <path class="white ink" d="M25 14C17 3 8 3 8 9s8 9 17 5zM25 14c-6 3-12 9-13 17l5-1 3 3c0-7 3-13 8-17z" /><path class="line stripe" d="M11 6.500q-1 3 1 6.500M14.500 26l5 2M16.500 22l4.500 2" />
      <circle class="skin ink" cx={arms()[1][0]} cy={arms()[1][1]} r="4" /><circle class="skin ink" cx={arms()[2][0]} cy={arms()[2][1]} r="4" />
    </svg>
  );
}
