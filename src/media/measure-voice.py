"""Measures a voice with Praat, through parselmouth. Run by measure-run.ts as `python -I measure-voice.py <job dir>`.

The job dir holds args.json and the sound as a.wav (mono). It writes result.json and view.jpg: the spectrogram with formants, and the
pitch curve on a note grid with the loudness under it. Method: praat.org manual, "Sound: To Pitch (raw ac)...", "Voice 2. Jitter".
"""
import json
import math
import sys
from pathlib import Path

JOB = Path(sys.argv[1])
(JOB / "started").touch()

import cv2  # noqa: E402
import numpy as np  # noqa: E402
import parselmouth  # noqa: E402
from parselmouth.praat import call  # noqa: E402

STEP = 0.01
NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]


def midi(hz):
    return 69 + 12 * math.log2(hz / 440)


def note(hz):
    m = round(midi(hz))
    return f"{NAMES[m % 12]}{m // 12 - 1}{round((midi(hz) - m) * 100):+d}"


def number(v, digits=1):
    return None if v is None or not math.isfinite(v) else round(float(v), digits)


def turning(ts, ys, eps):
    """The points a line through the curve needs to stay within eps semitones of it."""
    keep, todo = {0, len(ts) - 1}, [(0, len(ts) - 1)]
    while todo:
        i, j = todo.pop()
        if j - i < 2:
            continue
        off = np.abs(ys[i : j + 1] - np.interp(ts[i : j + 1], [ts[i], ts[j]], [ys[i], ys[j]]))
        k = i + int(off.argmax())
        if off[k - i] > eps:
            keep.add(k)
            todo += [(i, k), (k, j)]
    return sorted(keep)


def pitch_of(snd, floor, ceiling):
    p = snd.to_pitch_ac(time_step=STEP, pitch_floor=floor, pitch_ceiling=ceiling)
    return p.xs(), p.selected_array["frequency"]


def draw(snd, start, ts, hz, loud, formant, voiced):
    W, L, TOP, MID = 1500, 60, 300, 420
    dur = snd.duration
    out = np.full((TOP + MID + 40, W + L, 3), 255, np.uint8)
    px = lambda t: L + int(t / dur * (W - 1))  # noqa: E731

    def text(s, x, y, color=(0, 0, 0)):
        cv2.putText(out, s, (x, y), cv2.FONT_HERSHEY_SIMPLEX, 0.42, color, 1, cv2.LINE_AA)

    spec = snd.to_spectrogram(window_length=min(0.03, dur / 4), maximum_frequency=5000)
    db = 10 * np.log10(np.maximum(spec.values, 1e-20))
    grey = 255 - np.clip((db - db.max() + 60) / 60 * 255, 0, 255).astype(np.uint8)
    out[0:TOP, L:] = cv2.cvtColor(cv2.resize(grey[::-1], (W, TOP), interpolation=cv2.INTER_AREA), cv2.COLOR_GRAY2BGR)
    for f in range(0, 5000, 1000):
        text(f"{f} Hz", 2, TOP - int(f / 5000 * TOP) - 3)
    for t in ts[voiced][:: max(1, int(voiced.sum() / 400))]:
        for n, color in ((1, (0, 0, 220)), (2, (200, 90, 0)), (3, (0, 150, 0))):
            f = formant.get_value_at_time(n, t)
            if math.isfinite(f) and f < 5000:
                cv2.circle(out, (px(t), TOP - int(f / 5000 * TOP)), 1, color, -1)
    if voiced.any():
        m = np.array([midi(v) if v > 0 else np.nan for v in hz])
        lo, hi = math.floor(np.nanmin(m)) - 1, math.ceil(np.nanmax(m)) + 1
        py = lambda v: TOP + MID - 10 - int((v - lo) / (hi - lo) * (MID - 30))  # noqa: E731
        every = 1 if hi - lo <= 24 else 12
        for n in range(lo, hi + 1):
            if n % every == 0:
                cv2.line(out, (L, py(n)), (L + W, py(n)), (225, 225, 225) if NAMES[n % 12] != "C" else (170, 170, 170), 1)
                text(f"{NAMES[n % 12]}{n // 12 - 1}", 14, py(n) + 4)
        for i in range(1, len(ts)):
            if hz[i] > 0 and hz[i - 1] > 0:
                cv2.line(out, (px(ts[i - 1]), py(m[i - 1])), (px(ts[i]), py(m[i])), (200, 0, 230), 2, cv2.LINE_AA)
    if loud is not None:
        v = np.clip((loud.values[0] - loud.values.max() + 50) / 50, 0, 1)
        pts = np.array([(px(t), TOP + MID - int(q * 60)) for t, q in zip(loud.xs(), v)], np.int32)
        cv2.polylines(out, [pts], False, (0, 150, 0), 1, cv2.LINE_AA)
    step = next(s for s in (0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 60) if s / dur * W >= 60)
    for i in range(math.ceil(start / step), int((start + dur) / step) + 1):
        x = px(i * step - start)
        cv2.line(out, (x, TOP), (x, TOP + MID + 5), (235, 235, 235), 1)
        text(f"{i * step:g}s", x + 2, TOP + MID + 18)
    text("top: spectrogram, F1 red F2 blue F3 green / bottom: pitch (magenta), loudness (green)", L, TOP + MID + 34)
    cv2.imwrite(str(JOB / "view.jpg"), out, [cv2.IMWRITE_JPEG_QUALITY, 90])


