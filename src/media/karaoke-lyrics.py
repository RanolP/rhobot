"""Reads Japanese lyrics and times them to a voice. Run by karaoke-timing.ts as `python -I karaoke-lyrics.py <job dir>`.

args.json: {lines: [{text, start, end}], readings: {surface: kana}} with the times of the backing track. With vocals.wav (the voice of a short
excerpt), excerpt.wav (the excerpt itself) and backing.wav in the dir, the excerpt is found in the backing and every line it holds is aligned.
A file named published says that the voice is the author's own singing, not one separated from the band; singer<n>.wav are then its voices one by one.
scores in args, the voices of a tuning file as [[start, end, lyric, pitch]], give the times of the lines that fit them; the voice then only says where that file lies.
result.json: {lines: [{units: [[from, to, morae]], phrases: [[from, syllables in Hangul (spell)]], ruby: [[from, to, kana] over kanji],
times?: [[start, end, [start or null per mora; by a tuning file only where a note begins]?, [[start, end] of each note at another pitch its sounds go on to]?] per unit], voices?: [which of scores sings it, or null, per unit], score?, heard?: [[[start, end] or null per unit] by the voice, its score] where the tuning file gives times}], melody?: [[start, end, pitch]], offset?, peak?, moved?}.
A unit is a stretch of characters that share a reading; its times are seconds of the backing.
"""
import json
import re
import sys
from functools import lru_cache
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
kanji = lambda s: re.findall(r"[\u3400-\u9fff々〆]", s)  # noqa: E731


def morae(kana):
    out = []
    for c in hira(kana):
        if out and c in SMALL and out[-1] + c in KANA:
            out[-1] += c
        elif c in KANA or c in "っんー":
            out.append(c)
    return out


def spell(out, unit, kana):
    """Adds a unit's reading to a phrase, mora by mora: [letter, unit and share of it where its sound begins, unit and share where it ends].
    っ, ん and ー stay as they are: how they are written hangs on their notes (syllablesOf in karaoke-timing.ts)."""
    said = morae(kana)
    out += [[m if m in "っんー" else KANA[m].split()[1], unit, i / len(said), unit, (i + 1) / len(said)] for i, m in enumerate(said)]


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
    """[(from, to, kana or latin)] of what is sung in a line, and its phrases as [first character, reading in Hangul (spell)]."""
    keys = [re.escape(k) for k in sorted(readings, key=len, reverse=True)]
    parts = re.split("(" + "|".join([*keys, r"[A-Za-z]+(?:['’][A-Za-z]+)*['’]?"]) + ")", text)
    units, phrases, at = [], [], 0
    glue = katakana = False
    before = ("", "")
    for i, part in enumerate(parts):
        words = [(part, readings.get(part), "名詞", "", "")] if i % 2 == 1 else []
        look = text
        if i % 2 == 0 and part:
            nodes = tagger(part)
            # Old-style lines write endings and particles in katakana (聞コエナイヨ), which the dictionary knows only in hiragana.
            if kanji(part) and re.search("[ァ-ヶ]", part) and not re.search("[ぁ-ゖ]", text):
                plain = tagger(hira(part))
                if any(kanji(w.surface) and is_kana(w.surface[-1]) for w in plain):
                    nodes, look = plain, hira(text)
            for w in nodes:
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
                words.append((w.surface, kana, pos, sub, feature(w, "lemma") or ""))
        for surface, kana, pos, sub, lemma in words:
            found = look.find(surface, at)
            spaced = found > at
            at = found + len(surface)
            if not any(is_sung(c) for c in surface):
                glue = katakana = False
                continue
            was, katakana = katakana, all("ァ" <= c <= "ヶ" or c == "ー" for c in surface)
            # A helping verb goes with a bare stem or noun before it (走り出す, 勉強する, 強すぎる) or a word worn down to one kana (そしたら); after て it is a word of its own (憑かれて 仕舞いたい), unless it lost its first sound (千切れてく).
            helps = sub == "非自立可能" and pos in ("動詞", "形容詞") and (before[1] == "動詞" or lemma == "為る" and (before[1] in ("名詞", "形状詞") or len(before[0]) == 1 and is_kana(before[0]) and before[1] not in ("助詞", "助動詞")) or lemma == "過ぎる" and before[1] in ("形容詞", "形状詞") or lemma == "行く" and before[0] in ("て", "で") and surface[0] not in "いゆ行")
            joined = phrases and not spaced and (glue or katakana and was or pos in ("助詞", "助動詞", "接尾辞") and surface not in ("程", "ほど") or helps or surface == "い" and before[0] == "か")
            if not joined:
                phrases.append([found, []])
            glue, before = pos == "接頭辞" or sub == "数詞", (surface, pos)
            if kana is None:
                u, n = len(units), len(surface)
                units.append((found, at, surface))
                phrases[-1][1] += [[c, u, i / n, u, (i + 1) / n] for i, c in enumerate(surface)]
                continue
            pieces = split(surface, kana) if pos != "助詞" or surface not in ("は", "へ") else [(surface, kana)]
            x = found
            for s, k in pieces:
                spell(phrases[-1][1], len(units), k)
                units.append((x, x + len(s), k))
                x += len(s)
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


def listen(voice, *others):
    """What letters are heard when: in the voice alone, for what the separation lost with the band, and in each singer alone where they are published so. With the letters' numbers and the length."""
    import torch
    import torchaudio

    bundle = torchaudio.pipelines.MMS_FA
    model = bundle.get_model(with_star=True).eval()
    with torch.inference_mode():
        return [model(x[None] / (x.abs().max() + 1e-6))[0] for x in (voice, *others)], bundle.get_dict(star="*"), len(voice) / bundle.sample_rate


