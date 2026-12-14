# Room state machine

The server owns the room phase. Clients send intents (`phase:set` etc.); `server/rooms.js` validates them and
broadcasts a fresh snapshot (`room:state`) to everyone. Transition table: `shared/scene.js` (`TRANSITIONS`).
Preconditions: `setPhase()` in `server/rooms.js`. Both are covered by `tests/rooms.test.js`.

```
SETUP -> SCRIPT -> CASTING -> RECORDING <-> REVIEW -> MIXING -> PREMIERE
  ^         |  ^       |  ^        |           |  ^       |         |
  +---------+  +-------+  +--------+           |  +-------+         |
                                               +-------------------> (REVIEW -> PREMIERE if the mix is still fresh)
PREMIERE -> REVIEW (fix a take, re-mix)        any phase -> EXPIRED (room deleted after 72 h without activity)
```

| From | To | Who | Precondition / effect |
|---|---|---|---|
| SETUP | SCRIPT | automatic | the host's browser read the clip (`video:meta`: length, peaks) |
| SCRIPT | SETUP, CASTING | host | CASTING needs at least 1 character and 1 line |
| CASTING | SCRIPT, RECORDING | host | players may claim characters (`cast:claim`) in CASTING and RECORDING |
| RECORDING | CASTING, REVIEW | host | leaving RECORDING ends any live table read |
| REVIEW | RECORDING, SCRIPT | host | the host can ask for redos, mute takes, nudge timing |
| REVIEW | MIXING | host | at least one unmuted take; sets `mix.status = running` |
| REVIEW | PREMIERE | host | only if `mix.status = done` and nothing changed since (`mixStale = false`) |
| MIXING | PREMIERE | server, on `mix:done` | the dub audio (and video, if rendered) exist in storage |
| MIXING | REVIEW | host or server, on `mix:fail` / cancel | `mix.error` is shown on the review screen |
| PREMIERE | REVIEW | host | resets playback |

Sub-states inside a phase:

- **Take** (per line): none -> recorded (`version` increments on every re-record) -> optionally `redo` (host) or `muted` (host).
- **Mix**: `idle -> running -> done | error`. The browser that started the mix reports progress (`mix:progress`).
  If that tab is closed, the room stays in MIXING with a "Restart the mix" button.
- **Live table read**: `live.active` with a start time 5 s ahead, only during RECORDING.
- **Premiere**: `{state: idle|playing|paused, pos, at, seq}`. `at` is a server timestamp: every device
  schedules itself against its measured clock offset and corrects drift once a second.
- **Player presence**: `connected` is derived from open sockets; players and their takes are never removed on disconnect.