def main():
    a = json.loads((JOB / "args.json").read_text())
    snd = parselmouth.Sound(str(JOB / "a.wav"))
    start = a["start"]
    if snd.duration < 0.15:
        raise ValueError(f"Only {snd.duration:.2f}s of sound there; Praat needs at least 0.15s.")
    if np.abs(snd.values).max() < 1e-4:
        raise ValueError("That stretch is silent.")
    floor, ceiling = a.get("floor"), a.get("ceiling")
    if floor is None or ceiling is None:
        # A first pass over every voice there is, then a range around what it found: a narrow range is what keeps octave errors out.
        _, first = pitch_of(snd, 60, 1400)
        heard = first[first > 0]
        q1, q3 = np.percentile(heard, [25, 75]) if len(heard) else (150, 300)
        floor = floor or max(50, round(q1 * 0.5))
        ceiling = ceiling or min(1600, round(q3 * 2.2))
    if ceiling <= floor * 1.5:
        raise ValueError("ceiling must be well above floor")
    ts, hz = pitch_of(snd, floor, ceiling)
    voiced = hz > 0
    max_formant = 5000 if voiced.any() and np.median(hz[voiced]) < 150 else 5500
    formant = snd.to_formant_burg(maximum_formant=max_formant)
    loud = snd.to_intensity(minimum_pitch=max(floor, 7 / snd.duration))
    out = {"from": start, "seconds": number(snd.duration, 2), "praat": parselmouth.PRAAT_VERSION, "pitch_range_searched": [floor, ceiling], "voiced_share": number(voiced.mean(), 2)}
    db = loud.values[0]
    out["loudness_db"] = {"max": number(db.max()), "median_without_silence": number(np.median(db[db > db.max() - 40]))}
    cautions = []
    if voiced.any():
        v = hz[voiced]
        out["pitch"] = {k: {"hz": number(q), "note": note(q)} for k, q in (("median", np.median(v)), ("lowest", v.min()), ("highest", v.max()))}
        harm = snd.to_harmonicity_cc(time_step=STEP, minimum_pitch=floor).values[0]
        harm = harm[harm > -100]
        points = call(snd, "To PointProcess (periodic, cc)", floor, ceiling)
        out["voice_quality"] = {
            "hnr_db": number(np.median(harm)) if len(harm) else None,
            "jitter_percent": number(call(points, "Get jitter (local)", 0, 0, 0.0001, 0.02, 1.3) * 100, 2),
            "shimmer_percent": number(call([snd, points], "Get shimmer (local)", 0, 0, 0.0001, 0.02, 1.3, 1.6) * 100, 2),
        }

        def formants(times):
            found = [[formant.get_value_at_time(n, t) for t in times] for n in (1, 2, 3)]
            return [round(float(np.nanmedian(f))) if np.isfinite(f).any() else None for f in found]

        out["formants_hz"] = formants(ts[voiced])
        runs = np.split(np.flatnonzero(voiced), np.flatnonzero(np.diff(np.flatnonzero(voiced)) > 3) + 1)
        runs = [r for r in runs if len(r) >= 5]
        out["stretches_found"] = len(runs)
        out["stretches"] = []
        shown = sorted(sorted(runs, key=len, reverse=True)[:40], key=lambda r: r[0])
        for r in shown:
            t, m, eps = ts[r], np.array([midi(x) for x in hz[r]]), 0.3
            turns = turning(t, m, eps)
            while len(turns) > (24 if len(shown) <= 12 else 8):
                eps *= 1.4
                turns = turning(t, m, eps)
            out["stretches"].append({"from": number(start + t[0], 2), "to": number(start + t[-1], 2), "median": note(float(np.median(hz[r]))), "formants_hz": formants(t), "turns": [[number(start + t[i], 2), number(hz[r][i]), note(hz[r][i])] for i in turns], "turns_within_semitones": number(eps, 2)})
        jumps = int((np.abs(np.diff([midi(x) for x in v])) > 9).sum())
        if len(harm) and np.median(harm) < 8:
            cautions.append("Low harmonics-to-noise ratio: a hoarse, breathy or whispered voice, or more than one sound at once. With accompaniment or a second voice in it, the pitch may follow the wrong one, and the voice quality numbers mean nothing.")
        if jumps:
            cautions.append(f"{jumps} jump(s) of over 9 semitones between neighbouring frames: often an octave error. Look at the harmonics in the picture, or give floor and ceiling.")
        if np.median(v) > 350:
            cautions.append("High pitch: the harmonics are too far apart for the formants to be reliable.")
        cautions.append("Jitter and shimmer are meant for a held vowel; over speech or a gliding pitch they run high.")
    else:
        cautions.append("No voiced sound found.")
    out["cautions"] = cautions
    draw(snd, start, ts, hz, loud, formant, voiced)
    return out


try:
    result = main()
except (ValueError, parselmouth.PraatError) as e:
    result = {"error": str(e).strip()}
(JOB / "result.json").write_text(json.dumps(result, ensure_ascii=False))
