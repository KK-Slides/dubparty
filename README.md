# DubParty: group dubbing night

Friends voice the characters of a movie scene on their own phones or laptops, and the app mixes everyone's takes
over the muted clip. The group then watches the finished dub together. No scoring, no voting.

Host screen (laptop/TV) + a controller page per player, joined with a 4-letter code. 2 to 8 players.

## Run it

```bash
npm install            # express, socket.io, ffmpeg.wasm (served locally, no CDN); AWS SDK is optional
npm run samples        # optional: regenerate the placeholder clips (needs ffmpeg + python3)
npm start              # http://localhost:3000/host
npm test               # unit tests (no browser needed)
```

**Phones need HTTPS to use the microphone** (localhost is exempt). Pick one:
- an HTTPS tunnel (`cloudflared tunnel --url http://localhost:3000`, `ngrok http 3000`), then `PUBLIC_URL=https://...`
- `HTTPS_KEY=key.pem HTTPS_CERT=cert.pem npm start` (e.g. certificates from `mkcert`)
- deploy it (Dockerfile included; mount `/data` or use S3)

Config is by environment variables; see `.env.example`.

| Variable | Default | |
|---|---|---|
| `PORT` | 3000 | |
| `ROOM_TTL_HOURS` | 72 | rooms are deleted this long after their last activity (never less than 72 in practice) |
| `MAX_VIDEO_MB` | 200 | upload limit for clips |
| `STORAGE` | local | `local` (folder `DATA_DIR`) or `s3` |
| `S3_BUCKET`, `S3_REGION`, `S3_ENDPOINT`, `S3_FORCE_PATH_STYLE`, `S3_PREFIX` | | any S3-compatible service (AWS, R2, MinIO, B2); credentials from the standard AWS env vars or role |

## How a game goes

1. **Host** opens `/host`, picks a sample scene or uploads a clip (with a rights confirmation), and the room opens.
2. **Script**: mark lines on the timeline (drag to create, drag to move/resize), or press *Suggest line windows* to detect
   speech. Write each line's text, add characters, import/export a script pack, optionally add a music/effects track and original subtitles.
3. **Casting**: players go to `/play`, type the code and a name, and claim characters; or the host assigns them. The host can create a
   **personal link** for someone who will record later (async). One player can voice several characters. The host can voice
   open characters via "Me (host)".
4. **Recording**: each player sees only their lines as a teleprompter with a countdown while the clip plays muted (optional quiet guide of the
   original line). Record, play back against the clip, trim, nudge, keep or retry. Everyone records in parallel on their own devices.
   *Table read* plays the clip on every device at once and records each player's lines as they come up.
