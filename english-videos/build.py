# -*- coding: utf-8 -*-
"""Build one short video per lesson: British neural voices, dialogue scenes,
then key words and phrases with stressed syllables, slow and natural speed.

Usage:  python build.py            -> all 20 lessons
        python build.py 1 5 12     -> only those lesson numbers
"""
import asyncio
import hashlib
import os
import subprocess
import sys

import edge_tts
from PIL import Image, ImageDraw, ImageFont

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from lessons import LESSONS  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "output")
WORK = r"C:\Users\umar\AppData\Local\Temp\claude\s\931876585947\scratchpad\eng"
IMG = os.path.join(WORK, "img")
TTS = os.path.join(WORK, "tts")
SEG = os.path.join(WORK, "seg")
FFMPEG = (r"C:\Users\umar\AppData\Local\Microsoft\WinGet\Packages"
          r"\Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe"
          r"\ffmpeg-9.1-full_build\bin\ffmpeg.exe")
FFPROBE = FFMPEG.replace("ffmpeg.exe", "ffprobe.exe")

SONIA = "en-GB-SoniaNeural"   # British female
RYAN = "en-GB-RyanNeural"     # British male
SPEAKERS = {
    "S": ("Sophie", SONIA, (46, 196, 182)),
    "J": ("James", RYAN, (255, 183, 3)),
}

W, H = 1280, 720
BG_TOP, BG_BOT = (13, 27, 62), (27, 58, 107)
WHITE = (255, 255, 255)
MUTED = (150, 170, 208)
DARK = (20, 33, 61)
AMBER = (255, 183, 3)
CYAN = (127, 216, 255)
TEAL = (46, 196, 182)
BAR_BG = (34, 64, 111)
CARD_BG = (255, 255, 255)

FONT_DIR = r"C:\Windows\Fonts"


def font(name, size, fallback="arial.ttf"):
    path = os.path.join(FONT_DIR, name)
    if not os.path.exists(path):
        path = os.path.join(FONT_DIR, fallback)
    return ImageFont.truetype(path, size)


F_HEAD = font("segoeuib.ttf", 28)
F_PILL = font("segoeuib.ttf", 22)
F_PREV = font("segoeui.ttf", 30)
F_PREV_B = font("segoeuib.ttf", 30)
F_LINE = font("segoeui.ttf", 44)
F_LINE_B = font("segoeuib.ttf", 44)
F_NAME = font("segoeuib.ttf", 26)
F_FOOT = font("segoeui.ttf", 24)
F_PHRASE = font("segoeuib.ttf", 80)
F_PHRASE_N = font("segoeui.ttf", 80)
F_IPA = font("segoeui.ttf", 42)
F_BIG = font("segoeuib.ttf", 92)
F_KICK = font("segoeuib.ttf", 44)
F_OBJ = font("segoeui.ttf", 36)
F_LABEL = font("segoeui.ttf", 30)


# ---------- text helpers: [brackets] mark stressed parts ----------
def parse(s):
    out, st = [], False
    for c in s:
        if c == "[":
            st = True
        elif c == "]":
            st = False
        else:
            out.append((c, st))
    return out


def plain(s):
    return "".join(c for c, _ in parse(s))


def words_of(chars):
    words, cur = [], []
    for ch in chars:
        if ch[0] == " ":
            if cur:
                words.append(cur)
                cur = []
        else:
            cur.append(ch)
    if cur:
        words.append(cur)
    return words


def char_w(ch, fn, fs):
    c, st = ch
    return (fs if st else fn).getlength(c)


def word_w(word, fn, fs):
    return sum(char_w(c, fn, fs) for c in word)


def wrap(text, fn, fs, max_w):
    words = words_of(parse(text))
    space = fn.getlength(" ")
    lines, line, lw = [], [], 0
    for wd in words:
        ww = word_w(wd, fn, fs)
        need = ww if not line else lw + space + ww
        if line and need > max_w:
            lines.append(line)
            line, lw = [wd], ww
        else:
            line.append(wd)
            lw = need
    if line:
        lines.append(line)
    return lines


def line_w(line, fn, fs):
    space = fn.getlength(" ")
    return sum(word_w(w, fn, fs) for w in line) + space * (len(line) - 1)


