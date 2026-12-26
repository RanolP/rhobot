"""Reads Japanese lyrics and times them to a voice. Run by karaoke-timing.ts as `python -I karaoke-lyrics.py <job dir>`.

args.json: {lines: [{text, start, end}], readings: {surface: kana}} with the times of the backing track. With vocals.wav (the voice of a short
excerpt), excerpt.wav (the excerpt itself) and backing.wav in the dir, the excerpt is found in the backing and every line it holds is aligned.
result.json: {lines: [{units: [[from, to, morae]], phrases: [[from, hangul]], times?: [[start, end] per unit], score?}], offset?, peak?, moved?}. A unit is a stretch of
characters that share a reading; its times are seconds of the backing.
"""
import json
import re
import sys
from pathlib import Path

JOB = Path(sys.argv[1])
(JOB / "started").touch()

import fugashi  # noqa: E402

KANA = {
    "あ": "a 아", "い": "i 이", "う": "u 우", "え": "e 에", "お": "o 오", "か": "ka 카", "き": "ki 키", "く": "ku 쿠", "け": "ke 케", "こ": "ko 코",
    "さ": "sa 사", "し": "shi 시", "す": "su 스", "せ": "se 세", "そ": "so 소", "た": "ta 타", "ち": "chi 치", "つ": "tsu 츠", "て": "te 테", "と": "to 토",
    "な": "na 나", "に": "ni 니", "ぬ": "nu 누", "ね": "ne 네", "の": "no 노", "は": "ha 하", "ひ": "hi 히", "ふ": "fu 후", "へ": "he 헤", "ほ": "ho 호",
    "ま": "ma 마", "み": "mi 미", "む": "mu 무", "め": "me 메", "も": "mo 모", "や": "ya 야", "ゆ": "yu 유", "よ": "yo 요",
    "ら": "ra 라", "り": "ri 리", "る": "ru 루", "れ": "re 레", "ろ": "ro 로", "わ": "wa 와", "ゐ": "i 이", "ゑ": "e 에", "を": "o 오",
    "が": "ga 가", "ぎ": "gi 기", "ぐ": "gu 구", "げ": "ge 게", "ご": "go 고", "ざ": "za 자", "じ": "ji 지", "ず": "zu 즈", "ぜ": "ze 제", "ぞ": "zo 조",
    "だ": "da 다", "ぢ": "ji 지", "づ": "zu 즈", "で": "de 데", "ど": "do 도", "ば": "ba 바", "び": "bi 비", "ぶ": "bu 부", "べ": "be 베", "ぼ": "bo 보",
    "ぱ": "pa 파", "ぴ": "pi 피", "ぷ": "pu 푸", "ぺ": "pe 페", "ぽ": "po 포", "ゔ": "vu 부",
    "ぁ": "a 아", "ぃ": "i 이", "ぅ": "u 우", "ぇ": "e 에", "ぉ": "o 오", "ゃ": "ya 야", "ゅ": "yu 유", "ょ": "yo 요", "ゎ": "wa 와",
    "きゃ": "kya 캬", "きゅ": "kyu 큐", "きょ": "kyo 쿄", "しゃ": "sha 샤", "しゅ": "shu 슈", "しょ": "sho 쇼", "ちゃ": "cha 챠", "ちゅ": "chu 츄", "ちょ": "cho 쵸",
    "にゃ": "nya 냐", "にゅ": "nyu 뉴", "にょ": "nyo 뇨", "ひゃ": "hya 햐", "ひゅ": "hyu 휴", "ひょ": "hyo 효", "みゃ": "mya 먀", "みゅ": "myu 뮤", "みょ": "myo 묘",
    "りゃ": "rya 랴", "りゅ": "ryu 류", "りょ": "ryo 료", "ぎゃ": "gya 갸", "ぎゅ": "gyu 규", "ぎょ": "gyo 교", "じゃ": "ja 쟈", "じゅ": "ju 쥬", "じょ": "jo 죠",
    "びゃ": "bya 뱌", "びゅ": "byu 뷰", "びょ": "byo 뵤", "ぴゃ": "pya 퍄", "ぴゅ": "pyu 퓨", "ぴょ": "pyo 표",
    "ふぁ": "fa 파", "ふぃ": "fi 피", "ふぇ": "fe 페", "ふぉ": "fo 포", "てぃ": "ti 티", "でぃ": "di 디", "とぅ": "tu 투", "どぅ": "du 두", "でゅ": "dyu 듀",
    "うぃ": "wi 위", "うぇ": "we 웨", "うぉ": "wo 워", "しぇ": "she 셰", "じぇ": "je 제", "ちぇ": "che 체", "つぁ": "tsa 차", "つぇ": "tse 체", "つぉ": "tso 초",
    "ゔぁ": "va 바", "ゔぃ": "vi 비", "ゔぇ": "ve 베", "ゔぉ": "vo 보",
}
SMALL = "ぁぃぅぇぉゃゅょゎ"


