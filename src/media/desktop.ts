/** Computer use on this Mac's desktop with built-in tools only: screencapture + sips for the picture, osascript (JXA CoreGraphics events, System Events keys) for the mouse and keyboard, `open -a` for apps. Coordinates are screen points of the main display (the screenshot is scaled to points, so a pixel in it is a point to click). Needs the user to grant Screen Recording and Accessibility to the process running rhobot once; the tool reports which is missing instead of failing silently. */
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type DesktopAction =
  | { action: "screenshot"; region?: { x: number; y: number; width: number; height: number } }
  | { action: "click"; x: number; y: number; button?: "left" | "right"; double?: boolean }
  | { action: "move"; x: number; y: number }
  | { action: "drag"; x: number; y: number; to_x: number; to_y: number }
  | { action: "scroll"; x: number; y: number; dy: number }
  | { action: "type"; text: string }
  | { action: "key"; key: string }
  | { action: "open_app"; app: string };

const run = (cmd: string, args: string[], timeout = 30_000): Promise<string> =>
  new Promise((resolve, reject) => execFile(cmd, args, { timeout }, (e, out, err) => (e ? reject(new Error(`${cmd} failed: ${String(err || e.message).trim()}`)) : resolve(String(out).trim()))));

const jxa = (code: string): Promise<string> => run("osascript", ["-l", "JavaScript", "-e", code]);

/** JXA prelude: mouse events through CoreGraphics (event types: 1/2 left down/up, 3/4 right down/up, 5 moved, 6 left dragged). */
const MOUSE = `ObjC.import('CoreGraphics');
function ev(t,x,y,b,clicks){const e=$.CGEventCreateMouseEvent(null,t,{x:x,y:y},b||0);if(clicks)$.CGEventSetIntegerValueField(e,1,clicks);$.CGEventPost(0,e);}`;

const num = (v: number, name: string): number => {
  if (!Number.isFinite(v)) throw new Error(`${name} must be a number`);
  return Math.round(v);
};

/** Key names to macOS virtual key codes for System Events `key code`. */
export const KEY_CODES: Record<string, number> = {
  enter: 36, return: 36, tab: 48, space: 49, backspace: 51, delete: 51, escape: 53, esc: 53,
  left: 123, right: 124, down: 125, up: 126, home: 115, end: 119, pageup: 116, pagedown: 121, forwarddelete: 117,
};
const MODS: Record<string, string> = { cmd: "command down", command: "command down", meta: "command down", ctrl: "control down", control: "control down", alt: "option down", option: "option down", shift: "shift down" };

/** "cmd+shift+k" / "Escape" / "a" → an AppleScript System Events statement. Pure, for checks. */
export function keyScript(combo: string): string {
  const parts = combo.split("+").map((p) => p.trim().toLowerCase()).filter(Boolean);
  const key = parts.pop();
  if (!key) throw new Error("key is empty");
  const mods = parts.map((m) => {
    const v = MODS[m];
    if (!v) throw new Error(`unknown modifier "${m}" (use cmd, ctrl, alt, shift)`);
    return v;
  });
  const using = mods.length ? ` using {${mods.join(", ")}}` : "";
  const code = KEY_CODES[key];
  if (code !== undefined) return `tell application "System Events" to key code ${code}${using}`;
  if ([...key].length !== 1) throw new Error(`unknown key "${key}" (names: ${Object.keys(KEY_CODES).join(", ")}, or one character)`);
  return `tell application "System Events" to keystroke ${JSON.stringify(key)}${using}`;
}

async function screenPoints(): Promise<{ width: number; height: number }> {
  const out = await jxa("ObjC.import('AppKit');const f=$.NSScreen.mainScreen.frame;JSON.stringify({width:f.size.width,height:f.size.height})");
  return JSON.parse(out);
}

async function accessibilityTrusted(): Promise<boolean> {
  try {
    return (await jxa("ObjC.import('ApplicationServices');$.AXIsProcessTrusted()")) === "true";
  } catch {
    return false;
  }
}

const NO_ACCESSIBILITY = "Accessibility permission is missing for the process running rhobot, so macOS drops synthetic mouse and key events. The user must allow it once: System Settings > Privacy & Security > Accessibility (x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility), turn on the app that runs rhobot, then retry.";