def draw_lines(d, lines, x, y, lh, fn, fs, col, scol, align="left", max_w=None):
    space = fn.getlength(" ")
    for i, line in enumerate(lines):
        lw = line_w(line, fn, fs)
        if align == "center":
            cx = x + (max_w - lw) / 2
        else:
            cx = x
        yy = y + i * lh
        for wi, wd in enumerate(line):
            for c, st in wd:
                f = fs if st else fn
                color = scol if st else col
                d.text((cx, yy), c, font=f, fill=color)
                cx += f.getlength(c)
            if wi < len(line) - 1:
                cx += space
    return len(lines) * lh


def gradient():
    img = Image.new("RGB", (W, H))
    d = ImageDraw.Draw(img)
    for y in range(H):
        t = y / (H - 1)
        c = tuple(int(BG_TOP[i] + (BG_BOT[i] - BG_TOP[i]) * t) for i in range(3))
        d.line([(0, y), (W, y)], fill=c)
    return img


BG = gradient()


def header(d, no, title, kicker, frac):
    d.text((60, 34), f"LESSON {no}  \u00b7  {title.upper()}", font=F_HEAD, fill=MUTED)
    pill = kicker
    tw = F_PILL.getlength(pill)
    d.rounded_rectangle([1220 - tw - 36, 30, 1220, 66], radius=18, fill=BAR_BG)
    d.text((1220 - tw - 18, 36), pill, font=F_PILL, fill=WHITE)
    d.rounded_rectangle([60, 92, 1220, 100], radius=4, fill=BAR_BG)
    d.rounded_rectangle([60, 92, 60 + int(1160 * frac), 100], radius=4, fill=TEAL)


def new_img():
    return BG.copy(), None


def title_img(no, title, objective, path):
    img = BG.copy()
    d = ImageDraw.Draw(img)
    d.text((W / 2 - F_KICK.getlength(f"LESSON {no}") / 2, 170), f"LESSON {no}",
           font=F_KICK, fill=TEAL)
    lines = wrap(title, F_BIG, F_BIG, 1120)
    lh = 110
    y0 = 240
    draw_lines(d, lines, 0, y0, lh, F_BIG, F_BIG, WHITE, WHITE, align="center", max_w=W)
    oy = y0 + len(lines) * lh + 30
    olines = wrap(objective, F_OBJ, F_OBJ, 1000)
    draw_lines(d, olines, 0, oy, 50, F_OBJ, F_OBJ, MUTED, MUTED, align="center", max_w=W)
    img.save(path)


def dialogue_img(lesson, idx, path):
    img = BG.copy()
    d = ImageDraw.Draw(img)
    lines = lesson["dialogue"]
    header(d, lesson["no"], lesson["title"], "BRITISH ENGLISH", (idx + 1) / len(lines))
    # previous lines (most recent two)
    y = 128
    for j in range(max(0, idx - 2), idx):
        spk, text = lines[j]
        name, _, col = SPEAKERS[spk]
        prefix = f"{name}: "
        pw = F_PREV_B.getlength(prefix)
        d.text((60, y), prefix, font=F_PREV_B, fill=col)
        wrapped = wrap(text, F_PREV, F_PREV, 1160 - pw)
        draw_lines(d, wrapped[:1], 60 + pw, y, 40, F_PREV, F_PREV, MUTED, MUTED)
        if len(wrapped) > 1:
            draw_lines(d, wrapped[1:2], 60, y + 40, 40, F_PREV, F_PREV, MUTED, MUTED)
            y += 40
        y += 58
    # current card
    spk, text = lines[idx]
    name, _, col = SPEAKERS[spk]
    d.rounded_rectangle([60, 372, 1220, 660], radius=28, fill=CARD_BG)
    nw = F_NAME.getlength(name)
    d.rounded_rectangle([90, 396, 90 + nw + 36, 436], radius=20, fill=col)
    d.text((108, 401), name, font=F_NAME, fill=DARK)
    body = wrap(text, F_LINE, F_LINE_B, 1100)
    draw_lines(d, body, 90, 468, 60, F_LINE, F_LINE_B, DARK, (0, 128, 120))
    d.text((60, 684), "Listen to the conversation. Then say each phrase aloud.",
           font=F_FOOT, fill=MUTED)
    img.save(path)


