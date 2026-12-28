/**
 * Click a video in the conversation to watch it in a window of its own over the panel, after IINA: nothing but the
 * picture, with the title and the controls over it only while the pointer moves there or it is paused.
 * The window is on the page, not in the conversation: it plays on while the user goes to another one. Another video
 * opens in the same window, where the user has it. Dragged by any part of the picture, sized by a corner.
 * Keys, while it has the focus: space, arrows (5 s, volume), [ ] (speed), m, f, Escape (closes).
 */
import type Hls from "hls.js";

const HIDE = 1800;
const MARGIN = 8;
const MIN = 260;
const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];
const ICON = {
  play: "M7 4.500v15l12.500-7.500z",
  pause: "M6.500 4.500h4v15h-4zM13.500 4.500h4v15h-4z",
  sound: "M4 9.500v5h3.500L12 18.500v-13L7.500 9.500zM15 8.500a5 5 0 0 1 0 7l1.200 1.200a6.700 6.700 0 0 0 0-9.400z",
  mute: "M4 9.500v5h3.500L12 18.500v-13L7.500 9.500zM15 9.500l1-1 5 5-1 1zM20 8.500l1 1-5 5-1-1z",
  pip: "M3 5h18v14H3zM5 7v10h14V7zM12 11.500h6v4.500h-6z",
  full: "M4 4h6v2H6v4H4zM14 4h6v6h-2V6h-4zM4 14h2v4h4v2H4zM18 14h2v6h-6v-2h4z",
};

export const clock = (s: number) => {
  const t = Number.isFinite(s) ? Math.floor(s) : 0;
  const [h, m, sec] = [Math.floor(t / 3600), Math.floor(t / 60) % 60, String(t % 60).padStart(2, "0")];
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
};

/** Loads that fail in a row before the player gives up: about 20 s, longer than a restart of the host takes. */
const TRIES = 10;
const RETRY = 2000;
/**
 * What to do when a video stopped with an error: what a fresh request for the file answers (0: nothing answered) tells a
 * host that is restarting from a file that is gone or that the browser cannot play. The error alone does not: a load
 * that met the restart also ends as "not supported", so only loads that failed while the host was answering (`fresh`:
 * asked right after the error, not after a wait) count against the video. A string is what to tell the user, for good.
 */
export function errorJudge() {
  let failed = 0;
  let refused = 0;
  return {
    reset: () => void (failed = refused = 0),
    next: (code: number, status: number, fresh: boolean): "load" | "wait" | string => {
      failed++;
      if (status === 404) return "영상 파일이 없어졌어";
      const ok = status >= 200 && status < 300;
      if (ok && fresh && code !== 2 && ++refused > 1) return "이 브라우저가 못 여는 영상이야";
      if (failed >= TRIES) return "영상을 받다가 끊겼어. 영상을 다시 누르면 이어서 틀게";
      return ok ? "load" : "wait";
    },
  };
}

export function installPlayer() {
  document.addEventListener("click", (e) => {
    const link = (e.target as Element | null)?.closest?.("a.film");
    if (!(link instanceof HTMLAnchorElement) || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey) return;
    e.preventDefault();
    watch(link.href, link.dataset["name"] ?? "", link.dataset["stream"]);
  });
}

let shown: { load: (src: string, name: string, stream: string | undefined) => void } | undefined;
const watch = (src: string, name: string, stream: string | undefined) => (shown ??= build()).load(src, name, stream);