def align(lines, read, offset, heard, letters, length):
    """Times of every unit of the lines that lie in the stretch."""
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
    for i in [i for i in out if not believed(out[i][1], moved[i], read[i][0], offset, heard, letters, length, 0.7)]:
        del out[i]
    # Nor is one that lands far from where the written lines put it: that is another line with the same words.
    out = {i: x for i, x in out.items() if not x[0][0] or abs(x[0][0][0] - moved[i]["start"]) < 0.8}
    return out, agreed(lines, out)


def believed(score, line, units, offset, heard, letters, length, margin):
    """Whether words laid on the voice are really heard there: they fit well, or far better than other words do."""
    if score >= 0.25:
        return True
    if (JOB / "published").exists():
        # The author's own singing has the words where they are written, and nothing else: they only have to fit better than other sounds. Backwards, a word said over and over is the same.
        basic, far = [k for k in KANA if len(k) == 1 and k not in SMALL], 1.3
        others = [(a, b, "".join(basic[(basic.index(m) + 7) % len(basic)] if m in basic else m for m in morae(k)) or k[::-1]) for a, b, k in units]
    else:
        others, far = [(a, b, "".join(reversed(morae(k))) or k[::-1]) for a, b, k in reversed(units)], 1.7
    chance = max(place([line], [(others, [])], offset, e, letters, length, margin).get(0, (None, 0))[1] for e in heard)
    return score >= 0.05 and score >= far * chance


def mend(lines, read, placed, whole, shift, offset, heard, letters, length):
    """Asks the voice for the words of a timed line that have no time, each only where it can be: between those before and after it. whole: the lines as the voice alone places them."""
    for i, (times, *_) in placed.items():
        units = read[i][0]
        latin = [re.search("[A-Za-z]", k) is not None for _, _, k in units]
        lost = [not t or not latin[u] and not any(x is not None for x in t[2:3] and t[2] or []) for u, t in enumerate(times)]
        u = 0
        while u < len(units):
            v = next((x for x in range(u, len(units)) if not lost[x]), len(units))
            run = units[u:v]
            # A sound that goes on in the note before it is no word of its own (gapsOf in karaoke-timing.ts).
            if any(latin[u:v]) or sum(weight(k) for *_, k in run) >= 3 or sum(m not in "っんーあいうえお" for *_, k in run for m in morae(k)) >= 2:
                lo = next((t[1] for t in reversed(times[:u]) if t), lines[i]["start"] + shift - 1)
                hi = next((t[0] for t in times[v:] if t), lines[i]["end"] + shift + 1)
                room = {"start": lo, "end": hi}
                # A line heard well as a whole tells more than its words alone.
                said, fit = whole.get(i, ([], 0))
                if fit >= 0.25 and all(t is None and not any(tokens(k)) or t and lo - 0.2 <= t[0] and t[1] <= hi + 0.2 for t, (*_, k) in zip(said[u:v], run)):
                    times[u:v] = said[u:v]
                    u = v + 1
                    continue
                got = max((place([room], [(run, [])], offset, e, letters, length, 0.05).get(0, ([], 0)) for e in heard), key=lambda x: x[1])
                if got[0] and all(t or not any(tokens(k)) for t, (*_, k) in zip(got[0], run)) and believed(got[1], room, run, offset, heard, letters, length, 0.05):
                    times[u:v] = got[0]
            u = v + 1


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
            begins = [round(marks[(i, u, m)][0][0], 3) if (i, u, m) in marks else None for m in range(len(tokens(kana)))]
            times.append([round(got[0][0][0], 3), round(got[-1][-1][1], 3), begins] if got else None)
            probs += [s for g in got for _, _, s in g]
        out[i] = (times, round(sum(probs) / max(1, len(probs)), 3))
    return out


ROMAN = {v.split()[0] for v in KANA.values()}
SAME = {"si": "shi", "ti": "chi", "tu": "tsu", "hu": "fu", "zi": "ji", "di": "ji", "du": "zu", "wo": "o", "nn": "n", "vu": "bu", "va": "ba", "vi": "bi", "ve": "be", "vo": "bo"}


def canon(s):
    """One spelling for a sound, however the lyrics or the tuner romanized it."""
    s = re.sub("^l", "r", s)
    s = re.sub("^(sy|shy)(?=[auoe])", "sh", s)
    s = re.sub("^(ty|cy|chy)(?=[auoe])", "ch", s)
    s = re.sub("^(zy|jy)(?=[auoe])", "j", s)
    return SAME.get(s, s)


def sound(mora):
    return {"っ": "q", "ん": "n", "ー": "="}.get(mora) or canon(KANA[mora].split()[0])


KANA_OF = {"q": "っ", "n": "ん"}
for _kana in KANA:
    KANA_OF.setdefault(sound(_kana), _kana)


def note_sounds(lyric):
    """The morae a note sings. "=" goes on with the vowel before it; breaths, rests and lone consonants are nothing."""
    s = (lyric.split() or [""])[-1]
    if re.match(r"[-+ー~〜]", s):
        return ["="]
    kana = "".join(re.findall("[ぁ-ゖゔー]+", hira(s)))
    if kana:
        return [sound(m) for m in morae(kana)]
    s = re.sub(r"(_.*|[A-G]#?\d)$", "", s).lower()
    out = []
    while s:
        n = next((n for n in (4, 3, 2, 1) if canon(s[:n]) in ROMAN or s[:n] == "n"), None)
        if n is None:
            # A word on one note may end in a consonant (wad, for world).
            return out
        out.append(canon(s[:n]))
        s = s[n:]
    return out