export async function screenshot(region?: { x: number; y: number; width: number; height: number }): Promise<{ data: string; mimeType: string; width: number; height: number }> {
  const dir = await mkdtemp(join(tmpdir(), "rhobot-desktop-"));
  try {
    const pts = await screenPoints();
    const png = join(dir, "shot.png");
    const args = ["-x", "-m", "-t", "png"];
    if (region) args.push("-R", [region.x, region.y, region.width, region.height].map((v, i) => num(v, ["x", "y", "width", "height"][i]!)).join(","));
    try {
      // Absolute path: /usr/sbin is not on rhobot's PATH under launchd.
      await run("/usr/sbin/screencapture", [...args, png]);
    } catch (e) {
      throw new Error(`${(e as Error).message}. If this is a permission error, the user must allow Screen Recording for the app that runs rhobot: System Settings > Privacy & Security > Screen Recording (x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture).`);
    }
    const width = region ? num(region.width, "width") : Math.round(pts.width);
    const out = join(dir, "shot.jpg");
    await run("sips", ["-s", "format", "jpeg", "-s", "formatOptions", "70", "--resampleWidth", String(width), png, "--out", out]);
    const sz = await run("sips", ["-g", "pixelWidth", "-g", "pixelHeight", out]);
    const g = (k: string) => Number(new RegExp(`${k}:\\s*(\\d+)`).exec(sz)?.[1]);
    return { data: (await readFile(out)).toString("base64"), mimeType: "image/jpeg", width: g("pixelWidth"), height: g("pixelHeight") };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Runs one non-screenshot action; returns a short receipt. */
export async function desktopAct(a: Exclude<DesktopAction, { action: "screenshot" }>): Promise<string> {
  if (a.action === "open_app") {
    await run("open", ["-a", a.app]);
    return `opened ${a.app}`;
  }
  if (!(await accessibilityTrusted())) throw new Error(NO_ACCESSIBILITY);
  switch (a.action) {
    case "click": {
      const x = num(a.x, "x"), y = num(a.y, "y");
      const [down, up, b] = a.button === "right" ? [3, 4, 1] : [1, 2, 0];
      const times = a.double ? 2 : 1;
      let code = `${MOUSE}ev(5,${x},${y});delay(0.05);`;
      for (let i = 1; i <= times; i++) code += `ev(${down},${x},${y},${b},${i});ev(${up},${x},${y},${b},${i});delay(0.05);`;
      await jxa(code);
      return `${a.double ? "double-" : ""}${a.button ?? "left"} click at ${x},${y}`;
    }
    case "move": {
      await jxa(`${MOUSE}ev(5,${num(a.x, "x")},${num(a.y, "y")});`);
      return `moved to ${a.x},${a.y}`;
    }
    case "drag": {
      const x = num(a.x, "x"), y = num(a.y, "y"), tx = num(a.to_x, "to_x"), ty = num(a.to_y, "to_y");
      // Press, hold, move in steps (apps start a drag only after real movement), pause over the target, release.
      await jxa(`${MOUSE}ev(5,${x},${y});delay(0.1);ev(1,${x},${y},0,1);delay(0.3);
for(let i=1;i<=20;i++){ev(6,${x}+(${tx}-${x})*i/20,${y}+(${ty}-${y})*i/20,0);delay(0.03);}
delay(0.4);ev(6,${tx},${ty},0);delay(0.2);ev(2,${tx},${ty},0,1);`);
      return `dragged ${x},${y} → ${tx},${ty}`;
    }
    case "scroll": {
      const x = num(a.x, "x"), y = num(a.y, "y"), dy = num(a.dy, "dy");
      await jxa(`${MOUSE}ev(5,${x},${y});delay(0.05);const s=$.CGEventCreateScrollWheelEvent2(null,0,1,${-dy},0,0);$.CGEventPost(0,s);`);
      return `scrolled ${dy} lines at ${x},${y}`;
    }
    case "type": {
      await run("osascript", ["-e", `tell application "System Events" to keystroke ${JSON.stringify(a.text)}`]);
      return `typed ${a.text.length} chars`;
    }
    case "key": {
      await run("osascript", ["-e", keyScript(a.key)]);
      return `pressed ${a.key}`;
    }
  }
}