5. **Review**: status board, play any take against the clip, mute, ask for a redo (the player sees a flag), nudge timing, play the whole dub.
6. **Mix** (runs in the host's browser tab) and **Premiere**: everyone's device plays the dub in sync; credits roll at the end; replay any time.
7. **Export**: download the finished video (no watermark). The rewatch link (`/watch?...`) works until the room expires.

## Making a scene

A scene is a folder in `samples/<id>/` with `scene.json` and a video; every such folder shows up as a sample.

```json
{
  "format": "dubparty-scene@1",
  "title": "The Missing Sandwich",
  "description": "shown on the sample card",
  "video": { "file": "video.mp4", "durationMs": 23000 },
  "characters": [{ "id": "det", "name": "Detective Pat", "color": "#ffb23e" }],
  "lines": [{ "id": "l1", "characterId": "det", "text": "Chef Lou, someone has stolen the sandwich.", "startMs": 800, "endMs": 3200 }]
}
```
The same JSON is what *Export script pack* produces in the host UI (without the video); *Import script pack* loads it into a room.
Only use footage you may use. The bundled clips are generated placeholders (`scripts/make_samples.py`), not third-party footage.

## Architecture

```
server/    index.js (http, static, vendor ffmpeg)  api.js (uploads, ranged media, samples, downloads)
           sockets.js (join/rejoin + intents)       rooms.js (state machine, validation, persistence, TTL)
           storage/ local.js | s3.js (same interface: put/get(range)/head/read/del/delPrefix/list)
shared/    scene.js   phases, validation, packs, VTT, credits, take placement (used by server AND browser)
public/    host.html play.html watch.html   js/: host*.js play*.js record.js watch.js
           audio.js (decode, WAV, peaks, speech detection, mic)  mixer.js (offline mix + ffmpeg.wasm)
           playback.js (preview takes on the clip)  premiere.js (clock-synced playback)  timeline.js (canvas editor)
```

**Data model** (one `rooms/<CODE>/room.json` plus media files):
`Room {code, phase, title, settings, video, stem, subs, characters[], lines[], players[], takes[], live, mix, premiere}`;
`Character {id, name, color, playerId}`; `Line {id, characterId, text, startMs, endMs}`; `Player {id, name, token, latencyMs, isHost}`;
`Take {id, lineId, playerId, version, durationMs, recStartMs, latencyMs, trimStartMs, trimEndMs, nudgeMs, muted, redo}`.
Media: `video.*`, `stem.*`, `subs.vtt`, `takes/<id>.wav`, `dub.wav`, `final.mp4|webm`.

**Access**: the host token, per-player tokens and a share key gate every API call. Media is only served to holders of a token for that room.
Clips are private to the room and deleted with it. Snapshots never contain tokens except the host's own.

**Safety of takes**: every take is saved to IndexedDB on the player's device before upload and retried until the server accepts it.
Disconnects never remove players or takes; a player rejoins by name (if offline) or by personal link.

**Audio and mixing**
- Recording: `MediaRecorder` -> decoded -> mono 16-bit 44.1 kHz WAV on the device (so mixing never depends on a browser's codec).
  The recorder starts before the picture; that lead is measured and subtracted so sample 0 maps to a known video time (`recStartMs`).
- Placement of a take on the timeline: `recStartMs + trimStart + nudge - deviceLatency` (`takePlacement()` in `shared/scene.js`, used by previews and the mix).
- Mix (host browser): Web Audio `OfflineAudioContext`: per-take loudness match (about -20 dBFS RMS), 12 ms fades, a limiter on the voice bus,
  the original soundtrack muted, ducked (smooth ramps under the voices) or kept, plus the optional music/effects track.
  Output: stereo WAV. The 6.9 ms compressor lookahead is compensated.
- Video: **ffmpeg.wasm** joins the original video stream (stream copy, no re-encode where possible) with the dub audio and soft subtitles.
  If it cannot run, the premiere falls back to the original clip with the dub audio in sync, and the download is audio only.
- Subtitles: generated from the script (WebVTT), optionally the uploaded original subtitles; shown in the premiere and embedded as soft tracks in the export.

## Tested

- `npm test`: state machine, validation, storage, take placement, speech detection, WAV encoder.
- Browser end-to-end (headless Chromium, fake microphone, one host + two players): sample room, timeline editing, suggestions, pack export, casting,
  name clash, mic test, record/trim/nudge/keep/adjust, live table read, redo flag, review, mix, synced premiere (devices within ~15 ms), credits, rewatch page.
- Mix accuracy test with synthetic clicks: placement within 0.05 ms, trims, loudness levelling, ducking.
- **Not tested** (no network where this was built): the real `express`/`socket.io` packages (a compatible stand-in was used), the ffmpeg.wasm
  muxing path, Safari/iOS/Firefox, S3 storage, and real phones. Check these first.

## Known limitations and next steps

- One server instance: Socket.IO state is in memory (add the Redis adapter and sticky sessions to scale out).
- The mix runs in the host's browser: use a laptop; very large clips can exhaust browser memory. ffmpeg.wasm is single-threaded (no COOP/COEP needed, but slow if re-encoding is required).
- Exports keep the original video codec; `.mkv`/`.avi` uploads are not accepted. Subtitles are soft tracks, not burned in.
- Latency calibration works through speakers only; with headphones use the offset slider and per-take nudge.
- No automatic vocal separation: to keep the original music, upload a separate music/effects track (or use ducking). A server-side separation job is the natural next step.
- Ideas: lip-sync nudging against mouth movement, QR code for the join link, per-take gain, burned-in captions, per-line "wild track" for background noise.
