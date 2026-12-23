/**
 * A chart picture from plain numbers: the SVG is drawn here (every word escaped), and a throwaway headless Chrome with
 * scripts off turns it into a PNG. The caller gives data only, never markup or a path, so a guest thread may use it.
 */
import { existsSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

export const CHART_SHAPE = {
  kind: z.enum(["bar", "scatter", "line"]),
  title: z.string().max(80),
  x_label: z.string().max(60).optional(),
  y_label: z.string().max(60).optional(),
  series: z.array(z.object({
    name: z.string().max(40),
    points: z.array(z.object({ x: z.union([z.number(), z.string().max(40)]), y: z.number(), label: z.string().max(40).optional() })).min(1).max(200),
  })).min(1).max(6),
};
export type Chart = z.infer<z.ZodObject<typeof CHART_SHAPE>>;

const W = 1000;
const COLORS = ["#4f7cff", "#ff8a3d", "#2fb380", "#b066e0", "#e0526e", "#7a8699"];
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const num = (v: number) => String(Number(v.toPrecision(6)));
/** Rough text width: a Hangul or other wide letter is about 1em, a Latin one about 0.58em. */
const wide = (s: string, size: number) => [...s].reduce((w, c) => w + (c.charCodeAt(0) > 0x10ff ? 1 : 0.58), 0) * size;

/** Round tick values that cover lo..hi. */
export function ticks(lo: number, hi: number): number[] {
  const span = hi - lo || Math.abs(hi) || 1;
  const raw = span / 5;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? 10 * mag;
  const out: number[] = [];
  for (let i = Math.floor(lo / step); ; i++) {
    out.push(Number((i * step).toPrecision(12)));
    if (i * step >= hi && out.length > 1) return out;
  }
}

const text = (x: number, y: number, s: string, size: number, more = "") => `<text x="${num(x)}" y="${num(y)}" font-size="${size}" ${more}>${esc(s)}</text>`;

/** Throws with what to change when the data does not fit the kind. */
export function chartSvg(c: Chart): { svg: string; height: number } {
  const named = c.series.length > 1;
  const top = named ? 104 : 76;
  const parts: string[] = [text(32, 44, c.title, 26, 'font-weight="700"')];
  if (named) {
    let x = 32;
    c.series.forEach((s, i) => {
      parts.push(`<rect x="${num(x)}" y="66" width="14" height="14" rx="3" fill="${COLORS[i]}"/>`, text(x + 20, 79, s.name, 16));
      x += 44 + wide(s.name, 16);
    });
  }
  const height = c.kind === "bar" ? bars(c, top, parts) : plot(c, top, parts);
  return { height, svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${height}" font-family="'Apple SD Gothic Neo','Noto Sans KR',sans-serif" fill="#22262e"><rect width="${W}" height="${height}" fill="#fff"/>${parts.join("")}</svg>` };
}

/** Horizontal bars from zero: long names stay readable, each bar carries its value. */
function bars(c: Chart, top: number, parts: string[]): number {
  const names = [...new Set(c.series.flatMap((s) => s.points.map((p) => String(p.x))))];
  const ys = c.series.flatMap((s) => s.points.map((p) => p.y));
  if (ys.some((y) => y < 0)) throw new Error("bar needs values of zero or more; use line or scatter for negative ones");
  const max = Math.max(...ys) || 1;
  const left = 48 + Math.min(300, Math.max(...names.map((n) => wide(n, 18))));
  const valueOf = (p: Chart["series"][number]["points"][number]) => p.label ?? num(p.y);
  const right = 28 + Math.max(...c.series.flatMap((s) => s.points.map((p) => wide(valueOf(p), 17))));
  const barH = c.series.length === 1 ? 30 : 22;
  const row = barH * c.series.length + 18;
  names.forEach((name, r) => {
    const y0 = top + r * row;
    parts.push(text(left - 14, y0 + (barH * c.series.length) / 2 + 6, name, 18, 'text-anchor="end"'));
    c.series.forEach((s, i) => {
      const p = s.points.find((q) => String(q.x) === name);
      if (p === undefined) return;
      const w = Math.max(2, (p.y / max) * (W - left - right));
      parts.push(`<rect x="${num(left)}" y="${num(y0 + i * barH)}" width="${num(w)}" height="${barH - 3}" rx="4" fill="${COLORS[i]}"/>`, text(left + w + 8, y0 + i * barH + barH / 2 + 5, valueOf(p), 17, 'font-weight="600"'));
    });
  });
  const bottom = top + names.length * row;
  const axis = c.y_label ?? "";
  if (axis !== "") parts.push(text(left, bottom + 18, axis, 16, 'fill="#5b6472"'));
  return Math.ceil(bottom + (axis === "" ? 16 : 40));
}

/** Points on two axes; a line's x may be names (dates, versions), a scatter's x is a number. */
function plot(c: Chart, top: number, parts: string[]): number {
  const height = 640, left = 92, right = W - 40, bottom = height - 84;
  const all = c.series.flatMap((s) => s.points);
  const names = all.some((p) => typeof p.x === "string") ? [...new Set(all.map((p) => String(p.x)))] : undefined;
  if (names !== undefined && c.kind === "scatter") throw new Error("scatter needs a number for every x; use label for the point's name");
  const xOf = (p: { x: number | string }) => (names === undefined ? (p.x as number) : names.indexOf(String(p.x)));
  const xt = names === undefined ? ticks(Math.min(...all.map(xOf)), Math.max(...all.map(xOf))) : [-0.5, names.length - 0.5];
  const yt = ticks(Math.min(...all.map((p) => p.y)), Math.max(...all.map((p) => p.y)));
  const scale = (t: number[], a: number, b: number) => (v: number) => a + ((v - (t[0] as number)) / ((t.at(-1) as number) - (t[0] as number))) * (b - a);
  const sx = scale(xt, left, right), sy = scale(yt, bottom, top);
  for (const t of yt) parts.push(`<line x1="${left}" x2="${right}" y1="${num(sy(t))}" y2="${num(sy(t))}" stroke="#e6e9ef"/>`, text(left - 12, sy(t) + 5, num(t), 15, 'text-anchor="end" fill="#5b6472"'));
  if (names === undefined) for (const t of xt) parts.push(text(sx(t), bottom + 26, num(t), 15, 'text-anchor="middle" fill="#5b6472"'));
  else {
    const every = Math.ceil((Math.max(...names.map((n) => wide(n, 15))) + 12) / ((right - left) / names.length));
    names.forEach((n, i) => { if (i % every === 0) parts.push(text(sx(i), bottom + 26, n, 15, 'text-anchor="middle" fill="#5b6472"')); });
  }
  if (c.x_label !== undefined) parts.push(text((left + right) / 2, height - 22, c.x_label, 17, 'text-anchor="middle"'));
  if (c.y_label !== undefined) parts.push(text(0, 0, c.y_label, 17, `text-anchor="middle" transform="translate(28 ${(top + bottom) / 2}) rotate(-90)"`));
  /** Boxes already used by dots and labels: a label takes the first free side of its point. */
  const taken = all.map((p) => ({ x: sx(xOf(p)) - 8, y: sy(p.y) - 8, w: 16, h: 16 }));
  c.series.forEach((s, i) => {
    const pts = c.kind === "line" ? [...s.points].sort((a, b) => xOf(a) - xOf(b)) : s.points;
    if (c.kind === "line") parts.push(`<polyline fill="none" stroke="${COLORS[i]}" stroke-width="3" points="${pts.map((p) => `${num(sx(xOf(p)))},${num(sy(p.y))}`).join(" ")}"/>`);
    for (const p of pts) {
      const x = sx(xOf(p)), y = sy(p.y);
      // A long line (hourly values) reads as a curve: only its labelled points keep a dot.
      if (c.kind !== "line" || pts.length <= 30 || p.label !== undefined) parts.push(`<circle cx="${num(x)}" cy="${num(y)}" r="${c.kind === "line" ? 5 : 8}" fill="${COLORS[i]}"/>`);
      if (p.label === undefined) continue;
      const w = wide(p.label, 16), h = 18;
      const spots = [{ x: x + 13, y: y - 9 }, { x: x - 13 - w, y: y - 9 }, { x: x - w / 2, y: y - 31 }, { x: x - w / 2, y: y + 13 }].filter((b) => b.x >= left && b.x + w <= W - 8);
      const box = spots.find((b) => taken.every((t) => b.x + w <= t.x || t.x + t.w <= b.x || b.y + h <= t.y || t.y + t.h <= b.y)) ?? spots[0] ?? { x: W - 8 - w, y: y - 31 };
      taken.push({ ...box, w, h });
      parts.push(text(box.x, box.y + 14, p.label, 16));
    }
  });
  return height;
}

/** Draws the chart and returns the PNG's path (a fresh temp file). */
export async function renderChart(c: Chart): Promise<string> {
  const { svg, height } = chartSvg(c);
  const { CHROME_PATHS } = await import("../browser/hub.ts");
  const executablePath = CHROME_PATHS.find((p) => existsSync(p));
  if (executablePath === undefined) throw new Error("no Chrome/Chromium found; install Google Chrome");
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await (await browser.newContext({ viewport: { width: W, height }, deviceScaleFactor: 2, javaScriptEnabled: false, offline: true })).newPage();
    await page.setContent(`<body style="margin:0">${svg}</body>`);
    const out = join(await mkdtemp(join(tmpdir(), "rhobot-chart-")), "chart.png");
    await writeFile(out, await page.screenshot({ type: "png" }));
    return out;
  } finally {
    await browser.close().catch(() => {});
  }
}
