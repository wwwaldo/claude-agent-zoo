# 🤖 claude agent zoo

A live, animated view of every Claude Code agent running (or recently run) on this
machine. Each agent is a BMO-style character whose face and effects reflect **what
it's doing right now** — reading, running bash, writing, searching, delegating to
subagents, blocked, or resting.

![claude agent zoo](screenshot.png)

> The screenshot above is **demo mode** (`DEMO=1`) — synthetic agents, so no real
> prompts are shown.

It reads Claude Code's own on-disk state — nothing is mocked:

| source | what it gives |
|---|---|
| `~/.claude/jobs/<id>/state.json` | high-level status: `state` (working/done/blocked), `tempo`, `detail`, in-flight task count/kinds, intent |
| `~/.claude/projects/<cwd>/<sessionId>.jsonl` | the event stream — the **latest `tool_use`** is what the agent is doing this second (Read/Bash/Edit/Grep/…). `isSidechain` marks subagent activity |
| `~/.claude/teams/session-*/config.json` | team membership |
| `~/clood-locks/lock-N.{open,taken}` | the 15 concurrency "clood locks"; a held lock's stamp carries the `job` id, which links it to the BMO holding it |

## Run

```bash
node server.js            # then open http://localhost:4317
PORT=8080 node server.js  # custom port
DEMO=1 node server.js     # synthetic agents — try it without any ~/.claude data
```

Zero dependencies — pure Node + a single HTML canvas page. The browser gets live
updates over SSE (~1/sec); hover any agent for full detail (intent, current tool,
subagents, last thought).

## What the animations mean

📖 reading · 🔍 searching · ✏️ writing · ⚡ running bash · 🛰️ delegating to subagents ·
🌐 browsing · ❓ awaiting your input · ✨ casting a skill · 💭 thinking · 💤 resting (done) · ⛔ blocked

A bright glow + scanline + bouncier motion means the agent was active in the last
few seconds. Calm/dim means it's been quiet for a while. Done agents close their
eyes and drift off with `z`'s.

## Clood locks

The top-right panel mirrors the `clood-locks` board — the 15 filesystem locks under
`~/clood-locks/` that gate concurrent "cloods". Held locks glow green; the header
shows `N/15 held` and the footer shows the most recent auto-eviction.

The link to the zoo is the lock's `job` stamp: it's the **same Claude Code job id**
the zoo keys each agent on. So a held lock overlays the live activity emoji of the
BMO holding it, hovering it shows owner · task · live held-age (and "→ on screen"
when that BMO is visible), and a BMO's own tooltip gains a `🔒 holds lock N` line.
The panel hides itself when there is no `~/clood-locks` data.

## How it works

`server.js` tails only the last ~160KB of each transcript (so even multi-MB
sessions are cheap), pulls the most recent main-thread `tool_use` plus any recent
sidechain activity, and merges it with the job's `state.json`. State wins over tool
activity for the headline animation (a `blocked` job looks stuck even mid-bash) —
**except** when the filesystem shows the agent is active *right now*, which wins
over a stale `done` (the daemon only rewrites `state.json` at checkpoints, so a
long-running turn can read as "done" while it's clearly still working). The
frontend renders everything on one canvas with smooth glide-in when agents appear
and reorder.

**Freshness** (the glow/scanline/bouncier motion that says "alive") is derived
from wall-clock sources only — the transcript file's mtime plus change-detection
between snapshots — *not* the timestamps inside the transcript, which can read
minutes behind for a live session and would otherwise make every agent look idle.
