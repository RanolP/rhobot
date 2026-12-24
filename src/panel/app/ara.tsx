import { For, Show } from "solid-js";

/** What she is seen doing. Each says something true of rhobot: a tool in use, thinking, an open question to the user, nothing; move: arranging the windows. */
export type Pose = "work" | "think" | "ask" | "rest" | "move";

/** The size she is shown at; she is drawn on 240 x 320. The form she sits on hides the lowest quarter, her legs (panel.ts .wk-who). */
const ARA_W = 102;

/** An arm as two bones, in degrees: the upper one from hanging straight down, the lower one from the upper; + is away from her body. */
type Arm = readonly [shoulder: number, elbow: number];
const LAP: Arm = [24, -64];
/** By pose: the arm on the left of the picture, then the one on the right. */
const ARMS: Record<Pose, readonly [Arm, Arm]> = { work: [LAP, LAP], think: [LAP, [14, -166]], ask: [LAP, [60, 80]], rest: [LAP, LAP], move: [LAP, LAP] };
/** Reaching for a window: the arm on its side stretched out to it. Higher up her short arm would be lost against her face, further down behind the form. */
const reach = (to: number): Arm => [Math.min(112, Math.max(80, Math.abs(to))), 8];
/** How far her head leans, in degrees, and where she looks: at the windows' work, up in thought, to where she reaches, else at the user. */
const LEAN: Partial<Record<Pose, number>> = { work: -1, think: 4, ask: -3, move: 5 };
const LOOK: Partial<Record<Pose, readonly [number, number]>> = { work: [-3, -3], think: [4, -4], move: [5, -4] };

const FACE = "M57 108C55 140 80 168 120 169C160 168 185 140 183 108C180 70 152 50 120 50S60 70 57 108z";
const EYE = "M76 124C78 112 90 108 102 112C109 115 110 126 106 137C100 145 86 145 80 138C77 134 76 129 76 124z";
/** Eyes are drawn smaller than a chibi's are. */
const BIG = "translate(-18 -16) scale(1.15)";
const UPPER = "M-6.5 16C-9 9-8-3 0-4C8-3 9 9 6.5 16z";
const LOWER = "M-6.5-1C-7 7-12 15-14 21Q0 28 14 21C12 14 7 7 6.5-1A6.5 6.500 0 0 0-6.500-1z";
/** The other side of what is the same on both. */
const FLIP = "translate(240 0) scale(-1 1)";
const SIDES = ["", FLIP];

/** Colours that run from one to another, by the class that is filled with them (panel.ts .wk-bot): direction, then the stops. */
const FILLS: readonly (readonly [string, readonly [number, number, number, number], readonly (readonly [number, string])[]])[] = [
  ["hair", [0, 0, 0, 1], [[0, "#bb45ad"], [0.55, "#a1329a"], [1, "#822888"]]],
  ["tail", [0.8, 0, 0.2, 1], [[0, "#8c2888"], [0.6, "#8a2a86"], [1, "#d467bf"]]],
  ["skin", [0, 0, 0, 1], [[0, "#ffe2d6"], [1, "#fff0e8"]]],
  ["iris", [0, 0, 0, 1], [[0, "#4a1048"], [0.5, "#a82a78"], [1, "#f27ab8"]]],
  ["gold", [0, 0, 1, 1], [[0, "#ffe98f"], [0.5, "#f4b52e"], [1, "#d98a1c"]]],
  ["tights", [0, 0, 1, 0], [[0, "#4a2a4e"], [0.5, "#7a4264"], [1, "#4a2a4e"]]],
];

function Sleeve(props: { arm: Arm }) {
  const upper = () => ({ transform: `translate(94px,182px) rotate(${props.arm[0]}deg)` });
  const lower = () => ({ transform: `translate(0px,15px) rotate(${props.arm[1]}deg)` });
  return (
    <g class="bone" style={upper()}>
      <path class="white ink" d={UPPER} />
      <g class="bone" style={lower()}>
        <path class="skin ink" d="M-5.5 18C-9 25-8 33-1 34C7 34 9 26 5.5 18z" /><path class="line finger" d="M1 33v-4" />
        <path class="white ink" d={LOWER} />
      </g>
      {/* Both once more without their outline, so no line runs across the elbow. */}
      <path class="white" d={UPPER} />
      <g class="bone" style={lower()}>
        <path class="white" d={LOWER} /><path class="fold" d="M-11.5 16.5Q0 23 11.5 16.5L13.5 21Q0 27.5-13.5 21z" /><path class="line hem" d="M-13.5 21Q0 27.5 13.5 21" />
      </g>
    </g>
  );
}