/** hls.js, once the host says the video is cut for streaming. Undefined: play the file itself. */
async function streamer(stream: string | undefined): Promise<typeof Hls | undefined> {
  if (stream === undefined || !(await fetch(stream).then((r) => r.ok, () => false))) return undefined;
  const at: string = "/hls.js";
  const lib = await (import(at) as Promise<{ default: typeof Hls }>).then((m) => m.default, () => undefined);
  return lib?.isSupported() === true ? lib : undefined;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, ...inside: Node[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = cls;
  node.append(...inside);
  return node;
}

function build() {
  const video = el("video", "");
  video.playsInline = true;
  const title = el("span", "film-title");
  const said = el("p", "film-said");
  said.setAttribute("role", "status");
  const box = el("section", "film-win");
  box.tabIndex = -1;

  const button = (label: string, icon: string | undefined, run: () => void) => {
    const b = el("button", "");
    b.type = "button";
    const face = (d: string, name: string) => {
      b.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" fill-rule="evenodd" aria-hidden="true"><path d="${d}"/></svg>`;
      b.title = name;
      b.setAttribute("aria-label", name);
    };
    if (icon !== undefined) face(icon, label);
    else {
      b.title = label;
      b.setAttribute("aria-label", label);
    }
    b.addEventListener("click", (e) => {
      run();
      // After a press of the pointer the keys are the player's again; with the keyboard the focus stays where it was.
      if (e.detail > 0) box.focus();
    });
    return { b, face };
  };
  const slider = (label: string, max: number, set: (v: number) => void) => {
    const r = el("input", "");
    r.type = "range";
    r.min = "0";
    r.max = String(max);
    r.step = "any";
    r.setAttribute("aria-label", label);
    r.addEventListener("input", () => set(Number(r.value)));
    r.addEventListener("pointerup", () => box.focus());
    return r;
  };
  const fill = (r: HTMLInputElement, v: number) => {
    r.value = String(v);
    r.style.setProperty("--at", `${Number(r.max) > 0 ? (v / Number(r.max)) * 100 : 0}%`);
  };

  const toggle = () => void (video.paused ? video.play().catch(() => {}) : video.pause());
  const seek = (t: number) => {
    video.currentTime = Math.min(Math.max(0, t), Number.isFinite(video.duration) ? video.duration : 0);
    tell();
  };
  const faster = (by: number) => {
    video.playbackRate = SPEEDS[SPEEDS.indexOf(video.playbackRate) + by] ?? video.playbackRate;
  };
  const full = () => void (document.fullscreenElement === box ? document.exitFullscreen() : box.requestFullscreen()).catch(() => {});
  const louder = (by: number) => {
    video.muted = false;
    video.volume = Math.min(1, Math.max(0, video.volume + by));
  };

  const close = button("닫기", undefined, () => shut());
  close.b.className = "film-close";
  close.b.textContent = "×";
  const play = button("재생", ICON.play, toggle);
  const sound = button("소리 끄기", ICON.sound, () => (video.muted = !video.muted));
  const loud = slider("음량", 1, (v) => { video.muted = false; video.volume = v; });
  loud.className = "film-loud";
  const speed = button("재생 속도", undefined, () => (SPEEDS.at(-1) === video.playbackRate ? (video.playbackRate = SPEEDS[0] as number) : faster(1)));
  const fullscreen = button("전체 화면", ICON.full, full);
  const now = el("time", "");
  const end = el("time", "");
  const line = slider("재생 위치", 0, seek);
  const right = el("div", "film-side", speed.b);
  if (document.pictureInPictureEnabled) right.append(button("화면 속 화면", ICON.pip, () => void (document.pictureInPictureElement ? document.exitPictureInPicture() : video.requestPictureInPicture()).catch(() => {})).b);
  right.append(fullscreen.b);
  const controls = el("div", "film-osc", el("div", "film-row", el("div", "film-side", sound.b, loud), play.b, right), el("div", "film-row", now, line, end));
  const corners = ["nw", "ne", "sw", "se"].map((c) => {
    const i = el("i", `film-corner ${c}`);
    i.dataset["corner"] = c;
    return i;
  });
  box.append(video, said, el("div", "film-bar", close.b, title), controls, ...corners);

  // Where the window is; its height follows the picture's shape.
  let shape = 16 / 9;
  let place: { x: number; y: number; w: number } | undefined;
  const put = (x: number, y: number, width: number) => {
    const w = Math.max(Math.min(MIN, innerWidth - 2 * MARGIN), Math.min(width, innerWidth - 2 * MARGIN, (innerHeight - 2 * MARGIN) * shape));
    place = { x: Math.min(Math.max(MARGIN, x), Math.max(MARGIN, innerWidth - MARGIN - w)), y: Math.min(Math.max(MARGIN, y), Math.max(MARGIN, innerHeight - MARGIN - w / shape)), w };
    box.style.cssText = `left:${place.x}px;top:${place.y}px;width:${w}px;height:${w / shape}px`;
  };
  const fit = () => {
    if (place === undefined) {
      const w = Math.min(960, innerWidth * 0.6, innerHeight * 0.65 * shape);
      return put((innerWidth - w) / 2, (innerHeight - w / shape) / 2, Math.max(w, Math.min(MIN * 1.4, innerWidth - 2 * MARGIN)));
    }
    // A picture of another shape takes about as much room, around the same middle.
    const [cx, cy] = [place.x + place.w / 2, place.y + box.offsetHeight / 2];
    const w = Math.sqrt(place.w * box.offsetHeight * shape);
    put(cx - w / 2, cy - w / shape / 2, w);
  };

  let idle: ReturnType<typeof setTimeout> | undefined;
  const wake = () => {
    box.classList.remove("idle");
    clearTimeout(idle);
    idle = setTimeout(() => {
      const at = document.activeElement;
      // Someone on the controls with the keyboard sees where they are.
      if (!video.paused && !(at !== box && box.contains(at))) box.classList.add("idle");
    }, HIDE);
  };
  const tell = () => {
    const whole = Number.isFinite(video.duration) ? video.duration : 0;
    line.max = String(whole);
    fill(line, video.currentTime);
    line.setAttribute("aria-valuetext", clock(video.currentTime));
    now.textContent = clock(video.currentTime);
    end.textContent = clock(whole);
  };
  const tellSound = () => {
    const off = video.muted || video.volume === 0;
    sound.face(off ? ICON.mute : ICON.sound, off ? "소리 켜기" : "소리 끄기");
    fill(loud, off ? 0 : video.volume);
  };
  const tellSpeed = () => (speed.b.textContent = `${video.playbackRate}×`);
  const tellPlay = () => {
    if (video.paused) play.face(ICON.play, "재생");
    else play.face(ICON.pause, "멈춤");
    wake();
  };
  for (const on of ["play", "pause", "ended"]) video.addEventListener(on, tellPlay);
  for (const on of ["timeupdate", "durationchange", "seeked"]) video.addEventListener(on, tell);
  video.addEventListener("volumechange", tellSound);
  video.addEventListener("ratechange", tellSpeed);
  video.addEventListener("loadedmetadata", () => {
    if (video.videoWidth > 0) shape = video.videoWidth / video.videoHeight;
    fit();
    if (cut !== undefined) video.currentTime = cut.at;
    cut = undefined;
  });

  /** Where the video was when its connection broke, until it is loaded again. */
  let cut: { at: number; playing: boolean } | undefined;
  const judge = errorJudge();
  let broke = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const start = (src: string) => {
    clearTimeout(retry);
    said.textContent = "받는 중…";
    video.src = src;
    if (cut?.playing !== false) void video.play().catch(() => {});
  };
  /** The video in the window, by the address of its file: while it streams, video.src is not that. */
  let current: string | undefined;
  let hls: Hls | undefined;
  const unstream = () => {
    hls?.destroy();
    hls = undefined;
  };
  const open = async (src: string, stream: string | undefined) => {
    unstream();
    clearTimeout(retry);
    video.pause();
    said.textContent = "받는 중…";
    const lib = await streamer(stream);
    // Closed, or another video, meanwhile.
    if (current !== src) return;
    if (lib === undefined || stream === undefined) return start(src);
    // A restart of the host is waited out by asking again; the default gives up on a piece sooner than that.
    const again = { maxNumRetry: 8, retryDelayMs: 500, maxRetryDelayMs: 4000 };
    const it = (hls = new lib({ startPosition: cut?.at ?? -1, backBufferLength: 60, fragLoadPolicy: { default: { maxTimeToFirstByteMs: 10_000, maxLoadTimeMs: 60_000, timeoutRetry: again, errorRetry: again } } }));
    let mended = false;
    it.on(lib.Events.MANIFEST_PARSED, () => { if (cut?.playing !== false) void video.play().catch(() => {}); });
    it.on(lib.Events.ERROR, (_, e) => {
      if (!e.fatal || hls !== it) return;
      if (e.type === lib.ErrorTypes.MEDIA_ERROR && !mended) {
        mended = true;
        return it.recoverMediaError();
      }
      // What the stream cannot do the file may, and its own errors tell the user what is wrong.
      cut = { at: video.currentTime, playing: !video.paused };
      unstream();
      start(src);
    });
    it.loadSource(stream);
    it.attachMedia(video);
  };
  // A restart of the host (each deploy) breaks the connection: the video is taken up again where it was.
  const revive = async (fresh: boolean) => {
    const src = video.src;
    const status = await fetch(src, { headers: { Range: "bytes=0-0" } }).then((r) => r.status, () => 0);
    // Closed, another video, or pressed again meanwhile.
    if (video.src !== src || video.error === null) return;
    const next = judge.next(video.error.code, status, fresh);
    if (next === "load") return start(src);
    said.textContent = next === "wait" ? "연결이 끊겨서 다시 잇는 중…" : next;
    if (next === "wait") retry = setTimeout(() => void revive(false), RETRY);
    wake();
  };
  video.addEventListener("error", () => {
    // hls.js tells of its own errors.
    if (hls !== undefined) return;
    cut ??= { at: video.currentTime, playing: !video.paused };
    broke = cut.at;
    void revive(true);
  });
  video.addEventListener("waiting", () => (said.textContent = "받는 중…"));
  for (const on of ["canplay", "playing"]) video.addEventListener(on, () => (said.textContent = ""));
  // Only getting past the place counts as mended: a spot that cannot be decoded loads again well and breaks again.
  video.addEventListener("timeupdate", () => { if (video.error === null && video.currentTime > broke + 1) judge.reset(); });

  let held: { px: number; py: number; from: { x: number; y: number; w: number }; corner: string | undefined; picture: boolean; moved: boolean } | undefined;
  /** The last press was one on the picture that moved nothing. */
  let pressed = false;
  box.addEventListener("pointerdown", (e) => {
    const t = e.target as Element;
    if (e.button !== 0 || place === undefined || t.closest(".film-osc,button")) return;
    held = { px: e.clientX, py: e.clientY, from: place, corner: t.closest<HTMLElement>("[data-corner]")?.dataset["corner"], picture: t.closest(".film-bar,[data-corner]") === null, moved: false };
    box.setPointerCapture(e.pointerId);
  });
  box.addEventListener("pointermove", (e) => {
    wake();
    if (held === undefined || document.fullscreenElement === box) return;
    const [dx, dy] = [e.clientX - held.px, e.clientY - held.py];
    if (!held.moved && Math.hypot(dx, dy) < 4) return;
    held.moved = true;
    const { from, corner } = held;
    if (corner === undefined) return put(from.x + dx, from.y + dy, from.w);
    // The corner across from the one held stays where it is.
    const [left, up] = [corner.endsWith("w"), corner.startsWith("n")];
    const [ax, ay] = [left ? from.x + from.w : from.x, up ? from.y + from.w / shape : from.y];
    const [roomX, roomY] = [left ? ax - MARGIN : innerWidth - MARGIN - ax, up ? ay - MARGIN : innerHeight - MARGIN - ay];
    const w = Math.max(MIN, Math.min(from.w + (left ? -dx : dx), roomX, roomY * shape));
    put(left ? ax - w : ax, up ? ay - w / shape : ay, w);
  });
  const drop = () => {
    pressed = held?.picture === true && !held.moved;
    held = undefined;
  };
  box.addEventListener("pointerup", drop);
  box.addEventListener("pointercancel", drop);
  box.addEventListener("pointerleave", () => { if (!video.paused && held === undefined) box.classList.add("idle"); });
  // The box holds the pointer from the press on, so where a click was is known from its press.
  const onPicture = (e: MouseEvent) => pressed && (e.target as Element).closest(".film-osc,button") === null;
  box.addEventListener("click", (e) => { if (onPicture(e)) toggle(); });
  box.addEventListener("dblclick", (e) => { if (onPicture(e)) full(); });
  box.addEventListener("focusin", wake);
  box.addEventListener("keydown", (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const t = e.target as Element;
    if ((t.matches("button") && (e.key === " " || e.key === "Enter")) || (t.matches("input") && e.key.startsWith("Arrow"))) return;
    const does = ({
      " ": toggle, ArrowLeft: () => seek(video.currentTime - 5), ArrowRight: () => seek(video.currentTime + 5),
      ArrowUp: () => louder(0.05), ArrowDown: () => louder(-0.05), "[": () => faster(-1), "]": () => faster(1),
      m: () => (video.muted = !video.muted), f: full, Escape: () => { if (document.fullscreenElement !== box) shut(); },
    } as Record<string, () => void>)[e.key];
    if (does === undefined) return;
    e.preventDefault();
    e.stopPropagation();
    wake();
    does();
  });
  const resized = () => { if (place !== undefined && document.fullscreenElement !== box) put(place.x, place.y, place.w); };
  addEventListener("resize", resized);

  const shut = () => {
    clearTimeout(idle);
    clearTimeout(retry);
    removeEventListener("resize", resized);
    current = undefined;
    unstream();
    video.pause();
    // Lets go of the connection, which else goes on filling the buffer.
    video.removeAttribute("src");
    video.load();
    box.remove();
    shown = undefined;
    // A reload to a new build waited for this (api.ts).
    dispatchEvent(new Event("film-closed"));
  };
  return {
    load: (src: string, name: string, stream: string | undefined) => {
      title.textContent = name;
      box.setAttribute("aria-label", name === "" ? "영상" : name);
      if (!box.isConnected) document.body.append(box);
      const other = current !== src;
      current = src;
      if (other || (video.error !== null && hls === undefined)) {
        // The same video after it broke goes on from where it was.
        cut = other || cut === undefined ? undefined : { ...cut, playing: true };
        judge.reset();
        void open(src, stream);
        fit();
      } else void video.play().catch(() => {});
      for (const t of [tell, tellSound, tellSpeed, tellPlay]) t();
      box.focus();
    },
  };
}
