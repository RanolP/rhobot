/** One layout problem the lint found on a page: what kind, where (a short CSS path), its box and a bit of its text. */
export type UiFinding = { kind: string; where: string; detail: string; box?: [number, number, number, number] };

/**
 * Runs inside the page (page.evaluate): the layout problems a person notices at a glance but a text snapshot hides.
 * Self-contained on purpose, since Playwright sends only this function's source to the page.
 * mobile: also flag tap targets smaller than a finger.
 */
export function lintPage(mobile: boolean): UiFinding[] {
  const out: UiFinding[] = [];
  const W = window.innerWidth;
  const H = window.innerHeight;
  const path = (el: Element): string => {
    const parts: string[] = [];
    let e: Element | null = el;
    while (e && e !== document.body && parts.length < 4) {
      const id = e.id ? `#${e.id}` : "";
      const cls = typeof e.className === "string" && e.className.trim() ? `.${e.className.trim().split(/\s+/).slice(0, 2).join(".")}` : "";
      parts.unshift(`${e.tagName.toLowerCase()}${id}${cls}`);
      if (id) break;
      e = e.parentElement;
    }
    return parts.join(" > ");
  };
  const snippet = (el: Element) => ((el as HTMLElement).innerText ?? el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 60);
  const box = (r: DOMRect): [number, number, number, number] => [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)];
  const visible = (el: Element) => {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    const s = getComputedStyle(el);
    return s.visibility !== "hidden" && s.display !== "none" && Number(s.opacity) > 0.05;
  };
  /** Inside a scroll container, overflow is the container's business, not the page's. */
  const scrolled = (el: Element) => {
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      const s = getComputedStyle(p);
      if (/(auto|scroll)/.test(s.overflowX)) return true;
    }
    return false;
  };
  const all = [...document.body.querySelectorAll("*")].filter((el) => !["SCRIPT", "STYLE", "TEMPLATE", "NOSCRIPT"].includes(el.tagName));

  const docW = document.scrollingElement?.scrollWidth ?? 0;
  if (docW > W + 1) out.push({ kind: "page-h-scroll", where: "document", detail: `the page scrolls sideways: ${docW}px wide in a ${W}px viewport` });

  let n = 0;
  for (const el of all) {
    if (n >= 8) break;
    if (!visible(el) || scrolled(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.right > W + 2 && r.left < W && getComputedStyle(el).position !== "fixed") {
      const parent = el.parentElement?.getBoundingClientRect();
      if (parent && parent.right > W + 2) continue; // report the outermost one only
      out.push({ kind: "off-screen-right", where: path(el), detail: `ends at ${Math.round(r.right)}px, past the ${W}px viewport: "${snippet(el)}"`, box: box(r) });
      n++;
    }
  }

  n = 0;
  for (const el of all) {
    if (n >= 8) break;
    if (!visible(el) || el.children.length > 3) continue;
    const s = getComputedStyle(el);
    const clipsX = /(hidden|clip)/.test(s.overflowX) && el.scrollWidth > el.clientWidth + 2 && s.textOverflow !== "ellipsis";
    const clipsY = /(hidden|clip)/.test(s.overflowY) && el.scrollHeight > el.clientHeight + 2 && !s.webkitLineClamp?.match(/\d/);
    if ((clipsX || clipsY) && snippet(el) !== "") {
      out.push({ kind: "clipped-text", where: path(el), detail: `content is cut off ${clipsX ? `sideways (${el.scrollWidth}>${el.clientWidth}px)` : `vertically (${el.scrollHeight}>${el.clientHeight}px)`} without an ellipsis: "${snippet(el)}"`, box: box(el.getBoundingClientRect()) });
      n++;
    }
  }

  const interactive = all.filter((el) => el.matches("a[href], button, input, select, textarea, summary, [role=button], [tabindex]:not([tabindex='-1'])") && visible(el));
  n = 0;
  outer: for (let i = 0; i < interactive.length; i++) {
    const a = interactive[i] as Element;
    const ra = a.getBoundingClientRect();
    if (ra.bottom < 0 || ra.top > H) continue;
    for (let j = i + 1; j < interactive.length; j++) {
      const b = interactive[j] as Element;
      if (a.contains(b) || b.contains(a)) continue;
      const rb = b.getBoundingClientRect();
      const w = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left);
      const h = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
      if (w > 4 && h > 4) {
        out.push({ kind: "overlap", where: `${path(a)}  ×  ${path(b)}`, detail: `two controls overlap by ${Math.round(w)}×${Math.round(h)}px: "${snippet(a)}" / "${snippet(b)}"`, box: box(ra) });
        if (++n >= 6) break outer;
      }
    }
  }

  if (mobile) {
    n = 0;
    for (const el of interactive) {
      const r = el.getBoundingClientRect();
      if (r.bottom < 0 || r.top > H || el.matches("a") && getComputedStyle(el).display === "inline") continue;
      if (r.width < 32 || r.height < 32) {
        out.push({ kind: "small-tap-target", where: path(el), detail: `${Math.round(r.width)}×${Math.round(r.height)}px, under the 32px a finger needs: "${snippet(el) || el.getAttribute("aria-label") || el.getAttribute("title") || ""}"`, box: box(r) });
        if (++n >= 6) break;
      }
    }
  }

  const rgb = (c: string): [number, number, number, number] | undefined => {
    const m = /rgba?\(([\d.]+)[, ]+([\d.]+)[, ]+([\d.]+)(?:[,/ ]+([\d.]+))?/.exec(c);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])] : undefined;
  };
  const lum = ([r, g, b]: number[]) => {
    const f = (v: number) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * f(r ?? 0) + 0.7152 * f(g ?? 0) + 0.0722 * f(b ?? 0);
  };
  const background = (el: Element): number[] | undefined => {
    for (let e: Element | null = el; e; e = e.parentElement) {
      const c = rgb(getComputedStyle(e).backgroundColor);
      if (c && c[3] > 0.9) return c;
      if (getComputedStyle(e).backgroundImage !== "none") return undefined; // gradients and images: cannot tell
    }
    return rgb(getComputedStyle(document.documentElement).backgroundColor) ?? [255, 255, 255];
  };
  n = 0;
  for (const el of all) {
    if (n >= 8) break;
    const own = [...el.childNodes].some((c) => c.nodeType === 3 && (c.textContent ?? "").trim() !== "");
    if (!own || !visible(el)) continue;
    const s = getComputedStyle(el);
    const fg = rgb(s.color);
    const bg = background(el);
    if (!fg || !bg) continue;
    const ratio = (Math.max(lum(fg), lum(bg)) + 0.05) / (Math.min(lum(fg), lum(bg)) + 0.05);
    const large = parseFloat(s.fontSize) >= 18.66 || (parseFloat(s.fontSize) >= 14 && Number(s.fontWeight) >= 700);
    if (ratio < (large ? 3 : 4.5) * fg[3]) {
      out.push({ kind: "low-contrast", where: path(el), detail: `contrast ${ratio.toFixed(2)}:1 (${s.color} on rgb(${bg.slice(0, 3).join(",")})): "${snippet(el)}"`, box: box(el.getBoundingClientRect()) });
      n++;
    }
  }

  for (const img of [...document.images]) if (img.complete && img.naturalWidth === 0 && visible(img)) out.push({ kind: "broken-image", where: path(img), detail: img.src.slice(0, 120) });

  const text = (document.body.innerText ?? "").trim();
  if (text.length < 20) out.push({ kind: "near-empty", where: "body", detail: `the page shows almost nothing: "${text.slice(0, 60)}"` });
  return out;
}