def phrase_img(lesson, k, n, phrase, ipa, path):
    img = BG.copy()
    d = ImageDraw.Draw(img)
    header(d, lesson["no"], lesson["title"], "KEY WORDS & PHRASES", (k + 1) / n)
    lines = wrap(phrase, F_PHRASE, F_PHRASE, 1120)
    lh = 100
    total = len(lines) * lh
    y0 = 300 - total / 2 - 30
    draw_lines(d, lines, 0, y0, lh, F_PHRASE_N, F_PHRASE, WHITE, AMBER,
               align="center", max_w=W)
    iw = F_IPA.getlength(ipa)
    d.text((W / 2 - iw / 2, y0 + total + 24), ipa, font=F_IPA, fill=CYAN)
    d.rounded_rectangle([250, 560, 1030, 622], radius=30, fill=BAR_BG)
    label = "Amber = stressed word.  Listen slow, then natural speed."
    lw = F_LABEL.getlength(label)
    d.text((W / 2 - lw / 2, 575), label, font=F_LABEL, fill=WHITE)
    d.text((60, 684), f"Phrase {k + 1} of {n}", font=F_FOOT, fill=MUTED)
    img.save(path)


def outro_img(path):
    img = BG.copy()
    d = ImageDraw.Draw(img)
    t1 = "PRACTISE NOW"
    d.text((W / 2 - F_KICK.getlength(t1) / 2, 220), t1, font=F_KICK, fill=TEAL)
    t2 = "Say each phrase aloud."
    d.text((W / 2 - F_BIG.getlength(t2) / 2, 300), t2, font=F_BIG, fill=WHITE)
    t3 = "Then repeat the conversation with a partner."
    d.text((W / 2 - F_OBJ.getlength(t3) / 2, 430), t3, font=F_OBJ, fill=MUTED)
    img.save(path)


# ---------- audio ----------
def tts_path(text, voice, rate):
    h = hashlib.sha1(f"{voice}|{rate}|{text}".encode("utf-8")).hexdigest()[:16]
    return os.path.join(TTS, h + ".mp3")


async def synth_all(specs):
    sem = asyncio.Semaphore(6)

    async def one(text, voice, rate, path):
        if os.path.exists(path) and os.path.getsize(path) > 0:
            return
        async with sem:
            last = None
            for _ in range(4):
                try:
                    await edge_tts.Communicate(text, voice, rate=rate).save(path)
                    return
                except Exception as e:  # network hiccup: retry
                    last = e
                    await asyncio.sleep(2)
            raise last

    await asyncio.gather(*[one(*s) for s in specs])


def run(cmd):
    subprocess.run(cmd, check=True, capture_output=True)


def duration(path):
    r = subprocess.run([FFPROBE, "-v", "error", "-show_entries", "format=duration",
                        "-of", "csv=p=0", path], capture_output=True, text=True)
    return float(r.stdout.strip())


def make_audio(parts, out):
    """parts: mp3 paths (str) or silence seconds (float)."""
    cmd = [FFMPEG, "-y", "-loglevel", "error"]
    filt, labels = [], []
    for i, p in enumerate(parts):
        if isinstance(p, str):
            cmd += ["-i", p]
        else:
            cmd += ["-f", "lavfi", "-t", f"{p:.3f}", "-i", "anullsrc=r=24000:cl=mono"]
        filt.append(f"[{i}:a]aresample=24000,aformat=channel_layouts=mono[a{i}]")
        labels.append(f"[a{i}]")
    filt.append("".join(labels) + f"concat=n={len(parts)}:v=0:a=1[out]")
    cmd += ["-filter_complex", ";".join(filt), "-map", "[out]", "-c:a", "pcm_s16le", out]
    run(cmd)
    return duration(out)


def make_segment(img, wav, dur, out):
    run([FFMPEG, "-y", "-loglevel", "error", "-loop", "1", "-framerate", "25", "-i", img,
         "-i", wav, "-c:v", "libx264", "-tune", "stillimage", "-pix_fmt", "yuv420p",
         "-r", "25", "-c:a", "aac", "-b:a", "160k", "-ar", "44100", "-ac", "2",
         "-af", "apad", "-t", f"{dur:.3f}", out])


TAIL = 0.6