/**
 * rhobot as the user meets it on the canvas: Ara of the visual novel "정령없는 정령사" (The Spiritless Shaman, TALESshop),
 * drawn after the game's own art. What makes her her, so a redraw keeps it: purple hair in a messy high ponytail with a
 * striped white ribbon, one long stray hair, magenta eyes under worried brows, drop earrings, the white hooded cloak
 * with its gold sun over a plain pleated uniform, dark tights. Timid: a small raised hand, no big wave or grin. No
 * magic around her either: there are no spirits here for her to use.
 *
 * A chibi, two heads tall: a round head wider than her body, big low eyes, short limbs that taper to small round hands
 * and shoes. Put together as a Live2D or Spine figure is, in parts that turn at their joints: a pose is a set of angles
 * the parts ease to, breath runs from her body to her head, and her hair comes after both.
 *
 * arm: while she moves a window, the way to it in degrees from straight down, less than 0 to the left.
 */
export function Ara(props: { pose: Pose; arm: number | undefined; onClick: () => void }) {
  /** Which side she turns to: the left only while the window she moves is there. */
  const turn = () => (props.pose === "move" && (props.arm ?? 0) < 0 ? -1 : 1);
  const arms = () => {
    const [left, right] = ARMS[props.pose];
    const to = props.arm;
    return props.pose !== "move" || to === undefined ? [left, right] as const : to < 0 ? [reach(to), right] as const : [left, reach(to)] as const;
  };
  const lean = () => ({ transform: `rotate(${(LEAN[props.pose] ?? 0) * turn()}deg)` });
  const look = (by: number) => {
    const [x, y] = LOOK[props.pose] ?? [0, 0];
    return { transform: `translate(${x * by * turn()}px,${y * by}px)` };
  };
  return (
    <svg class={`wk-bot ${props.pose}${turn() < 0 ? " left" : ""}`} viewBox="0 0 240 320" width={ARA_W} height={(ARA_W * 4) / 3} aria-hidden="true" onClick={() => props.onClick()}>
      <defs>
        <For each={FILLS}>
          {([name, [x1, y1, x2, y2], stops]) => (
            <linearGradient id={`ara-${name}`} x1={x1} y1={y1} x2={x2} y2={y2}><For each={stops}>{([at, color]) => <stop offset={at} stop-color={color} />}</For></linearGradient>
          )}
        </For>
        <clipPath id="ara-eyes"><path d={EYE} transform={BIG} /><path d={EYE} transform={`${FLIP} ${BIG}`} /></clipPath>
        <clipPath id="ara-face"><path d={FACE} /></clipPath>
      </defs>
      <g class="head" style={lean()}>
        <g class="trail"><g class="pony">
          <path class="tail ink" d="M72 46C54 18 18 28 10 64C3 92 14 108 6 132C2 146-6 152-14 155C-2 160 10 156 17 148C15 168 18 184 4 202C24 200 38 186 40 170C46 182 47 194 40 208C60 194 66 170 58 146C51 122 56 98 76 72z" />
          <path class="dim" d="M66 50C44 46 28 66 26 94C25 118 32 134 24 160C38 140 38 122 38 100C40 80 50 66 68 62zM70 64C54 78 46 100 48 124C49 146 57 160 48 190C64 170 60 146 56 126C54 104 60 88 74 74z" />
          <path class="line shine" d="M20 66C14 84 23 98 20 116M46 38C35 40 28 46 24 55" /><path class="tail ink" d="M70 46C60 22 38 14 20 24C40 26 48 36 56 50z" />
        </g></g>
        <path class="hair ink" d="M58 96C46 128 54 148 50 166C60 171 72 169 80 163H160C168 169 180 171 190 166C186 148 194 128 182 96z" />
        <path class="deep" d="M62 110C54 138 62 152 59 163C68 166 76 164 82 158H158C164 164 172 166 181 163C178 152 186 138 178 110z" />
      </g>
      <path class="lining ink" d="M100 176C80 192 70 218 68 238Q120 254 172 238C170 218 160 192 140 176z" />
      <For each={SIDES}>
        {(side) => (
          <g transform={side}>
            <path class="tights ink" d="M94 230C90 246 97 260 99 274H113C115 260 120 248 118 230z" />
            <path class="white ink" d="M98 272C91 276 85 283 85 289C85 296 94 297 102 297C111 297 117 295 116 287C116 281 115 276 114 272Q106 277 98 272z" />
            <path class="fold" d="M87 290Q101 294 114.5 289Q114 295 102 295.5Q88 295.5 87 290z" /><path class="line strap" d="M96 278Q106 284 115 279" />
          </g>
        )}
      </For>
      <g class="body">
        <path class="skirt ink" d="M100 204C94 218 86 232 85 243Q102 251 120 249Q138 251 155 243C154 232 146 218 140 204z" /><path class="line pleat" d="M107 214L98 246M116 214L113 248M124 214L127 248M133 214L142 246" />
        <For each={SIDES}>
          {(side) => (
            <g transform={side}>
              <path class="white ink" d="M102 172C84 182 72 208 67 234C65 242 72 245 80 245C87 245 92 243 93 236C96 218 104 200 118 190z" />
              <path class="fold" d="M88 200C82 212 77 228 76 243L84 243C85 228 89 212 95 202z" />
              <path class="line trim" d="M115 193C102 204 95 220 92 237C91 242 86 243.5 80 243.5C73 243.5 68 241 68.5 236" />
            </g>
          )}
        </For>
        <path class="plum ink" d="M92 156H148L146 184Q120 200 94 184z" />
      </g>
      <g class="head" style={lean()}>
        <path class="skin ink" d={FACE} />
        {/* What the fringe throws on her face. */}
        <path class="shade" clip-path="url(#ara-face)" d="M50 50H190V116C184 104 176 98 168 95C168 108 162 118 155 124C154 112 148 100 143 95C139 114 129 128 113 138C117 126 117 114 114 101C108 111 99 118 89 122C92 113 93 105 92 97C84 114 74 126 58 134z" />
        <g class="bone" style={look(0.6)}>
          <ellipse class="blush" cx="77" cy="149" rx="11" ry="6" /><ellipse class="blush" cx="163" cy="149" rx="11" ry="6" /><path class="line hatch" d="M73 151l3-5M79 151l3-5M158 151l3-5M164 151l3-5" />
          <Show when={props.pose !== "rest"} fallback={<For each={SIDES}>{(side) => <g transform={side}><path class="lash" transform={BIG} d="M75 128C84 138 100 138 110 129C100 134 88 133 81 128L76 132zM80 133l-5 5 9-2z" /></g>}</For>}>
            <g class="eyes">
              <For each={SIDES}>{(side) => <g transform={side}><path class="white" d={EYE} transform={BIG} /></g>}</For>
              <g clip-path="url(#ara-eyes)">
                <path class="dusk" d="M60 100h120v17q-60-7-120 0z" />
                <g class="bone" style={look(1)}>
                  {/* Lit from one side, so not mirrored. */}
                  <For each={[0, 62]}>
                    {(x) => (
                      <g transform={`translate(${x} 0) ${BIG}`}>
                        <ellipse class="iris" cx="93" cy="127" rx="12" ry="15.5" /><ellipse class="pupil" cx="93" cy="126" rx="4.8" ry="6.8" /><path class="glow" d="M85 134q8 7 16 0q-3 8-8 8t-8-8z" />
                        <ellipse class="white" cx="88" cy="119.5" rx="4.3" ry="5" /><circle class="white" cx="98" cy="133" r="2.2" />
                      </g>
                    )}
                  </For>
                </g>
              </g>
              <For each={SIDES}>
                {(side) => <g transform={side}><g transform={BIG}><path class="lash" d="M71 128C70 113 82 103.5 97 105C105 106 111 111 113 118C105 113 95 111 87 114C81 116 78 122 78 128L73 125L75 131z" /><path class="line under" d="M84 141.5q8 4 16 1" /></g></g>}
              </For>
            </g>
          </Show>
          <path class="line nose" d="M119.5 145l1 1" />
          <Show when={props.pose === "ask"} fallback={<path class="line lip" d={props.pose === "think" ? "M116 156q4-3.5 8 0" : "M114 154q3 3 6 0q3 3 6 0"} />}>
            <path class="mouth ink" d="M115 153q5-3 10 0q-.5 7-5 7t-5-7z" />
          </Show>
        </g>
        <For each={SIDES}>
          {(side) => (
            <g transform={side}>
              <g class="lock"><path class="hair ink" d="M57 98C45 118 49 140 38 156C49 157 56 152 61 145C59 157 61 168 69 177C77 162 75 138 65 114z" /><path class="line strand" d="M56 116C54 134 60 146 66 162" /></g>
              <path class="gold" d="M80 163l4.5 9a4.5 4.5 0 1 1-9 0z" />
            </g>
          )}
        </For>
        <path class="hair ink stray" d="M112 40C98 4 128-16 158 6C140-4 122 6 130 40z" />
        <path class="hair ink" d="M54 118C40 66 72 27 121 27C170 27 202 66 187 116C188 126 193 133 203 136C192 141 181 137 174 126C176 110 172 97 164 86C164 100 160 111 153 118C152 105 148 93 142 84C139 104 130 121 113 131C118 118 118 105 114 90C108 102 99 110 88 116C92 105 93 96 92 86C85 101 75 112 61 120C54 129 46 132 36 130C46 127 51 123 54 118z" />
        <path class="line strand" d="M119 34C108 46 99 62 95 80M124 34C120 52 117 68 115 86M130 34C139 48 143 64 143 78M137 35C152 46 162 64 165 82" />
        <path class="lit" d="M78 66C96 52 146 52 166 66C168 70 165 73 161 71C142 61 102 61 84 71C79 73 76 70 78 66z" />
        {/* Highest towards the nose: the other way round she frowns. Over the fringe, as the game draws them. */}
        <path class="line brow" d="M75 104q11-1 19-8M165 104q-11-1-19-8" />
        <path class="white ink" d="M70 54C54 30 34 27 27 35C31 45 29 53 35 61C46 65 59 62 70 54zM70 56C50 60 36 74 32 95L43 91L49 100C53 82 62 70 76 62z" />
        <path class="fold" d="M69 54C57 48 46 46 33 50L35 59C46 63 59 61 69 54zM68 62C56 70 49 80 46 94L49 97C53 82 62 72 74 64z" />
        <path class="line stripe" d="M34 34q3 12 5 27M39 33q4 13 6 28M36 84l14 6M39 78l14 7" /><rect class="white ink" x="63" y="47" width="17" height="17" rx="7" />
      </g>
      {/* Her arms go over her face, for the hand at her chin; the hood lies over her shoulders. */}
      <g class="body">
        <Sleeve arm={arms()[0]} /><g transform={FLIP}><Sleeve arm={arms()[1]} /></g>
        <path class="white ink" d="M92 168C80 172 78 182 84 188C96 192 108 194 120 202C132 194 144 192 156 188C162 182 160 172 148 168C142 178 130 184 120 188C110 184 98 178 92 168z" />
        <path class="line hem" d="M93 169.5C99 179 110 184.5 120 188.5C130 184.5 141 179 147 169.5" /><path class="line cord" d="M88 188Q104 206 120 201Q136 206 152 188" />
        <path class="gold" d="M120 189l3 6.700 6.700-3.800-2.300 7.300 7.300 2.400-7.300 2.900 2.900 6.700-6.700-2.900-3.600 10.900-3.600-10.900-6.700 2.900 2.900-6.700-7.300-2.900 7.300-2.400-2.300-7.300 6.700 3.800z" />
        <circle class="plum" cx="120" cy="202" r="3.2" /><circle class="white" cx="119" cy="201" r="1" />
      </g>
    </svg>
  );
}
