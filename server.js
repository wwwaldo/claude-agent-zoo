#!/usr/bin/env node
// claude-agent-zoo — peer into live Claude Code state and stream it to a browser.
//
// Reads three on-disk sources that the Claude Code harness keeps live:
//   ~/.claude/jobs/<id>/state.json        high-level per-agent status (state/tempo/detail/inFlight)
//   ~/.claude/projects/<cwd>/<sid>.jsonl  the event stream (latest tool_use = what it's doing NOW)
//   ~/.claude/teams/session-*/config.json team membership (subagents)
//
// No dependencies — pure Node. Run:  node server.js  then open http://localhost:4317
"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");

const HOME = os.homedir();
const CLAUDE = path.join(HOME, ".claude");
const JOBS_DIR = path.join(CLAUDE, "jobs");
const PROJECTS_DIR = path.join(CLAUDE, "projects");
const LOCKS_DIR = path.join(HOME, "clood-locks"); // the 15 filesystem "clood locks"
const PORT = Number(process.env.PORT || 4317);
const TAIL_BYTES = 160 * 1024; // how much of each transcript tail to scan

// ---------- transcript discovery + tailing -----------------------------------

// Map a session id -> its transcript .jsonl by scanning every project dir.
function findTranscript(sessionId) {
  let dirs;
  try {
    dirs = fs.readdirSync(PROJECTS_DIR);
  } catch {
    return null;
  }
  for (const d of dirs) {
    const f = path.join(PROJECTS_DIR, d, sessionId + ".jsonl");
    if (fs.existsSync(f)) return f;
  }
  return null;
}

// Read the last TAIL_BYTES of a file and return whole lines (oldest..newest).
function tailLines(file) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const len = size - start;
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, start);
    let text = buf.toString("utf8");
    if (start > 0) {
      // drop the first (likely partial) line
      const nl = text.indexOf("\n");
      if (nl >= 0) text = text.slice(nl + 1);
    }
    return text.split("\n").filter(Boolean);
  } catch {
    return [];
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
}

// Pull the human-meaningful "target" out of a tool_use input.
function toolTarget(name, input) {
  if (!input || typeof input !== "object") return "";
  const base = (p) => (typeof p === "string" ? p.split(/[\\/]/).pop() : "");
  switch (name) {
    case "Read":
    case "Edit":
    case "Write":
    case "NotebookEdit":
      return base(input.file_path);
    case "Bash":
      return (input.description || input.command || "").toString().slice(0, 48);
    case "Grep":
      return (input.pattern || "").toString().slice(0, 40);
    case "Glob":
      return (input.pattern || "").toString().slice(0, 40);
    case "Task":
    case "Agent":
      return [input.subagent_type, input.description].filter(Boolean).join(": ").slice(0, 48);
    case "WebFetch":
      try { return new URL(input.url).host; } catch { return base(input.url); }
    case "WebSearch":
      return (input.query || "").toString().slice(0, 40);
    case "ToolSearch":
      return (input.query || "").toString().slice(0, 40);
    case "Skill":
      return input.skill || "";
    case "AskUserQuestion":
      try { return input.questions[0].header; } catch { return "question"; }
    default:
      return "";
  }
}

// Normalize a tool name -> an animation "kind" the frontend knows how to draw.
function toolKind(name) {
  if (["Read", "Glob"].includes(name)) return "reading";
  if (["Grep", "Explore", "ToolSearch"].includes(name)) return "searching";
  if (["Edit", "Write", "NotebookEdit"].includes(name)) return "writing";
  if (["Bash"].includes(name)) return "running";
  if (["Task", "Agent"].includes(name)) return "delegating";
  if (["WebFetch", "WebSearch"].includes(name)) return "browsing";
  if (["AskUserQuestion"].includes(name)) return "asking";
  if (["Skill"].includes(name)) return "casting";
  return "running";
}

// Scan a transcript tail for: latest main tool_use, latest assistant text,
// and recent subagent (sidechain) tool activity.
function readActivity(file) {
  const lines = tailLines(file);
  let main = null;        // {tool,target,kind,at}
  let lastText = "";
  const subagents = [];   // recent sidechain tool_uses
  for (let i = lines.length - 1; i >= 0; i--) {
    let o;
    try { o = JSON.parse(lines[i]); } catch { continue; }
    const msg = o.message;
    const content = msg && Array.isArray(msg.content) ? msg.content : null;
    if (!content) continue;
    const ts = o.timestamp ? Date.parse(o.timestamp) : 0;
    const side = o.isSidechain === true;
    for (const b of content) {
      if (!b || typeof b !== "object") continue;
      if (b.type === "tool_use") {
        const entry = { tool: b.name, target: toolTarget(b.name, b.input), kind: toolKind(b.name), at: ts };
        if (side) {
          if (subagents.length < 4) subagents.push(entry);
        } else if (!main) {
          main = entry;
        }
      } else if (b.type === "text" && !side && !lastText && typeof b.text === "string") {
        lastText = b.text.trim().replace(/\s+/g, " ").slice(0, 160);
      }
    }
    if (main && lastText && subagents.length) break;
  }
  return { main, lastText, subagents };
}