def build_lesson(lesson, scenes_dir):
    no, slug = lesson["no"], lesson["slug"]
    segs = []
    # 1. title narration
    title_text = f"Lesson {no}. {lesson['title']}."
    p = tts_path(title_text, SONIA, "-5%")
    img = os.path.join(IMG, f"{slug}_00_title.png")
    title_img(no, lesson["title"], lesson["objective"], img)
    wav = os.path.join(scenes_dir, "00.wav")
    d = make_audio([p, 0.6], wav)
    seg = os.path.join(scenes_dir, "00.mp4")
    make_segment(img, wav, d + TAIL, seg)
    segs.append(seg)
    # 2. dialogue
    for i, (spk, text) in enumerate(lesson["dialogue"]):
        _, voice, _ = SPEAKERS[spk]
        p = tts_path(plain(text), voice, "-5%")
        img = os.path.join(IMG, f"{slug}_d{i:02d}.png")
        dialogue_img(lesson, i, img)
        wav = os.path.join(scenes_dir, f"d{i:02d}.wav")
        d = make_audio([p, 0.5], wav)
        seg = os.path.join(scenes_dir, f"d{i:02d}.mp4")
        make_segment(img, wav, d + TAIL, seg)
        segs.append(seg)
    # 3. key words and phrases: slow, then natural speed
    n = len(lesson["phrases"])
    for k, (phrase, ipa) in enumerate(lesson["phrases"]):
        txt = plain(phrase)
        slow = tts_path(txt, SONIA, "-35%")
        normal = tts_path(txt, SONIA, "+0%")
        img = os.path.join(IMG, f"{slug}_p{k:02d}.png")
        phrase_img(lesson, k, n, phrase, ipa, img)
        wav = os.path.join(scenes_dir, f"p{k:02d}.wav")
        d = make_audio([slow, 0.8, normal, 0.5], wav)
        seg = os.path.join(scenes_dir, f"p{k:02d}.mp4")
        make_segment(img, wav, d + TAIL, seg)
        segs.append(seg)
    # 4. outro
    img = os.path.join(IMG, f"{slug}_outro.png")
    outro_img(img)
    p = tts_path("Now practise. Say each phrase aloud, then repeat the conversation with a partner.",
                 SONIA, "-5%")
    wav = os.path.join(scenes_dir, "outro.wav")
    d = make_audio([p, 0.5], wav)
    seg = os.path.join(scenes_dir, "outro.mp4")
    make_segment(img, wav, d + TAIL, seg)
    segs.append(seg)
    # concat all segments
    lst = os.path.join(scenes_dir, "list.txt")
    with open(lst, "w", encoding="utf-8") as f:
        for s in segs:
            f.write("file '" + s.replace("\\", "/") + "'\n")
    final = os.path.join(OUT, f"{no:02d}-{slug}.mp4")
    run([FFMPEG, "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", lst,
         "-c", "copy", "-movflags", "+faststart", final])
    return final


def main():
    for d in (IMG, TTS, SEG, OUT):
        os.makedirs(d, exist_ok=True)
    wanted = {int(a) for a in sys.argv[1:]} or {l["no"] for l in LESSONS}
    chosen = [l for l in LESSONS if l["no"] in wanted]

    # collect every speech clip first, then synthesise them concurrently
    specs = []
    for l in chosen:
        specs.append((f"Lesson {l['no']}. {l['title']}.", SONIA, "-5%", tts_path(f"Lesson {l['no']}. {l['title']}.", SONIA, "-5%")))
        for spk, text in l["dialogue"]:
            specs.append((plain(text), SPEAKERS[spk][1], "-5%", tts_path(plain(text), SPEAKERS[spk][1], "-5%")))
        for phrase, _ in l["phrases"]:
            t = plain(phrase)
            specs.append((t, SONIA, "-35%", tts_path(t, SONIA, "-35%")))
            specs.append((t, SONIA, "+0%", tts_path(t, SONIA, "+0%")))
        t = "Now practise. Say each phrase aloud, then repeat the conversation with a partner."
        specs.append((t, SONIA, "-5%", tts_path(t, SONIA, "-5%")))
    asyncio.run(synth_all(specs))
    print(f"speech clips ready: {len(specs)}")

    for l in chosen:
        sdir = os.path.join(SEG, f"{l['no']:02d}")
        os.makedirs(sdir, exist_ok=True)
        out = build_lesson(l, sdir)
        print("built", out, f"{duration(out):.1f}s")


if __name__ == "__main__":
    main()