def hira(s):
    return "".join(chr(ord(c) - 0x60) if "ァ" <= c <= "ヶ" else c for c in s)


is_kana = lambda c: "ぁ" <= hira(c) <= "ゖ" or c == "ー"  # noqa: E731
is_sung = lambda c: c.isalnum() or c in "ー々〆"  # noqa: E731


def morae(kana):
    out = []
    for c in hira(kana):
        if out and c in SMALL and out[-1] + c in KANA:
            out[-1] += c
        elif c in KANA or c in "っんー":
            out.append(c)
    return out


def hangul(kana):
    """The way Korean karaoke screens spell a reading: kana by kana, with っ and ん closing the syllable before them."""
    out = ""
    for m in morae(kana):
        close = {"っ": 19, "ん": 4}.get(m)
        if close is not None:
            if out and "가" <= out[-1] <= "힣" and (ord(out[-1]) - 0xAC00) % 28 == 0:
                out = out[:-1] + chr(ord(out[-1]) + close)
            elif m == "ん":
                out += "응"
        elif m == "ー":
            out += "-"
        else:
            out += KANA[m].split()[1]
    return out


def split(surface, kana):
    """Gives each kana of a word its own reading and each run of kanji what is left: [(text, reading)]."""
    runs = re.findall(r"[ぁ-ゖァ-ヶー]|[^ぁ-ゖァ-ヶー]+", surface)
    pattern = "".join(f"({re.escape(hira(r))})" if is_kana(r[0]) else "(.+?)" for r in runs)
    m = re.fullmatch(pattern, hira(kana))
    if not m:
        return [(surface, hira(kana))]
    out = []
    for r, k in zip(runs, m.groups()):
        # A small kana or a long mark is sung with the kana before it.
        if out and is_kana(r[0]) and hira(r) in SMALL and out[-1][1] + k in KANA:
            out[-1] = (out[-1][0] + r, out[-1][1] + k)
        else:
            out.append((r, k))
    return out


def feature(word, name):
    value = getattr(word.feature, name, None)
    return None if value in (None, "*", "") else value


def read_line(tagger, text, readings):
    """[(from, to, kana or latin)] of what is sung in a line, and its phrases as [first character, reading in Hangul]."""
    keys = [re.escape(k) for k in sorted(readings, key=len, reverse=True)]
    parts = re.split("(" + "|".join([*keys, r"[A-Za-z]+(?:['’][A-Za-z]+)*['’]?"]) + ")", text)
    units, phrases, at = [], [], 0
    glue = katakana = False
    before = ("", "")
    for i, part in enumerate(parts):
        words = [(part, readings.get(part), "名詞", "")] if i % 2 == 1 else []
        if i % 2 == 0 and part:
            for w in tagger(part):
                pos, sub = feature(w, "pos1") or "", feature(w, "pos2") or ""
                kana = feature(w, "kana") or feature(w, "pron")
                if pos == "助詞" and w.surface in ("は", "へ"):
                    kana = {"は": "わ", "へ": "え"}[w.surface]
                elif all(is_kana(c) for c in w.surface):
                    kana = w.surface
                    if len(w.surface) > 1 and w.surface.endswith("は") and pos in ("接続詞", "感動詞"):
                        kana = w.surface[:-1] + "わ"
                elif w.surface == "私":
                    kana = "わたし"
                words.append((w.surface, kana, pos, sub))
        for surface, kana, pos, sub in words:
            found = text.find(surface, at)
            spaced = found > at
            at = found + len(surface)
            if not any(is_sung(c) for c in surface):
                glue = False
                continue
            was, katakana = katakana, all("ァ" <= c <= "ヶ" or c == "ー" for c in surface)
            # A helping verb goes with the verb before it: 分けて + くれる, but きみが 欲しい.
            helps = sub == "非自立可能" and pos in ("動詞", "形容詞") and (before[0].endswith(("て", "で")) and before[1] in ("助詞", "助動詞") or before[1] == "動詞" or surface in ("する", "し"))
            joined = phrases and not spaced and (glue or katakana and was or pos in ("助詞", "助動詞", "接尾辞") or helps or surface == "い" and before[0] == "か")
            if not joined:
                phrases.append([found, ""])
            glue, before = pos == "接頭辞" or sub == "数詞", (surface, pos)
            if kana is None:
                units.append((found, at, surface))
                phrases[-1][1] += surface
                continue
            pieces = split(surface, kana) if pos != "助詞" or surface not in ("は", "へ") else [(surface, kana)]
            x = found
            for s, k in pieces:
                units.append((x, x + len(s), k))
                x += len(s)
            # っ and ん may close a syllable of the word before them (食べ + って).
            spelled, tail = phrases[-1][1], hangul(kana)
            if spelled and hira(kana)[:1] in ("っ", "ん") and "가" <= spelled[-1] <= "힣" and (ord(spelled[-1]) - 0xAC00) % 28 == 0:
                spelled = spelled[:-1] + chr(ord(spelled[-1]) + (19 if hira(kana)[0] == "っ" else 4))
                tail = hangul(kana[1:])
            phrases[-1][1] = spelled + tail
    return units, phrases