// ---------- jobs (high-level agent state) ------------------------------------

function readJobs() {
  let ids;
  try { ids = fs.readdirSync(JOBS_DIR); } catch { return []; }
  const jobs = [];
  for (const id of ids) {
    const f = path.join(JOBS_DIR, id, "state.json");
    let s;
    try { s = JSON.parse(fs.readFileSync(f, "utf8")); } catch { continue; }
    jobs.push({ id, ...s, _file: f });
  }
  return jobs;
}

const FRESH_MS = 12000; // wrote to disk within this window ⇒ "active right now"

// Decide the single animation kind for an agent. State.json can lag (the daemon
// only rewrites it at checkpoints), so recent filesystem activity (`fresh`) wins
// over a stale "done" — an agent writing to its transcript has picked up new work.
function resolveKind(job, act, fresh) {
  if (job.state === "blocked" || job.tempo === "blocked") return "stuck";
  if (fresh && act.main) return act.main.kind;
  if (job.state === "done") return "sleeping";
  if (act.main) return act.main.kind;
  const kinds = (job.inFlight && job.inFlight.kinds) || [];
  if (kinds.includes("local_bash")) return "running";
  return "thinking";
}

// Synthetic agents for `DEMO=1` — lets you try the zoo without any ~/.claude data,
// and is what the README screenshot is generated from (no private prompts leak).
function demoSnapshot() {
  const now = Date.now();
  const mk = (o) => ({
    sessionId: o.id, agentType: o.agentType || "claude", intent: o.intent,
    detail: o.detail || o.intent, inFlightTasks: o.inFlightTasks || 0,
    inFlightKinds: o.inFlightKinds || [], cwd: "/demo", createdAt: now - 600000,
    updatedAt: now - (o.ageMs || 2000), ageMs: o.ageMs || 2000,
    action: o.tool ? { tool: o.tool, target: o.target || "", kind: o.kind, at: now } : null,
    lastText: o.lastText || "", subagents: o.subagents || [], ...o,
  });
  const agents = [
    mk({ id: "a1b2c3d4", state: "working", tempo: "active", kind: "running", tool: "Bash",
      target: "npm test", intent: "fix the flaky checkout test", ageMs: 1200,
      lastText: "Re-running the suite to confirm the race is gone." }),
    mk({ id: "e5f6a7b8", state: "working", tempo: "active", kind: "writing", tool: "Edit",
      target: "auth.ts", intent: "add OAuth refresh-token rotation", ageMs: 2500 }),
    mk({ id: "c9d0e1f2", state: "working", tempo: "active", kind: "searching", tool: "Grep",
      target: "TODO\\(perf\\)", intent: "audit perf TODOs across the repo", ageMs: 3400 }),
    mk({ id: "11223344", state: "working", tempo: "active", kind: "reading", tool: "Read",
      target: "router.tsx", intent: "understand the routing layer", ageMs: 5200 }),
    mk({ id: "55667788", state: "working", tempo: "active", kind: "delegating", tool: "Task",
      target: "Explore: map the data model", intent: "refactor the billing module",
      inFlightTasks: 3, inFlightKinds: ["subagent"], ageMs: 1800,
      subagents: [{ tool: "Read", target: "schema.sql", kind: "reading", at: now },
                  { tool: "Grep", target: "Invoice", kind: "searching", at: now }] }),
    mk({ id: "99aabbcc", state: "working", tempo: "active", kind: "browsing", tool: "WebFetch",
      target: "developer.mozilla.org", intent: "check the Streams API spec", ageMs: 4100 }),
    mk({ id: "ddeeff00", state: "working", tempo: "active", kind: "casting", tool: "Skill",
      target: "deep-research", intent: "research vector DB options", ageMs: 2200 }),
    mk({ id: "abcd1234", state: "working", tempo: "blocked", kind: "stuck", tool: "Bash",
      target: "gcloud auth login", intent: "deploy the staging worker", ageMs: 30000,
      detail: "waiting on interactive gcloud login" }),
    mk({ id: "deadbeef", state: "working", tempo: "active", kind: "asking",
      tool: "AskUserQuestion", target: "Pick a DB", intent: "scaffold the new service",
      ageMs: 9000, detail: "which database should the service use?" }),
    mk({ id: "f00dcafe", state: "working", tempo: "active", kind: "thinking",
      intent: "design the migration plan", ageMs: 6500,
      lastText: "Weighing an online backfill vs a maintenance window…" }),
    mk({ id: "0ddba11s", state: "done", tempo: "idle", kind: "sleeping", tool: "Write",
      target: "CHANGELOG.md", intent: "cut the v2.3 release", ageMs: 480000,
      detail: "released v2.3 — tag pushed, notes published" }),
    mk({ id: "5eaf00d5", state: "done", tempo: "idle", kind: "sleeping", tool: "Bash",
      target: "git push", intent: "ship the dark-mode toggle", ageMs: 720000,
      detail: "merged PR #214 into main" }),
  ];
  // synthetic clood-locks board: a few held (linked to demo agents by job id),
  // the rest open — so the demo shows the panel without any real ~/clood-locks data.
  const held = { 1: "a1b2c3d4", 2: "e5f6a7b8", 3: "55667788", 7: "abcd1234" };
  const tasks = {
    1: "fix the flaky checkout test", 2: "add OAuth refresh-token rotation",
    3: "refactor the billing module", 7: "deploy the staging worker",
  };
  const dirs = {
    1: "~/shop/tests/checkout", 2: "~/shop/auth",
    3: "~/shop/billing", 7: "~/infra/staging",
  };
  const locks = [];
  for (let n = 1; n <= 15; n++) {
    const job = held[n];
    locks.push(job
      ? { n, taken: true, owner: "clood", job, pid: String(40000 + n), task: tasks[n],
          dirs: dirs[n] || "", host: "demo", since: now - (n * 60000 + 90000), heldMs: n * 60000 + 90000 }
      : { n, taken: false, owner: "", job: "", pid: "", task: "", dirs: "", host: "", since: 0, heldMs: 0 });
  }
  const evictions = [{ evicted_at: "demo", lock: 9, owner: "clood", job: "cafef00d",
    task: "build clood eviction enforcement", host: "demo", age_seconds: 3766, reason: "age" }];
  return { now, agents, locks, lockStats: { open: 11, taken: 4, total: 15 }, evictions };
}