def held(sounds):
    """Turns each "=" into the vowel it holds."""
    last = "a"
    for s in sounds:
        yield last if s == "=" else s
        if s[-1] in "aiueo":
            last = s[-1]


def spelled(s):
    """The letters of a Latin word or of a romanized sound, those one language hears for the other's written alike."""
    s = re.sub("[^a-z]", "", s.lower())
    # Ah, ooh: the h only lengthens.
    s = re.sub("(?<=[aeiou])h$", "", s)
    for a, b in (("th", "s"), ("ph", "h"), ("sh", "s"), ("ch", "t"), ("ts", "t"), ("ck", "k"), ("x", "ks"), ("c", "k"), ("q", "k"), ("l", "r"), ("v", "b"), ("f", "h")):
        s = s.replace(a, b)
    return s[:1] + s[1:].replace("y", "i")


def same_letter(a, b, *_):
    return -9 if a != b else 1 if a in "aiueo" else 2


def likeness(a, b, soft=False, hold=False):
    # A long mark goes on with its vowel: a note with a consonant of its own is the next word's.
    if soft and a != "q" and not hold and b not in "aiueo":
        return -1.5
    if a == b:
        return 2
    if a[:-1] and a[:-1] == b[:-1]:
        return -0.3
    # Tuners bend a bare vowel towards the next one (会おう as お お): between its neighbours the note is its own.
    if a in "aiueo" and b in "aiueo" and not soft and not hold:
        return 0.8 if {a, b} in ({"o", "u"}, {"e", "i"}) else 0.1
    if "q" in (a, b) or a[-1] != b[-1] and {a, b} not in ({"o", "u"}, {"e", "i"}):
        return -1.5
    return 0.8 if a in "aiueo" and b in "aiueo" else 0.2


def lay(a, b, free, like=likeness):
    """Pairs of the sounds a [(sound, may go unsung)] with the notes b [(sound, is a held vowel)], both in order. free: notes before and after cost nothing."""
    rows, back = [0.0] * (len(b) + 1), []
    if not free:
        for j, y in enumerate(b):
            rows[j + 1] = rows[j] - (0 if y[1] else 0.4)
    for x, soft in a:
        lost = 0.1 if soft else 0.5
        new, came = [rows[0] - lost], [1]
        for j, (y, hold) in enumerate(b):
            best, how = rows[j] + like(x, y, soft, hold), 0
            if rows[j + 1] - lost > best:
                best, how = rows[j + 1] - lost, 1
            skip = new[j] - (0 if hold else 0.4)
            if skip > best:
                best, how = skip, 2
            new.append(best)
            came.append(how)
        rows = new
        back.append(came)
    i, j = len(a), max(range(len(b) + 1), key=lambda k: rows[k]) if free else len(b)
    pairs = []
    while i > 0:
        how = back[i - 1][j]
        if how == 0:
            i, j = i - 1, j - 1
            pairs.append((i, j))
        elif how == 1:
            i -= 1
        else:
            j -= 1
    return pairs[::-1]