def tokens(kana):
    """[letters per mora]; a mora without letters of its own (っ, ー) is empty."""
    if re.search("[A-Za-z]", kana):
        return [re.sub("[^a-z']", "", kana.lower().replace("’", "'"))]
    return [{"っ": "", "ー": "", "ん": "n"}.get(m) if m in "っーん" else KANA[m].split()[0] for m in morae(kana)]


def weight(kana):
    return max(1, len(re.findall("[aeiouy]+", kana.lower()))) if re.search("[A-Za-z]", kana) else max(1, len(morae(kana)))


def load(name, rate):
    import soundfile
    import torch
    import torchaudio

    data, got = soundfile.read(JOB / name, dtype="float32", always_2d=True)
    return torchaudio.functional.resample(torch.from_numpy(data.mean(1)), got, rate)


def find(excerpt, backing, rate):
    """Where the excerpt lies in the backing, by phase correlation: they share the band, not the voice. peak: how far it stands out."""
    import numpy as np

    a, b = excerpt.numpy(), backing.numpy()
    size = 1 << (len(a) + len(b)).bit_length()
    cross = np.fft.rfft(b, size) * np.conj(np.fft.rfft(a, size))
    corr = np.fft.irfft(cross / (np.abs(cross) + 1e-9), size)
    lags = np.concatenate([corr[-len(a) :], corr[: len(b)]])
    at = int(np.argmax(lags))
    return (at - len(a)) / rate, float(lags[at] / (np.std(lags) + 1e-12))


def align(lines, read, offset, voice, mix):
    """Times of every unit of the lines that lie in the stretch, whose voice is heard alone and, for what the separation lost, with the band."""
    import torch
    import torchaudio

    bundle = torchaudio.pipelines.MMS_FA
    model = bundle.get_model(with_star=True).eval()
    letters = bundle.get_dict(star="*")
    length = len(voice) / bundle.sample_rate
    with torch.inference_mode():
        heard = [model(x[None] / (x.abs().max() + 1e-6))[0] for x in (voice, mix)]
    # All lines in one go first: the written times may belong to a release that starts seconds earlier or later than the backing.
    first = place(lines, read, offset, heard[0], letters, length)
    shift = agreed(lines, {i: x for i, x in first.items() if x[1] >= 0.15})
    moved = [{**l, "start": l["start"] + shift, "end": l["end"] + shift} for l in lines]
    out = place(moved, read, offset, heard[0], letters, length) if abs(shift) > 0.3 else first
    # Then each line alone near its place, by either sound: one badly heard line no longer pushes its neighbours.
    for i, l in enumerate(moved):
        for emission in heard:
            alone = place([l], [read[i]], offset, emission, letters, length, 0.7).get(0)
            if alone and (i not in out or alone[1] > out[i][1]):
                out[i] = alone
    # A line is believed when it fits well, or far better than the same words backwards do: a fast or doubled voice fits nothing well.
    for i in [i for i in out if out[i][1] < 0.25]:
        units = [(a, b, "".join(reversed(morae(k))) or k[::-1]) for a, b, k in reversed(read[i][0])]
        chance = max(place([moved[i]], [(units, [])], offset, e, letters, length, 0.7).get(0, (None, 0))[1] for e in heard)
        if out[i][1] < 1.7 * chance or out[i][1] < 0.05:
            del out[i]
    # Nor is one that lands far from where the written lines put it: that is another line with the same words.
    out = {i: x for i, x in out.items() if not x[0][0] or abs(x[0][0][0] - moved[i]["start"]) < 0.8}
    return out, agreed(lines, out)