// Per-agent freshness, tracked on the SERVER clock. In-transcript timestamps are
// unreliable for live sessions (they can read minutes/hours behind wall-clock), so
// "is this agent active right now?" is derived from (a) the transcript file's mtime
// and (b) change-detection of its content signature between snapshots.
const _fresh = new Map(); // id -> { sig, changeAt }

function buildSnapshot() {
  if (process.env.DEMO === "1") return demoSnapshot();
  const now = Date.now();
  const jobs = readJobs();
  const agents = jobs.map((job) => {
    const transcript = findTranscript(job.sessionId);
    let trMtime = 0, trSize = 0;
    if (transcript) { try { const st = fs.statSync(transcript); trMtime = st.mtimeMs; trSize = st.size; } catch {} }
    let stMtime = 0;
    try { stMtime = fs.statSync(job._file).mtimeMs; } catch {}
    const act = transcript ? readActivity(transcript) : { main: null, lastText: "", subagents: [] };
    const updatedAt = job.updatedAt ? Date.parse(job.updatedAt) : 0;

    // change-detection: anything the agent does grows the transcript or shifts its state
    const sig = JSON.stringify([trSize, job.state, job.tempo, job.detail,
      (job.inFlight || {}).tasks, act.main && [act.main.tool, act.main.target], act.lastText]);
    const prev = _fresh.get(job.id);
    const changeAt = !prev ? 0 : prev.sig !== sig ? now : prev.changeAt;
    _fresh.set(job.id, { sig, changeAt });

    // freshness from wall-clock sources only (fs mtimes + observed change)
    const liveAt = Math.max(changeAt, trMtime, stMtime) || updatedAt;
    const ageMs = now - liveAt;
    const kind = resolveKind(job, act, ageMs < FRESH_MS);
    return {
      id: job.id,
      sessionId: job.sessionId,
      agentType: job.template || "claude",
      intent: (job.intent || "").slice(0, 140),
      state: job.state || "unknown",
      tempo: job.tempo || "idle",
      detail: (job.detail || "").slice(0, 220),
      inFlightTasks: (job.inFlight && job.inFlight.tasks) || 0,
      inFlightKinds: (job.inFlight && job.inFlight.kinds) || [],
      cwd: job.cwd || "",
      createdAt: job.createdAt ? Date.parse(job.createdAt) : 0,
      updatedAt,
      ageMs,
      kind,
      action: act.main,          // {tool,target,kind,at} | null
      lastText: act.lastText,
      subagents: act.subagents,  // [{tool,target,kind,at}]
    };
  });
  // blocked first, then anything freshly active (even if state.json lags), then
  // working, then the rest — tie-broken by most-recent activity.
  const rank = (a) => (a.kind === "stuck" ? 0 : a.ageMs < FRESH_MS ? 1 : a.state === "working" ? 2 : 3);
  agents.sort((a, b) => rank(a) - rank(b) || a.ageMs - b.ageMs);
  const lk = readLocks();
  return { now, agents, locks: lk.locks, lockStats: lk.stats, evictions: lk.evictions };
}