def crowd(values, width):
    """The middle of the most values that lie within width of each other, and how many they are."""
    values = sorted(values)
    best = max(([v for v in values[i:] if v - x <= width] for i, x in enumerate(values)), key=len, default=[])
    return (best[len(best) // 2], len(best)) if best else (0.0, 0)


def within(part, whole):
    rest = iter(whole)
    return all(s in rest for s in part)


def core(sounds):
    """The sounds that tell readings apart: without っ, ん and the second half of a long vowel, which tuners write or leave out as they like."""
    out = []
    for s in sounds:
        if s not in ("q", "n") and not (out and (out[-1][-1] == s or out[-1][-1] + s in ("ou", "ei"))):
            out.append(s)
    return out


def alike(a, b):
    """How many sounds two readings share in order; one with the same vowel is half."""
    row = [0.0] * (len(b) + 1)
    for x in a:
        new = [0.0]
        for j, y in enumerate(b):
            new.append(max(row[j] + (1 if x == y else 0.5 if x[-1] == y[-1] else 0), row[j + 1], new[j]))
        row = new
    return row[-1]


# Seconds without singing that no line goes on over: an interlude.
LONG_REST = 5


def sing(lines, read, tracks, other=None, known=None):
    """Each line's units on the notes of a tuning file: ({line: [[start, end] or None per unit]} in the file's time, how much later that runs than the lyrics).
    With known, the dictionary's readings of a stretch of a line, other takes the kanji the notes sing otherwise than read: {line: {(first unit, last): kana}}."""
    said = []
    for units in read:
        parts = [(u, m) for u, (_, _, k) in enumerate(units[0]) for m in (morae(k) if not re.search("[A-Za-z]", k) else [])]
        said.append([(u, s, m in "っー") for (u, m), s in zip(parts, held(sound(m) for _, m in parts))])
    sung = []
    for notes in tracks:
        flat = [(n, i, len(s), x) for n in notes for s in [note_sounds(n[2])] for i, x in enumerate(s)]
        sounds = held(x for *_, x in flat)
        sung.append([(n[0] + (n[1] - n[0]) * i / c, n[0] + (n[1] - n[0]) * (i + 1) / c, s, x == "=", i == 0, n[3]) for (n, i, c, x), s in zip(flat, sounds)])
    if len(sung) > 1:
        # Voices that take turns within a line are one more voice, together.
        both = []
        for n in sorted((n for notes in sung for n in notes), key=lambda n: n[0]):
            if not any(abs(m[0] - n[0]) < 0.03 and m[2] == n[2] for m in both[-4:]):
                both.append(n)
        sung.append(both)
    flat = [(i, k) for i, s in enumerate(said) for k in range(len(s))]

    def ends(pairs, notes):
        """When the note of each pair ends, with the vowels that go on with it."""
        for n, (_, j) in enumerate(pairs):
            end, after = notes[j][1], pairs[n + 1][1] if n + 1 < len(pairs) else len(notes)
            for held_on in notes[j + 1 : after]:
                if held_on[0] - end > 0.05 or not held_on[3] and held_on[2] != notes[j][2][-1]:
                    break
                end = held_on[1]
            yield end

    def turns(i, pairs, notes):
        """Of each pair's sound, the notes at another pitch it goes on to: [start, end]. A vowel another line's words are laid on is not its own."""
        taken = {j for notes_, by in zip(sung, whole) if notes_ is notes for x, others in by.items() if x != i for _, j in others}
        for (_, j), end in zip(pairs, ends(pairs, notes)):
            pitch, out = notes[j][5], []
            for x in range(j + 1, len(notes)):
                n = notes[x]
                if n[1] > end + 0.001 or x in taken and not n[3]:
                    break
                if n[5] != pitch:
                    out.append([n[0], n[1]])
                elif out:
                    out[-1][1] = n[1]
                pitch = n[5]
            yield out

    def together(i, pairs, notes):
        """The pairs without a few at either end that lie past a rest and are no sure match: those notes sing another line."""
        exact = lambda g: sum(1 for k, j in g if not said[i][k][2] and said[i][k][1] == notes[j][2])  # noqa: E731
        runs, last = [], None
        for pair, end in zip(pairs, ends(pairs, notes)):
            if last is None or notes[pair[1]][0] - last > LONG_REST:
                runs.append([])
            if last is None or notes[pair[1]][0] - last > 0.6:
                runs[-1].append([])
            runs[-1][-1].append(pair)
            last = end
        # However well they match, notes on the far side of an interlude are not this line's.
        groups = max(runs, key=lambda r: sum(map(exact, r)), default=[])
        while len(groups) > 1:
            loose = []
            for edge, beside in ((0, 1), (-1, -2)):
                g = groups[edge]
                lo, hi = sorted((g[-1 if edge == 0 else 0][1], groups[beside][0 if edge == 0 else -1][1]))
                right, firm = exact(g), sum(1 for k, _ in g if not said[i][k][2])
                between = any(not n[3] for n in notes[lo + 1 : hi])
                if not (right >= 2 and right >= 0.6 * firm or right >= 1 and right == firm and not between):
                    loose.append((right, edge))
            if not loose:
                break
            groups.pop(min(loose)[1])
        return [p for g in groups for p in g]

    def fit(i, pairs, notes):
        """Of one line's pairs [(sound, note)]: how many of its firm sounds are right, its units' times, those read otherwise, and the units sung just as read."""
        pairs = together(i, pairs, notes)
        firm = [k for k, x in enumerate(said[i]) if not x[2]]
        hits = {k for k, j in pairs if not said[i][k][2] and said[i][k][1] == notes[j][2]}
        right = len(hits)
        sure = {said[i][k][0] for k in hits} - {said[i][k][0] for k in firm if k not in hits}
        times = [None] * len(read[i][0])
        for (k, j), end, on in zip(pairs, ends(pairs, notes), turns(i, pairs, notes)):
            u = said[i][k][0]
            on = [*(times[u][3] if times[u] else []), *on]
            begins = times[u][2] if times[u] else [None] * sum(x[0] == u for x in said[i])
            begins[k - next(n for n, x in enumerate(said[i]) if x[0] == u)] = notes[j][0] if notes[j][4] else None
            times[u] = [times[u][0] if times[u] else notes[j][0], end, begins, on]
        odd = []
        for u in range(len(read[i][0])):
            own = [k for k, x in enumerate(said[i]) if x[0] == u and not x[2]]
            lo = max((j for k, j in pairs if own and k < own[0]), default=None)
            hi = min((j for k, j in pairs if own and k > own[-1]), default=None)
            if not own or hi is None:
                continue
            # Before a line's first word nothing tells where its notes begin: a few are shown.
            first = lo is None
            got = [n[2] for n in notes[max(0, hi - len(own) - 2) if first else lo + 1 : hi] if not n[3] and n[2] != "q"]
            if [said[i][k][1] for k in own] != (got[-len(own) :] if first else got):
                odd.append([*read[i][0][u], " ".join(got)])
        units, text = read[i][0], lines[i]["text"]
        others = {}
        for u in range(len(units) if known else 0):
            # Kanji read one by one may be one word to the singer (何時, いつ).
            for v in (u, u + 1):
                if v < len(units) and (v == u or units[u][1] == units[v][0]) and all(kanji(text[a:b]) for a, b, _ in units[u : v + 1]) and not any(u <= y for _, y in others):
                    kana = sung_as(i, u, v, dict(pairs), sure >= {u, v}, notes)
                    if kana:
                        others[(u, v)] = kana
        return right / max(1, len(firm)), times, odd, sure, others

    def sung_as(i, u, v, at, sure, notes):
        """The kana the notes sing for the kanji of units u to v, when that is another reading: all notes between the sounds beside them, if those are where they should be."""
        units = read[i][0]
        a, b = units[u][0], units[v][1]
        own = [k for k, x in enumerate(said[i]) if u <= x[0] <= v]
        sizes = {x[0] for x in said[i]}
        # Beside a Latin word nothing tells whose the notes are.
        if not own or any(0 <= w < len(units) and w not in sizes for w in (u - 1, v + 1)):
            return None
        before = max((k for k in range(own[0]) if not said[i][k][2]), default=None)
        after = min((k for k in range(own[-1] + 1, len(said[i])) if not said[i][k][2]), default=None)
        beside = [k for k in (before, after) if k is not None]
        # A tuner may write the particles as they are spelled.
        if not beside or not all(k in at and (said[i][k][1] == notes[at[k]][2] or {said[i][k][1], notes[at[k]][2]} in ({"ha", "wa"}, {"he", "e"})) for k in beside):
            return None
        lo = at[before] + 1 if before is not None else at[after]
        hi = at[after] if after is not None else lo
        edge = len(beside) == 1
        if edge:
            # The first or last word of a line goes to the nearest rest or to the next line's notes.
            taken = {j for notes_, by in zip(sung, whole) if notes_ is notes for x, pairs in by.items() if x != i for k, j in pairs if said[x][k][1] == notes[j][2]}
            # A single note of another line's is more likely a chance likeness.
            while before is None and lo > 0 and not {lo - 1, lo - 2} <= taken and notes[lo][0] - notes[lo - 1][1] < 0.2:
                lo -= 1
            while after is None and hi < len(notes) and not {hi, hi + 1} <= taken and notes[hi][0] - notes[hi - 1][1] < 0.2:
                hi += 1
        mine = [said[i][k][1] for k in own]
        raw = [n[2] for n in notes[lo:hi] if not n[3]]
        got = [s for p, s in zip(["", *raw], raw) if not (s in "aiueo" and p[-1:] == s)]

        # Tuners leave out sounds: fewer of the same are the same reading.
        if within(got, mine) or before is not None and got[0] == said[i][before][1][-1] and within(got[1:], mine) or edge and sure:
            return None
        ours, theirs = core(mine), core(got)
        if not theirs or ours == theirs:
            return None
        kanas = {k: core(held(sound(m) for m in morae(k))) for k in known(lines[i]["text"], a, b)}
        for k, c in sorted(kanas.items(), key=lambda x: x[1] != theirs):
            if c == theirs or edge and c != ours and len(c) > 1 and (theirs[-len(c) :] if before is None else theirs[: len(c)]) == c:
                return k
        # They also bend sounds for the voice's sake (bu as mu): what is still like our reading is no other one, unless the dictionary knows it.
        if within(ours, theirs) or len(ours) == len(theirs) == 1 and ours[0] in "aiueo" and theirs[0] in "aiueo" or alike(ours, theirs) >= 0.5 * max(len(ours), len(theirs)):
            return None
        if edge and len(theirs) > len(ours) + 1 or len(got) > 5 * len(kanji(lines[i]["text"][a:b])) or not all(s in KANA_OF for s in got):
            return None
        return "".join(KANA_OF[s] for s in got)

    def foreign(i, times, lag):
        """Puts the line's Latin words, letter by letter, on the notes left for them."""
        units = read[i][0]
        latin = [re.search("[A-Za-z]", k) is not None for _, _, k in units]
        u = 0
        while u < len(units):
            if not latin[u]:
                u += 1
                continue
            v = next((x for x in range(u, len(units)) if not latin[x]), len(units))
            begun, lo = max(((t[0], t[1] - 0.05) for t in times[:u] if t), default=(None, lines[i]["start"] + lag - 1.55))
            hi = min((t[0] for t in times[v:] if t), default=lines[i]["end"] + lag + 1.5)
            asked = [(c, w) for w in range(u, v) for c in spelled(units[w][2])]
            hard = sum(c not in "aiueo" for c, _ in asked)
            # The sound sung when the word before begins its last unit.
            last = next((s for w, s, _ in said[i] if begun is not None and times[w] and times[w][0] == begun), None)
            best = None
            for notes in sung:
                # Another voice may come in while the word before is still held.
                there = [n[2] for n in notes if begun is not None and abs(n[0] - begun) < 0.04]
                since = begun - 0.04 if there and last is not None and last not in there else lo if begun is None or there else begun + 0.05
                near = [n for n in notes if since <= n[0] < hi and not n[3] and n[2] != "q"]
                letters = [(c, j) for j, n in enumerate(near) for c in spelled(n[2])]
                pairs = lay([(c, c in "aiueo") for c, _ in asked], [(c, False) for c, _ in letters], True, same_letter)
                got = sum(asked[a][0] not in "aiueo" for a, _ in pairs)
                if len(pairs) < min(2, len(asked)) or got < 0.6 * hard or best and got <= best[0]:
                    continue
                spans = {}
                for a, b in pairs:
                    w, j = asked[a][1], letters[b][1]
                    spans[w] = [min(j, spans[w][0]) if w in spans else j, j]
                # A little word may be sung on the last of the notes of the one before it (look at: ru ke).
                for w in range(u + 1, v):
                    if w not in spans and w - 1 in spans and spans[w - 1][0] < spans[w - 1][1] and len(spelled(units[w][2])) <= 2:
                        spans[w] = [spans[w - 1][1]] * 2
                        spans[w - 1][1] -= 1
                if set(spans) != set(range(u, v)):
                    continue
                # A word that begins with a vowel may be sung from a note before the letter that was found (I: a-i).
                for w, (a, _) in spans.items():
                    if a > 0 and spelled(units[w][2])[0] in "aiueo" and near[a][0] - near[a - 1][1] < 0.05 and all(a - 1 > s[1] for x, s in spans.items() if x < w):
                        spans[w][0] = a - 1
                best = (got, {w: [near[a][0], near[b][1]] for w, (a, b) in spans.items()})
            for w, t in (best[1] if best else {}).items():
                times[w] = t
            u = v

    def fill(i, times):
        """What has no note of its own (the ール of a ロール sung on one note) shares the note before it, unless singing goes on to the next."""
        size = [weight(k) for _, _, k in read[i][0]]
        for u, t in enumerate(list(times)):
            v = next((x for x in range(u + 1, len(times)) if times[x]), len(times))
            if t is None or v < len(times) and times[v][0] - t[1] < 0.35:
                continue
            # Latin words the file leaves out are not part of that note.
            v = next((x for x in range(u + 1, v) if re.search("[A-Za-z]", read[i][0][x][2])), v)
            if v == u + 1:
                continue
            at, total = t[0], sum(size[u:v])
            step = max((t[1] - t[0]) / total, 0.1)
            for x in range(u, v):
                times[x] = [at, at + step * size[x], *(t[2:] if x == u else [])]
                at = times[x][1]

    def voices(i, times):
        """Which of the tracks sings each unit: its number, or None where several do or none is found. What has no note of its own goes with the unit before it."""
        out = []
        for u, t in enumerate(times):
            begins = t[2] if t and len(t) > 2 else [t[0]] if t else []
            asked = [(x, s) for x, s in zip(begins, [s for v, s, _ in said[i] if v == u] or [None]) if x is not None]
            # Two voices may sing other words at once: the one with this sound is meant, unless the file spells it otherwise.
            for strict in (True, False):
                got = [v for v, notes in enumerate(sung[: len(tracks)]) if asked and 2 * sum(any(abs(n[0] - x) < 0.04 and (not strict or n[2] == s) for n in notes) for x, s in asked) >= len(asked)]
                if got:
                    break
            out.append(got or None)
        for u in [*range(1, len(out)), *range(len(out) - 2, -1, -1)]:
            out[u] = out[u] or out[u - 1 if u and out[u - 1] else u + 1 if u + 1 < len(out) else u]
        # A single unit unlike those beside it is a harmony that sets in a moment early or late, not a singer's turn.
        for u in range(len(out)):
            beside = [out[x] for x in (u - 1, u + 1) if 0 <= x < len(out)]
            if len(out) > 3 and all(v != out[u] for v in beside) and all(v == beside[0] for v in beside):
                out[u] = beside[0]
        return [v[0] if v and len(v) == 1 else None for v in out]

    whole = []
    for notes in sung:
        by = {}
        for a, j in lay([(said[i][k][1], said[i][k][2]) for i, k in flat], [(n[2], n[3]) for n in notes], False):
            by.setdefault(flat[a][0], []).append((flat[a][1], j))
        whole.append(by)
    lags = [notes[pairs[0][1]][0] - lines[i]["start"] for notes, by in zip(sung, whole) for i, pairs in by.items() if pairs[0][0] == 0 and fit(i, pairs, notes)[0] > 0.7]
    lag, count = crowd(lags, 0.6)
    if count < 3:
        return {}, None
    out = {}
    for i, l in enumerate(lines):
        if not said[i]:
            times = [None] * len(read[i][0])
            foreign(i, times, lag)
            if any(times):
                out[i] = (times, 1.0, [], voices(i, times))
            continue
        found = []
        for notes, by in zip(sung, whole):
            near = [j for j, n in enumerate(notes) if l["start"] - 1.5 < n[0] - lag < l["end"] + 1.5]
            tries = [by[i]] if i in by and abs(notes[by[i][0][1]][0] - lag - l["start"]) < 1.5 else []
            # A line written as lasting up to the next one, past an interlude, is looked for on either side of it.
            cuts = [0, *(x for x in range(1, len(near)) if notes[near[x]][0] - notes[near[x - 1]][1] > LONG_REST), len(near)]
            for part in [near[a:b] for a, b in zip(cuts, cuts[1:]) if a < b]:
                tries.append([(k, j + part[0]) for k, j in lay([x[1:] for x in said[i]], [(notes[j][2], notes[j][3]) for j in part], True)])
            theirs = {notes[j][0] for x, pairs in by.items() if x != i for _, j in pairs}
            for got in [fit(i, pairs, notes) for pairs in tries if pairs]:
                at = [t for t in got[1] if t]
                own = 2 * sum(t[0] in theirs for t in at) <= len(at)
                # Of places that fit as well (an echo, words said again) it is the one no other line has, the nearest to where it is written, the one sung without a break.
                found.append((*got, (not own, abs(at[0][0] - lag - l["start"]), at[-1][1]) if at else (True, 0, 0)))
        found.sort(key=lambda x: (-x[0], x[5]))
        if not found or found[0][0] < 0.6:
            continue
        times = found[0][1]
        # A line two voices share: what the best one leaves out is taken from the other, where it falls in between.
        odd = [[lines[i]["text"][a:b], k, got] for a, b, k, got in found[0][2]]
        if other is not None and found[0][4]:
            other[i] = found[0][4]
        for _, second, _, sure, *_ in found[1:]:
            for u, t in enumerate(second):
                before = max((x[0] for x in times[:u] if x), default=0)
                after = min((x[0] for x in times[u + 1 :] if x), default=1e9)
                if times[u] is None and t and u in sure and before < t[0] < after:
                    times[u] = t
        foreign(i, times, lag)
        fill(i, times)
        out[i] = (times, round(found[0][0], 2), odd, voices(i, times))
    # A line the file leaves out may find some of its words in the next one: notes another line fits better are not its own.
    begins = {i: {x for t in o[0] if t and len(t) > 2 for x in t[2] if x is not None} for i, o in out.items()}
    for i in [i for i in out if begins[i] and any(out[j][1] > out[i][1] and 2 * len(begins[i] & begins[j]) >= len(begins[i]) for j in out)]:
        del out[i]
    return out, lag


def respell(line, kanas):
    """A read line with other readings for some of its units: {(first unit, last): kana}. Those read together become one."""
    units, phrases = line
    owner, new = {}, []
    for u, (a, b, k) in enumerate(units):
        span = next((s for s in kanas if s[0] <= u <= s[1]), None)
        if span is None or u == span[0]:
            new.append((a, units[span[1]][1] if span else b, kanas[span] if span else k))
        owner[u] = (len(new) - 1, span)
    out, done = [], set()
    for first, letters in phrases:
        now = []
        for u in dict.fromkeys(x[1] for x in letters):
            at, span = owner[u]
            if span is None:
                now += [[c, at, s, at, e] for c, w, s, _, e in letters if w == u]
            elif span not in done:
                done.add(span)
                spell(now, at, kanas[span])
        if now:
            out.append([first, now])
    return new, out


def knower(tagger):
    """All readings the dictionary has for the kanji from a to b of a text, alone or as the stem of a word."""
    @lru_cache(None)
    def readings(word):
        nodes = [n[0] for n in tagger.nbestToNodeList(word, 30) if len(n) == 1]
        return {hira(k) for n in nodes for k in (feature(n, "kana"), feature(n, "pron")) if k}

    def known(text, a, b):
        out = []
        for end in range(b, min(len(text), b + 2) + 1):
            if end > b and not is_kana(text[end - 1]):
                break
            out += sorted(p[0][1] for k in readings(text[a:end]) for p in [split(text[a:end], k)] if p[0][0] == text[a:b])
        return [k for k in dict.fromkeys(out) if morae(k) and "ー" not in k]

    return known


def resung(tagger, lines, read, tracks):
    """The lines read again as the notes sing them. The notes come before the dictionary and the caller's readings: those only say which notes are whose."""
    known = knower(tagger)
    for _ in range(2):
        other = {}
        now = sing(lines, read, tracks, other, known)[0]
        if not other:
            break
        tried = [respell(r, other.get(i, {})) for i, r in enumerate(read)]
        got = sing(lines, tried, tracks)[0]
        read = [t if i in other and i in got and got[i][1] >= now[i][1] else r for i, (t, r) in enumerate(zip(tried, read))]
    return read


def attacks(x, rate):
    """When sounds set in: (times, how much louder each band has become), every 5 ms."""
    import numpy as np

    size, hop = 1024 * rate // 22050, rate // 200
    at = np.arange(0, len(x) - size, hop)
    window = np.hanning(size)
    s = np.log1p(200 * np.abs(np.stack([np.fft.rfft(x[i : i + size] * window) for i in at])))
    rise = np.maximum(0, s[2:] - s[:-2]).mean(1)
    return (at[1:-1] + size / 2) / rate, (rise - rise.mean()) / (rise.std() + 1e-9)


def settle(starts, by, reach, sounds):
    """The shift near `by` at which the most sounds set in where notes start, and how far that stands above a usual shift."""
    import numpy as np

    t, rise = sounds
    starts = np.array(sorted({round(s, 3) for s in starts}))
    starts = starts[(starts + by > t[0] + reach) & (starts + by < t[-1] - reach)]
    if len(starts) < 12:
        return by, 0.0, len(starts)
    tries = by + np.arange(-reach, reach + 0.001, 0.005)
    got = np.array([np.interp(starts + g, t, rise).mean() for g in tries])
    return float(tries[got.argmax()]), round(float(got.max() - np.median(got)), 2), len(starts)


def fits(starts, by, sounds):
    """How much later than `by`, up to two seconds either way, the notes also start where sounds set in: each at least half as clear as the clearest. A place between them is wrong whoever names it."""
    import numpy as np

    t, rise = sounds
    starts = np.array(sorted({round(s, 3) for s in starts}))
    tries = np.arange(-400, 401) * 0.005
    got = np.array([np.interp(starts + by + g, t, rise).mean() for g in tries])
    got -= np.median(got)
    return [round(float(tries[i]), 3) for i in range(1, len(got) - 1) if got[i - 1] <= got[i] > got[i + 1] and got[i] >= got.max() / 2]


def later(t, by):
    """A unit's time [start, end, the start of each mora, the notes held on to] moved, None staying None."""
    return None if t is None else [later(x, by) for x in t] if isinstance(t, (list, tuple)) else round(t + by, 3)


def melody(tracks, by, key=0):
    """The notes to play under the singing, as [start, end, pitch]: those of the voice with the most notes, and of the others where it rests.
    What another voice sings mostly in such a rest is played whole, though it sets in while the last note before is still held."""
    out = []
    for notes in sorted(tracks, key=len, reverse=True):
        # Breaths and lone consonants have no pitch.
        own = [n for n in notes if note_sounds(n[2]) or re.search("[aeiou]", n[2]) and not re.search("br|息", n[2])]
        runs = []
        for n in own:
            if not runs or n[0] - runs[-1][-1][1] > 0.25:
                runs.append([])
            runs[-1].append(n)
        now = []
        for run in runs:
            free = [n for n in run if not any(m[0] < n[1] - 0.03 and n[0] < m[1] - 0.03 for m in out)]
            now += run if 2 * len(free) > len(run) else free
        out += now
    return [[round(n[0] + by, 3), round(n[1] + by, 3), n[3] + key] for n in sorted(out, key=lambda n: n[0])]


def key_of(tracks, by, voice, rate):
    """How many semitones the voice sings above the file's notes, octaves aside, and how much better that fits than the notes as written."""
    import numpy as np

    size, fits, n = 8192, np.zeros(12), 0
    for a, b, _, pitch in (x for notes in tracks for x in notes):
        part = voice[max(0, int((a + by + 0.03) * rate)) : max(0, int((b + by) * rate))][:size]
        if len(part) < 0.08 * rate or np.abs(part).max() < 0.02:
            continue
        s = np.abs(np.fft.rfft(part * np.hanning(len(part)), size))
        s /= s.max() + 1e-9
        for k in range(12):
            hz = 440 * 2 ** ((pitch - 69 + k) / 12)
            # The octave below stands for a file written an octave off.
            fits[k] += sum(s[int(round(hz * o * size / rate)) + d] for o in (0.5, 1, 2) for d in (-1, 0, 1) if hz * o * 2 < rate)
        n += 1
    best = int(fits.argmax())
    ratio = float(fits[best] / (fits[0] + 1e-9))
    return (best if best <= 6 else best - 12) if n >= 10 and ratio > 1.2 else 0, [best, round(ratio, 2), n]


def tune(lines, read, tracks, voiced, offset, heard):
    """Units' times by a tuning file and its melody, in the backing's time. The file and the backing differ by one shift: the voice says it, the band makes it exact."""
    sung, lag = sing(lines, read, tracks)
    if lag is None:
        return {}, {"why": "the lyrics do not fit the tuning file"}, []
    if offset is None:
        placed = {i: ([later(t, -lag) for t in times], *rest) for i, (times, *rest) in sung.items()}
        return placed, {"lines": len(placed), "by": "written times"}, melody(tracks, -lag)

    def judge(placed):
        pairs = [v[0] - s[0] for i, (times, _) in placed.items() if i in sung for v, s in zip(times, sung[i][0]) if v and s]
        near, count = crowd(pairs, 0.12)
        return near, count, len(pairs), count >= 10 and count >= 0.4 * len(pairs)

    near, count, of, sure = judge(voiced)
    if not sure:
        # The written lines led nowhere, but the notes say when each line is sung: asked there, the voice may still answer.
        emissions, letters, length = heard
        spans = {i: [t for t in x[0] if t] for i, x in sung.items()}
        there = [{"start": spans[i][0][0] - lag, "end": spans[i][-1][1] - lag} if i in spans else {"start": -1e6, "end": -1e6} for i in range(len(lines))]
        near, count, of, sure = max((judge(place(there, read, offset, e, letters, length, 2.5)) for e in emissions), key=lambda x: x[1])
    starts = [n[0] for notes in tracks for n in notes if note_sounds(n[2]) not in ([], ["="])]
    singing = load("vocals.wav", 22050).numpy()
    voice = attacks(singing, 22050)
    band = attacks(load("backing.wav", 22050).numpy(), 22050)
    by, clear, n = settle(starts, near if sure else -lag, 0.12, (voice[0] + offset, voice[1]))
    exact, firm, _ = settle(starts, by, 0.05, band)
    quarters = [starts[k * len(starts) // 4 : (k + 1) * len(starts) // 4] for k in range(4)] if len(tracks) == 1 else []
    said = {"lines": len(sung), "pairs": [of, count, round(near, 3)], "written": round(-lag, 3), "voice": [round(by, 3), clear, n], "band": [round(exact, 3), firm], "fits": fits(starts, exact, band), "quarters": [round(settle(q, exact, 0.1, band)[0] - exact, 3) for q in quarters]}
    key, said["key"] = key_of(tracks, exact - offset, singing, 22050)
    return {i: ([later(t, exact) for t in times], *rest) for i, (times, *rest) in sung.items()}, said, melody(tracks, exact, key)


def main():
    args = json.loads((JOB / "args.json").read_text())
    tagger = fugashi.Tagger()
    lines = args["lines"]
    read = [read_line(tagger, l["text"], args["readings"]) for l in lines]
    if args.get("scores"):
        read = resung(tagger, lines, read, args["scores"])
    result = {"lines": [{"units": [[a, b, weight(k)] for a, b, k in units], "phrases": p, "ruby": [[a, b, hira(k)] for a, b, k in units if kanji(l["text"][a:b]) and is_kana(k[0])]} for l, (units, p) in zip(lines, read)]}
    placed, offset, heard = {}, None, None
    if (JOB / "vocals.wav").exists():
        rate = 11025
        offset, peak = find(load("excerpt.wav", rate), load("backing.wav", rate), rate)
        result.update(offset=round(offset, 3), peak=round(peak, 1))
        heard = listen(*(load(f, 16000) for f in ["vocals.wav", "excerpt.wav", *sorted(p.name for p in JOB.glob("singer*.wav"))]))
        placed, _ = align(lines, read, offset, *heard)
    voiced = dict(placed)
    if args.get("scores"):
        tuned, result["tuned"], result["melody"] = tune(lines, read, args["scores"], placed, offset, heard)
        for i, (times, score, odd, voices) in tuned.items():
            if i in placed:
                # What the voice says stays beside the notes: it may tell when a word without a note is sung.
                result["lines"][i]["heard"] = [[t and t[:2] for t in placed[i][0]], placed[i][1]]
            placed[i] = (times, score)
            result["lines"][i].update(by="score", odd=odd, voices=voices)
    shift = agreed(lines, placed)
    result["moved"] = round(shift, 3)
    if heard:
        mend(lines, read, placed, voiced, shift, offset, *heard)
    for i, (times, score) in placed.items():
        result["lines"][i].update(times=times, score=score)
    (JOB / "result.json").write_text(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