def agreed(lines, placed):
    """How much later than written the voice is, when at least three lines, and most of them, say the same; else 0."""
    off = sorted(t[0][0] - lines[i]["start"] for i, (t, _) in placed.items() if t[0])
    middle = off[len(off) // 2] if off else 0.0
    same = [x for x in off if abs(x - middle) < 0.3]
    return sum(same) / len(same) if len(same) >= 3 and len(same) >= 0.6 * len(off) else 0.0


def place(lines, read, offset, emission, letters, length, margin=1.0):
    import torch
    import torchaudio

    # Of a line that crosses an edge of the stretch, only the units surely within are asked for: a letter that is not there would be put somewhere.
    asked = {}
    for i, l in enumerate(lines):
        total, at = sum(weight(k) for _, _, k in read[i][0]) or 1, l["start"]
        for u, (_, _, kana) in enumerate(read[i][0]):
            end = at + (l["end"] - l["start"]) * weight(kana) / total
            if at - offset > (0.05 if u == 0 else 0.3) and end - offset < length - 0.3:
                asked.setdefault(i, set()).add(u)
            at = end
    inside = sorted(i for i in asked if len(asked[i]) >= 3 or len(asked[i]) == len(read[i][0]))
    if not inside:
        return {}
    second = length / emission.shape[1]
    out = {}
    targets, owners = [letters["*"]], [None]
    for i in inside:
        for u, (_, _, kana) in enumerate(read[i][0]):
            for m, t in enumerate(tokens(kana) if u in asked[i] else []):
                for c in t:
                    targets.append(letters[c])
                    owners.append((i, u, m))
        targets.append(letters["*"])
        owners.append(None)
    lo = max(0, int((lines[inside[0]]["start"] - offset - margin) / second))
    hi = min(emission.shape[1], int((lines[inside[-1]]["end"] - offset + margin) / second))
    if hi - lo < len(targets) * 1.2:
        return {}
    path, scores = torchaudio.functional.forced_align(emission[:, lo:hi], torch.tensor([targets]), blank=0)
    spans = torchaudio.functional.merge_tokens(path[0], scores[0].exp())
    marks = {}
    for span, owner in zip(spans, owners):
        if owner is not None:
            marks.setdefault(owner, []).append(((span.start + lo) * second + offset, (span.end + lo) * second + offset, span.score))
    for i in inside:
        times, probs = [], []
        for u, (_, _, kana) in enumerate(read[i][0]):
            got = [marks[(i, u, m)] for m in range(len(tokens(kana))) if (i, u, m) in marks]
            times.append([round(got[0][0][0], 3), round(got[-1][-1][1], 3)] if got else None)
            probs += [s for g in got for _, _, s in g]
        out[i] = (times, round(sum(probs) / max(1, len(probs)), 3))
    return out


def main():
    args = json.loads((JOB / "args.json").read_text())
    tagger = fugashi.Tagger()
    lines = args["lines"]
    read = [read_line(tagger, l["text"], args["readings"]) for l in lines]
    result = {"lines": [{"units": [[a, b, weight(k)] for a, b, k in units], "phrases": p} for units, p in read]}
    if (JOB / "vocals.wav").exists():
        rate = 11025
        offset, peak = find(load("excerpt.wav", rate), load("backing.wav", rate), rate)
        result.update(offset=round(offset, 3), peak=round(peak, 1))
        placed, moved = align(lines, read, offset, load("vocals.wav", 16000), load("excerpt.wav", 16000))
        result["moved"] = round(moved, 3)
        for i, (times, score) in placed.items():
            result["lines"][i].update(times=times, score=score)
    (JOB / "result.json").write_text(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
