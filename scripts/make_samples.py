#!/usr/bin/env python3
"""
Generate placeholder sample clips for every samples/<id>/scene.json.

The footage is ORIGINAL and synthetic (animated blocky characters, tone-burst "dialogue" and a quiet
chord pad as "music"), so there is no third-party content in the repository. Each character's mouth
flaps and its tone sounds exactly during that character's line windows, so the speech detector in the
script editor finds the same windows as the script.

Needs ffmpeg on PATH. Usage:  python3 scripts/make_samples.py [scene-id ...]
To add your own scene: create samples/<id>/scene.json (same format as an exported script pack) and drop
your own video.mp4 next to it; the server lists every folder in samples/.
"""
import json, subprocess, sys, pathlib

ROOT = pathlib.Path(__file__).resolve().parent.parent / "samples"
PITCHES = [196, 247, 311, 392, 466, 523, 587, 659]


def build_graph(pack, with_text):
    dur = pack["video"]["durationMs"] / 1000
    chars, lines = pack["characters"], pack["lines"]
    n = len(chars)
    g = [f"gradients=s=640x360:r=25:d={dur}:c0=0x2a1230:c1=0x0f3a40:x0=0:y0=0:x1=640:y1=360:speed=0.01,format=rgba[bg0]"]
    last = "bg0"
    audio_labels = []
    for i, c in enumerate(chars):
        col = c["color"].lstrip("#")
        wins = [(l["startMs"] / 1000, l["endMs"] / 1000) for l in lines if l["characterId"] == c["id"]]
        talk = "+".join(f"between(t,{a},{b})" for a, b in wins) or "0"
        cx = int(640 * (i + 1) / (n + 1))
        x0, y0 = cx - 60, 105
        sprite = (
            f"color=c=black@0.0:s=120x200:r=25:d={dur},format=rgba,"
            f"drawbox=x=10:y=80:w=100:h=110:color=0x{col}:t=fill:replace=1,"
            f"drawbox=x=25:y=10:w=70:h=66:color=0x{col}:t=fill:replace=1,"
            f"drawbox=x=25:y=10:w=70:h=8:color=0xffffff@0.25:t=fill:replace=1,"
            f"drawbox=x=38:y=30:w=16:h=16:color=white:t=fill:replace=1,drawbox=x=66:y=30:w=16:h=16:color=white:t=fill:replace=1,"
            f"drawbox=x=44:y=34:w=7:h=8:color=0x1b0f1a:t=fill:replace=1,drawbox=x=69:y=34:w=7:h=8:color=0x1b0f1a:t=fill:replace=1,"
            f"drawbox=x=46:y=58:w=28:h=4:color=0x2b1020:t=fill:replace=1,"
            f"drawbox=x=46:y=52:w=28:h=16:color=0x2b1020:t=fill:replace=1:enable='({talk})*gt(sin(t*24),0)'"
            f"[s{i}]"
        )
        g.append(sprite)
        g.append(
            f"[{last}][s{i}]overlay=x='{x0}+8*sin(2*PI*t*0.6+{i})':y='{y0}+6*sin(2*PI*t*1.1+{i*2})':eval=frame:format=auto[o{i}]"
        )
        last = f"o{i}"
        if with_text:
            g.append(f"[{last}]drawtext=text='{c['name']}':fontcolor=white:fontsize=20:x={cx}-text_w/2:y=322:box=1:boxcolor=black@0.35:boxborderw=6[t{i}]")
            last = f"t{i}"
        f = PITCHES[i % len(PITCHES)]
        g.append(
            f"aevalsrc=exprs='0.28*sin(2*PI*{f}*t+2*sin(2*PI*5.5*t))*({talk})*(0.7+0.3*sin(2*PI*3.1*t))':s=44100:d={dur}[a{i}]"
        )
        audio_labels.append(f"[a{i}]")
    if with_text:
        g.append(f"[{last}]drawtext=text='{pack['title']}':fontcolor=white:fontsize=26:x=(w-text_w)/2:y=22,"
                 f"drawtext=text='placeholder footage':fontcolor=white@0.55:fontsize=14:x=(w-text_w)/2:y=56[tt]")
        last = "tt"
    g.append(f"[{last}]format=yuv420p[v]")
    g.append(
        f"aevalsrc=exprs='0.04*(sin(2*PI*110*t)+sin(2*PI*165*t)+sin(2*PI*220*t))*(0.6+0.4*sin(2*PI*0.25*t))':s=44100:d={dur}[pad]"
    )
    g.append(f"{''.join(audio_labels)}[pad]amix=inputs={n + 1}:normalize=0,alimiter=limit=0.9[aout]")
    return ";".join(g), dur


def render(sid):
    d = ROOT / sid
    pack = json.loads((d / "scene.json").read_text())
    out = d / pack["video"].get("file", "video.mp4")
    for with_text in (True, False):
        graph, dur = build_graph(pack, with_text)
        cmd = ["ffmpeg", "-y", "-loglevel", "error", "-filter_complex", graph, "-map", "[v]", "-map", "[aout]", "-t", str(dur),
               "-r", "25", "-c:v", "libx264", "-preset", "veryfast", "-crf", "30", "-pix_fmt", "yuv420p",
               "-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart", str(out)]
        r = subprocess.run(cmd, capture_output=True, text=True)
        if r.returncode == 0:
            print(f"{sid}: wrote {out} ({out.stat().st_size // 1024} KB){'' if with_text else ' (no text overlays: no usable font)'}")
            return
        if not with_text:
            print(r.stderr, file=sys.stderr)
            sys.exit(f"ffmpeg failed for {sid}")


if __name__ == "__main__":
    ids = sys.argv[1:] or sorted(p.name for p in ROOT.iterdir() if (p / "scene.json").exists())
    for sid in ids:
        render(sid)
