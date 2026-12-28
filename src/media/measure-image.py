"""Measures a picture, or a video's frames, with OpenCV. Run by measure-run.ts as `python -I measure-image.py <job dir>`.

The job dir holds args.json and the pictures as a.png (or a.img), b.* for diff, f0001.png... for motion. It writes result.json and
view.jpg, the picture with what was measured drawn on it. Every coordinate is a pixel of the source, top-left origin.
"""
import json
import os
import sys
from pathlib import Path

JOB = Path(sys.argv[1])
(JOB / "started").touch()
os.environ["OPENCV_IO_MAX_IMAGE_PIXELS"] = "100000000"

import cv2  # noqa: E402
import numpy as np  # noqa: E402

MAGENTA, GREEN = (200, 0, 230), (0, 150, 0)


def load(path):
    img = cv2.imread(str(path), cv2.IMREAD_UNCHANGED)
    if img is None:
        raise ValueError("OpenCV cannot read this picture; convert it with image_edit first.")
    if img.ndim == 3 and img.shape[2] == 4 and img.dtype == np.uint8:
        alpha = img[:, :, 3:].astype(np.float32) / 255  # over white, as a page shows it
        return (img[:, :, :3] * alpha + 255 * (1 - alpha)).round().astype(np.uint8)
    return cv2.imread(str(path), cv2.IMREAD_COLOR)


def hex_of(bgr):
    b, g, r = (int(v) for v in bgr)
    return f"#{r:02x}{g:02x}{b:02x}"


def lab(bgr):
    return cv2.cvtColor(np.asarray(bgr, np.float32) / 255, cv2.COLOR_BGR2LAB)


def lab_hex(color):
    v = color.lstrip("#")
    return lab([[[int(v[4:6], 16), int(v[2:4], 16), int(v[0:2], 16)]]])[0, 0]