// ---------- clood locks (~/clood-locks) --------------------------------------
// 15 filesystem locks, one per concurrent "clood". Each is either lock-N.open
// (free) or lock-N.taken (held). A .taken file carries a tiny "key: value" stamp
// (owner/job/pid/task/dirs/since/host). The `job` field is the Claude Code job id —
// the SAME id the zoo uses for each agent — so a held lock links back to a BMO.

function parseStamp(text) {
  const out = {};
  for (const line of text.split("\n")) {
    const i = line.indexOf(":");
    if (i < 0) continue;
    out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

// The `dirs:` stamp holds absolute paths (comma-separated); shorten HOME to ~ for
// display so the panel stays readable.
function tildifyDirs(v) {
  if (!v) return "";
  return v.split(",").map((s) => {
    s = s.trim();
    if (s === HOME) return "~";
    if (s.startsWith(HOME + "/")) return "~" + s.slice(HOME.length);
    return s;
  }).filter(Boolean).join(", ");
}

function readLocks() {
  let names;
  try { names = fs.readdirSync(LOCKS_DIR); }
  catch { return { locks: [], stats: { open: 0, taken: 0, total: 0 }, evictions: [] }; }
  const now = Date.now();
  const byNum = new Map();
  for (const name of names) {
    const m = /^lock-(\d+)\.(open|taken)$/.exec(name);
    if (!m) continue;
    const n = Number(m[1]);
    const taken = m[2] === "taken";
    let stamp = {};
    if (taken) {
      try { stamp = parseStamp(fs.readFileSync(path.join(LOCKS_DIR, name), "utf8")); } catch {}
    }
    const since = stamp.since ? Date.parse(stamp.since) : 0;
    byNum.set(n, {
      n, taken,
      owner: stamp.owner || "",
      job: stamp.job || "",
      pid: stamp.pid || "",
      task: stamp.task || "",
      dirs: tildifyDirs(stamp.dirs),      // subdir(s) this clood locked (~-shortened, comma-separated)
      host: stamp.host || "",
      since,                              // epoch ms (so the client can show a live age)
      heldMs: since ? now - since : 0,
    });
  }
  const locks = [...byNum.values()].sort((a, b) => a.n - b.n);
  const taken = locks.filter((l) => l.taken).length;
  // recent evictions — last few lines of the append-only JSON log, newest first
  let evictions = [];
  try {
    const lines = fs.readFileSync(path.join(LOCKS_DIR, "evictions.log"), "utf8").split("\n").filter(Boolean);
    evictions = lines.slice(-5).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean).reverse();
  } catch {}
  return { locks, stats: { open: locks.length - taken, taken, total: locks.length }, evictions };
}

// ---------- http server ------------------------------------------------------

function send(res, code, body, type) {
  res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(body);
}

const server = http.createServer((req, res) => {
  const url = req.url.split("?")[0];
  if (url === "/" || url === "/index.html") {
    let html;
    try { html = fs.readFileSync(path.join(__dirname, "index.html")); }
    catch { return send(res, 500, "index.html missing", "text/plain"); }
    return send(res, 200, html, "text/html; charset=utf-8");
  }
  if (url === "/api/state") {
    return send(res, 200, JSON.stringify(buildSnapshot()), "application/json");
  }
  if (url === "/api/stream") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    let alive = true;
    const tick = () => {
      if (!alive) return;
      try { res.write(`data: ${JSON.stringify(buildSnapshot())}\n\n`); } catch { alive = false; }
    };
    tick();
    const iv = setInterval(tick, 900);
    req.on("close", () => { alive = false; clearInterval(iv); });
    return;
  }
  send(res, 404, "not found", "text/plain");
});

server.listen(PORT, () => {
  console.log(`\n  🟢 claude-agent-zoo  →  http://localhost:${PORT}\n`);
  console.log(`     watching ${JOBS_DIR}`);
  const n = readJobs().length;
  console.log(`     found ${n} agent${n === 1 ? "" : "s"} on disk\n`);
});