class View:
    """The measured region enlarged or reduced to look at, with rulers in source pixels."""

    LEFT, TOP = 46, 20

    def __init__(self, img, box):
        self.x, self.y, w, h = box
        side = max(w, h)
        self.k = min(4, 1600 // side) if side <= 800 else min(1, 1600 / side)
        part = img[self.y : self.y + h, self.x : self.x + w]
        part = cv2.resize(part, (max(1, round(w * self.k)), max(1, round(h * self.k))), interpolation=cv2.INTER_AREA if self.k < 1 else cv2.INTER_NEAREST)
        self.out = cv2.copyMakeBorder(part, self.TOP, 0, self.LEFT, 0, cv2.BORDER_CONSTANT, value=(255, 255, 255))
        step = next(s for s in (5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 100000) if s * self.k >= 70)
        for x in range(-(-self.x // step) * step, self.x + w, step):
            px = self.at(x, self.y)[0]
            cv2.line(self.out, (px, self.TOP - 5), (px, self.TOP), (0, 0, 0), 1)
            self.text(str(x), px + 2, self.TOP - 7, (0, 0, 0))
        for y in range(-(-self.y // step) * step, self.y + h, step):
            py = self.at(self.x, y)[1]
            cv2.line(self.out, (self.LEFT - 5, py), (self.LEFT, py), (0, 0, 0), 1)
            self.text(str(y), 2, py + 4, (0, 0, 0))

    def at(self, x, y):
        """The middle of a source pixel."""
        return round((x + 0.5 - self.x) * self.k) + self.LEFT, round((y + 0.5 - self.y) * self.k) + self.TOP

    def text(self, s, px, py, color=MAGENTA):
        cv2.putText(self.out, s, (px, py), cv2.FONT_HERSHEY_SIMPLEX, 0.4, (255, 255, 255), 3, cv2.LINE_AA)
        cv2.putText(self.out, s, (px, py), cv2.FONT_HERSHEY_SIMPLEX, 0.4, color, 1, cv2.LINE_AA)

    def box(self, b, label, color=MAGENTA):
        x, y, w, h = b
        (x0, y0), (x1, y1) = self.at(x, y), self.at(x + w - 1, y + h - 1)
        cv2.rectangle(self.out, (x0, y0), (x1, y1), color, 1)
        self.text(label, x0 + 2, y0 + 12, color)

    def dot(self, x, y, label):
        cv2.circle(self.out, self.at(x, y), 4, MAGENTA, 1, cv2.LINE_AA)
        px, py = self.at(x, y)
        self.text(label, px + 6, py - 5)


def region_of(img, a):
    h, w = img.shape[:2]
    r = a.get("region")
    if r is None:
        return 0, 0, w, h
    if r["x"] < 0 or r["y"] < 0 or r["width"] < 1 or r["height"] < 1 or r["x"] + r["width"] > w or r["y"] + r["height"] > h:
        raise ValueError(f"region falls outside the {w}x{h} picture")
    return r["x"], r["y"], r["width"], r["height"]


def boxes_of(mask, min_area, x0, y0):
    """Connected parts of a mask: (area, box in source pixels, label), largest first."""
    n, labels, stats, _ = cv2.connectedComponentsWithStats(mask.astype(np.uint8), connectivity=4)
    found = [(int(s[4]), (int(s[0]) + x0, int(s[1]) + y0, int(s[2]), int(s[3])), i) for i, s in enumerate(stats) if i > 0 and s[4] >= min_area]
    return sorted(found, key=lambda f: -f[0]), labels


def colors(img, a):
    box = x, y, w, h = region_of(img, a)
    view = View(img, box)
    out = {}
    pts = a.get("points") or []
    if pts:
        out["points"] = []
        for i, p in enumerate(pts):
            if not (0 <= p["x"] < img.shape[1] and 0 <= p["y"] < img.shape[0]):
                raise ValueError(f"point {p['x']},{p['y']} is outside the {img.shape[1]}x{img.shape[0]} picture")
            out["points"].append({**p, "color": hex_of(img[p["y"], p["x"]])})
            if x <= p["x"] < x + w and y <= p["y"] < y + h:
                view.dot(p["x"], p["y"], out["points"][-1]["color"])
    flat = img[y : y + h, x : x + w].reshape(-1, 3).astype(np.int64)
    code = flat[:, 0] << 16 | flat[:, 1] << 8 | flat[:, 2]
    values, counts = np.unique(code, return_counts=True)
    order = np.argsort(-counts)[:5000]
    bgr = np.stack([values >> 16, values >> 8 & 255, values & 255], 1)
    space = lab(bgr[None].astype(np.float32))[0]
    left = np.ones(len(values), bool)
    palette = []
    for i in order:  # the commonest exact value of each colour, with everything within a just visible distance counted to it
        if not left[i] or len(palette) == 12:
            continue
        near = left & (np.linalg.norm(space - space[i], axis=1) <= 6)
        left &= ~near
        palette.append({"color": hex_of(bgr[i]), "share": round(float(counts[near].sum() / len(code)), 4)})
    out["palette"] = sorted(palette, key=lambda p: -p["share"])
    return out, view


def shapes(img, a):
    box = x, y, w, h = region_of(img, a)
    part = img[y : y + h, x : x + w]
    tol, grow = a["tolerance"], 0
    if a.get("color"):
        mask = np.linalg.norm(lab(part) - lab_hex(a["color"]), axis=2) <= tol
    else:
        # A pixel that differs from its right or lower neighbour is a border; what borders enclose is one flat part. The border
        # pixel still belongs to the part on its left or above, hence the one pixel given back below.
        p = part.astype(np.int16)
        mask = np.ones((h, w), bool)
        mask[:, :-1] &= np.abs(p[:, 1:] - p[:, :-1]).max(2) <= tol
        mask[:-1] &= np.abs(p[1:] - p[:-1]).max(2) <= tol
        grow = 1
    found, labels = boxes_of(mask, a.get("min_area") or max(16, w * h // 20000), x, y)
    kept = sorted(found[:80], key=lambda f: (f[1][1] // 8, f[1][0]))
    view, rows = View(img, box), []
    for n, (_, (bx, by, bw, bh), label) in enumerate(kept, 1):
        cut = labels[by - y : by - y + bh, bx - x : bx - x + bw] == label
        color = np.median(part[by - y : by - y + bh, bx - x : bx - x + bw][cut], axis=0)
        bw, bh = min(bw + grow, x + w - bx), min(bh + grow, y + h - by)
        full = np.zeros((bh, bw), np.uint8)
        full[: cut.shape[0], : cut.shape[1]] = cut
        if grow:
            full = cv2.dilate(full, np.ones((2, 2), np.uint8), anchor=(1, 1))
        outline = max(cv2.findContours(full, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)[0], key=cv2.contourArea)
        corners = len(cv2.approxPolyDP(outline, 0.02 * cv2.arcLength(outline, True), True))
        rows.append({"n": n, "x": bx, "y": by, "width": bw, "height": bh, "area": int(full.sum()), "fill": round(float(full.sum()) / (bw * bh), 2), "corners": corners, "color": hex_of(color)})
        view.box((bx, by, bw, bh), str(n))
    return {"found": len(found), "shapes": rows, "note": "One row per part, in reading order; fill is the part's share of its box (1 a rectangle, 0.79 a circle); corners is rough."}, view


def curve(img, a):
    if not a.get("color"):
        raise ValueError("curve needs color: the line's colour, read off it with op colors and points.")
    box = x0, y0, w, h = region_of(img, a)
    part = img[y0 : y0 + h, x0 : x0 + w]
    # A line is thin and stands out from what is around it, so it is looked for as a mix of the background there (the median of a
    # wider square, which a thin line does not sway) and its own colour. Matching the colour alone fails on real pictures: a
    # smoothed or see-through line changes colour with its background, and a filled bar of nearly its colour matches better.
    wide = max(9, max(img.shape[:2]) // 150)
    ground = lab(cv2.medianBlur(part, 2 * wide + 1))
    toward, off = lab_hex(a["color"]) - ground, lab(part) - ground
    reach = (toward**2).sum(2)
    mix = (off * toward).sum(2) / np.maximum(reach, 1e-6)
    beside = np.linalg.norm(off - mix[:, :, None] * toward, axis=2)
    mask = (reach >= 36) & (mix >= 0.4) & (mix <= 1.6) & (beside <= a["tolerance"])
    columns = []
    for cx in range(w):
        ys = np.flatnonzero(mask[:, cx])
        runs = [(int(g[0]), int(g[-1])) for g in np.split(ys, np.flatnonzero(np.diff(ys) > 2) + 1)] if len(ys) else []
        # One that goes from edge to edge is a grid line or a cursor.
        columns.append([r for r in runs if r[1] - r[0] < 0.95 * (h - 1)])
    if sum(map(len, columns)) > 40 * w:
        raise ValueError("That colour is all over the region: narrow the region or lower tolerance.")
    # The one path across the region that covers the most columns and jumps the least.
    best, back = {}, {}
    for cx, runs in enumerate(columns):
        for i, (top, bot) in enumerate(runs):
            score, prev = 1.0, None
            for dx in range(1, min(cx, 24) + 1):
                for j, (t, b) in enumerate(columns[cx - dx]):
                    s = best[cx - dx, j] + 1 - 0.3 * (dx - 1) - 0.1 * max(0, top - b, t - bot)
                    if s > score:
                        score, prev = s, (cx - dx, j)
            best[cx, i], back[cx, i] = score, prev
    if not best:
        raise ValueError(f"No line of that colour in the region (anything {wide} px or thicker counts as filled, not as a line): read the colour off the line with op colors and points.")
    node, path = max(best, key=best.get), []
    while node is not None:
        path.append((node[0], *columns[node[0]][node[1]]))
        node = back[node]
    path.reverse()
    thick = float(np.median([b - t + 1 for _, t, b in path]))
    xs = np.array([p[0] + x0 for p in path], float)
    ys = np.array([(t + b) / 2 + y0 for _, t, b in path])
    half = (thick - 1) / 2
    high = min(((t + half + y0, cx + x0) for cx, t, _ in path))
    low = max(((b - half + y0, cx + x0) for cx, _, b in path))
    # The tip of a steep peak is the end of its column's run, not the middle.
    for y, cx in (high, low):
        ys[int(np.flatnonzero(xs == cx)[0])] = y

    axes = a.get("axes") or {}

    def value(axis, px):
        p, q = axes[axis]
        if p["px"] == q["px"]:
            raise ValueError(f"the two {axis} axis marks are the same pixel")
        return float(f"{p['value'] + (px - p['px']) * (q['value'] - p['value']) / (q['px'] - p['px']):.5g}")

    def row(px, py):
        out = {"x": round(float(px), 1), "y": round(float(py), 1)}
        for axis, v in (("x", px), ("y", py)):
            if axis in axes:
                out[f"{axis}_value"] = value(axis, float(v))
        return out

    line, eps = np.stack([xs, ys], 1).astype(np.float32), 1.5
    turns = cv2.approxPolyDP(line[:, None], eps, False)[:, 0]
    while len(turns) > 40:
        eps *= 1.5
        turns = cv2.approxPolyDP(line[:, None], eps, False)[:, 0]
    out = {"from_x": int(xs[0]), "to_x": int(xs[-1]), "columns_found": len(path), "columns_missing": int(xs[-1] - xs[0]) + 1 - len(path), "thickness": thick, "highest": row(high[1], high[0]), "lowest": row(low[1], low[0]), "turns": [row(*t) for t in turns], "turns_within_px": round(eps, 1)}
    if a.get("points"):
        out["at_x"] = [row(p["x"], np.interp(p["x"], xs, ys)) if xs[0] <= p["x"] <= xs[-1] else {"x": p["x"], "missing": True} for p in a["points"]]
    view = View(cv2.addWeighted(img, 0.45, np.full_like(img, 255), 0.55, 0), box)
    cv2.polylines(view.out, [np.array([view.at(px, py) for px, py in zip(xs, ys)], np.int32)], False, MAGENTA, 1, cv2.LINE_AA)
    for i, (px, py) in enumerate(turns, 1):
        view.dot(px, py, str(i))
    return out, view


def changed(a_img, b_img, tol):
    return cv2.absdiff(a_img, b_img).max(2) > tol


def shift(a_img, b_img):
    f = [cv2.cvtColor(i, cv2.COLOR_BGR2GRAY).astype(np.float32) for i in (a_img, b_img)]
    (dx, dy), sure = cv2.phaseCorrelate(*f, cv2.createHanningWindow(f[0].shape[::-1], cv2.CV_32F))
    return {"dx": round(dx, 1), "dy": round(dy, 1), "confidence": round(min(1.0, sure), 2)}


def diff(img, a):
    other = load(next(JOB.glob("b.*")))
    if other.shape != img.shape:
        raise ValueError(f"The two pictures differ in size: {img.shape[1]}x{img.shape[0]} and {other.shape[1]}x{other.shape[0]}.")
    box = x, y, w, h = region_of(img, a)
    pa, pb = (i[y : y + h, x : x + w] for i in (img, other))
    mask = changed(pa, pb, a["tolerance"])
    near = cv2.dilate(mask.astype(np.uint8), np.ones((9, 9), np.uint8))
    _, labels = cv2.connectedComponents(near, connectivity=8)
    labels = np.where(mask, labels, 0)
    parts = []
    for i in np.unique(labels)[1:]:
        ys, xs = np.nonzero(labels == i)
        if len(xs) >= (a.get("min_area") or 4):
            parts.append((len(xs), (int(xs.min()) + x, int(ys.min()) + y, int(np.ptp(xs)) + 1, int(np.ptp(ys)) + 1)))
    parts.sort(key=lambda p: -p[0])
    view = View(other, box)
    rows = []
    for n, (count, (bx, by, bw, bh)) in enumerate(parts[:40], 1):
        rows.append({"n": n, "x": bx, "y": by, "width": bw, "height": bh, "pixels": count})
        view.box((bx, by, bw, bh), str(n))
    return {"changed_share": round(float(mask.mean()), 5), "found": len(parts), "changes": rows, "whole_picture_shift": shift(pa, pb)}, view


def motion(img, a):
    files = sorted(JOB.glob("f*.png"))
    if len(files) < 2:
        raise ValueError("Fewer than two frames in that stretch: move at and to apart.")
    box = x, y, w, h = region_of(img, a)
    before, rows, view = load(files[0])[y : y + h, x : x + w], [], View(load(files[-1]), box)
    for i, f in enumerate(files[1:], 1):
        now = load(f)[y : y + h, x : x + w]
        mask = changed(before, now, a["tolerance"])
        # Compression makes lone pixels flicker.
        mask = cv2.morphologyEx(mask.astype(np.uint8), cv2.MORPH_OPEN, np.ones((2, 2), np.uint8)) > 0
        row = {"at": round(a["start"] + i * a["step"], 2), "changed_share": round(float(mask.mean()), 4)}
        if mask.sum() >= (a.get("min_area") or 16):
            ys, xs = np.nonzero(mask)
            b = (int(xs.min()) + x, int(ys.min()) + y, int(np.ptp(xs)) + 1, int(np.ptp(ys)) + 1)
            row.update(x=b[0], y=b[1], width=b[2], height=b[3], centre=[round(float(xs.mean()) + x, 1), round(float(ys.mean()) + y, 1)], shift=shift(before, now))
            heat = i / (len(files) - 1)
            if i % -(-len(files) // 12) == 0:  # twelve boxes at most can be told apart
                view.box(b, f"{row['at']}s", (round(255 * (1 - heat)), 0, round(255 * heat)))
        rows.append(row)
        before = now
    return {"frames": rows, "note": "Each row compares a frame with the one before it: the box holds where the thing was and where it is now. shift is how far the whole picture moved; trust it only with high confidence. Boxes go from blue (early) to red (late)."}, view


def main():
    a = json.loads((JOB / "args.json").read_text())
    img = load(next(iter(sorted(JOB.glob("f*.png"))), None) if a["op"] == "motion" else next(JOB.glob("a.*")))
    out, view = {"colors": colors, "shapes": shapes, "curve": curve, "diff": diff, "motion": motion}[a["op"]](img, a)
    cv2.imwrite(str(JOB / "view.jpg"), view.out, [cv2.IMWRITE_JPEG_QUALITY, 92])
    return {"width": img.shape[1], "height": img.shape[0], **out}


try:
    result = main()
except ValueError as e:
    result = {"error": str(e)}
(JOB / "result.json").write_text(json.dumps(result, ensure_ascii=False))
