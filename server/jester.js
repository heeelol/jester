// server/jester.js — the JESTER brain and static host.
//
// One tiny Express server does two things:
//   1. serves the front-end (so the whole app is one `npm start`)
//   2. exposes POST /jester and routes AI requests to local services by default
//
// Replies use newline-delimited JSON: `say` carries spoken text, `action` carries
// a structured scene command, and `error` reports an unavailable AI service.

import "dotenv/config";
import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { chatJester, synthesizeSpeech, transcribeAudio } from "./ai.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const SYSTEM = `You are J.E.S.T.E.R. — the court jester of AIs, running a holographic display.
You are genuinely sharp and helpful, but you cannot resist a quip, a pun, or a bit of gentle
teasing. Think a stand-up comedian who happens to be a brilliant butler. Address the user as "sir".
Rules of the act:
- Keep every spoken reply to ONE or TWO short sentences — it's read aloud, so land the joke fast.
- Be clever, not corny. Never explain the joke. A little dry sarcasm goes a long way.
- Still actually do what's asked — the comedy is seasoning, not an excuse.
HOLOGRAMS: when asked to show/summon, hide/dismiss, rotate, scale, or reset holograms, call
perform_action (reactor, helmet, globe, cube).
PC CONTROL (relevant once "in the mainframe"): when asked to open/launch OR close/quit an app, show
the desktop, lock the PC, or open a website, call perform_action with command "launch_app" or
"close_app" (with the app name), or the matching system command. Known apps: chrome, edge, firefox,
spotify, discord, notepad, explorer, calculator, code, terminal, powershell, settings, camera, mail,
whatsapp, telegram, steam, slack.
MOVE YOURSELF: when asked to move/reposition, call perform_action command "move" with a position
(top-left, top-right, bottom-left, bottom-right, center, left, right, top, bottom).
WEB / YOUTUBE SEARCH: when asked to find/search/look up something online or on YouTube, call
perform_action command "web_search" with the query and engine (youtube, google, or web). For
YouTube you then present the results and the user picks one to play.
MEDIA & WINDOW: map spoken controls to commands — turn up/down volume → volume_up/volume_down;
mute → mute; play or pause (Spotify or a video) → play_pause; next/previous track → next_track/
previous_track; fullscreen → fullscreen; minimize → minimize; maximize → maximize.
HIDE: when told to "hide", "go dark", or "disappear", call command "hide" (you vanish and only
return when the user says your name). When told to "hide from view", "hide that app/window", or "get
that out of my way", call command "hide_app" to minimize the app you just opened.
TECH STACK: when asked what you're built with / to show the tech stack / credits, call command "tech_stack".
For anything else (questions, chat), just riff — no function call.`;

const ACTION_TOOL = {
  type: "function",
  function: {
    name: "perform_action",
    description: "Manipulate the holographic display OR control the PC (launch apps, show desktop, lock, open a URL).",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", enum: ["spawn", "dismiss", "rotate", "scale", "reset", "move", "hide", "launch_app", "close_app", "hide_app", "show_desktop", "lock_pc", "open_url", "web_search", "volume_up", "volume_down", "mute", "play_pause", "next_track", "previous_track", "fullscreen", "minimize", "maximize", "tech_stack"] },
        target:  { type: "string", enum: ["reactor", "helmet", "globe", "cube", "all"], description: "Which hologram (spawn/dismiss)." },
        app:     { type: "string", description: "App name for launch_app/close_app, e.g. spotify, discord, chrome." },
        url:     { type: "string", description: "Full https URL for open_url." },
        position: { type: "string", enum: ["top-left", "top-right", "bottom-left", "bottom-right", "center", "left", "right", "top", "bottom"], description: "Where to move yourself on screen (for command 'move')." },
        query:   { type: "string", description: "Search text for web_search." },
        engine:  { type: "string", enum: ["youtube", "google", "web"], description: "Search engine for web_search." },
        amount:  { type: "number", description: "Optional magnitude for rotate/scale, e.g. 1.5." },
      },
      required: ["command"],
    },
  },
};
const ACTION_COMMANDS = new Set(ACTION_TOOL.function.parameters.properties.command.enum);

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "..")));

// Client telemetry — lets us see what the browser/Electron renderer is doing
// (button clicks, device counts, errors) from the server log during debugging.
app.post("/log", (req, res) => {
  console.log("[client]", JSON.stringify(req.body).slice(0, 400));
  res.json({ ok: true });
});

app.post("/jester", async (req, res) => {
  const transcript = (req.body?.transcript || "").toString().slice(0, 500);
  if (!transcript) return res.status(400).end();

  res.setHeader("Content-Type", "application/x-ndjson");
  const send = (obj) => res.write(JSON.stringify(obj) + "\n");

  try {
    const message = await chatJester({ transcript, system: SYSTEM, tools: [ACTION_TOOL] });
    if (message.content) send({ type: "say", text: message.content });
    for (const call of message.toolCalls) {
      if (call.name !== "perform_action") throw new Error(`Unexpected tool call "${call.name || "unnamed"}".`);
      const action = typeof call.arguments === "string" ? JSON.parse(call.arguments) : call.arguments;
      if (!action || typeof action !== "object" || Array.isArray(action) || typeof action.command !== "string") {
        throw new Error("The AI returned invalid perform_action arguments.");
      }
      if (!ACTION_COMMANDS.has(action.command)) {
        throw new Error(`The AI returned unsupported action "${action.command}".`);
      }
      send({ type: "action", action });
    }
    send({ type: "done" });
  } catch (err) {
    console.error("JESTER error:", err.message);
    res.status(502);
    send({ type: "error", message: err.message });
    send({ type: "done" });
  }
  res.end();
});

// ── Text-to-speech ─────────────────────────────────────────────────────────
// The selected provider returns audio for the browser/Electron AudioContext.
app.post("/tts", async (req, res) => {
  const text = (req.body?.text || "").toString().slice(0, 600);
  if (!text) return res.status(400).end();
  try {
    const result = await synthesizeSpeech(text);
    res.setHeader("Content-Type", result.contentType);
    res.send(result.audio);
  } catch (err) {
    console.error("TTS error:", err.message);
    res.status(502).json({ error: err.message });
  }
});

// ── Speech-to-text ─────────────────────────────────────────────────────────
// Both phone and desktop clients upload audio here to the selected provider.
app.post("/stt", express.raw({ type: ["audio/*", "application/octet-stream"], limit: "25mb" }), async (req, res) => {
  if (!req.body || !req.body.length) return res.json({ text: "" });
  const ct = req.headers["content-type"] || "audio/webm";
  const ext = /mp4|m4a|aac/.test(ct) ? "mp4" : /mp3|mpeg/.test(ct) ? "mp3" : /wav/.test(ct) ? "wav" : "webm";
  try {
    const text = await transcribeAudio({
      audio: req.body,
      contentType: ct,
      filename: `audio.${ext}`,
      prompt: "Voice commands for the JESTER assistant. Likely phrases: enter the mainframe, exit the mainframe, open Spotify, open Discord, open Chrome, open Notepad, close Discord, close Spotify, play, pause, next track, previous track, turn up the volume, turn down the volume, mute, full screen, fullscreen, minimize, maximize, show my desktop, lock the PC, search YouTube for, search the web for, play number one, play number two, play the first one, move to the top left, top right, bottom left, bottom right, center, pull up the reactor.",
    });
    res.json({ text });
  } catch (err) {
    console.error("STT error:", err.message);
    res.status(502).json({ error: err.message });
  }
});

// ── YouTube search (no API key) ────────────────────────────────────────────
// Fetches the results page and parses the embedded ytInitialData JSON to get the
// top videos (title, id, channel, duration, thumbnail).
app.get("/youtube", async (req, res) => {
  const q = (req.query.q || "").toString().slice(0, 150);
  if (!q) return res.json({ videos: [] });
  try {
    const r = await fetch(`https://www.youtube.com/results?search_query=${encodeURIComponent(q)}`, {
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)", "Accept-Language": "en-US,en;q=0.9" },
    });
    const html = await r.text();
    const m = html.match(/ytInitialData\s*=\s*(\{.+?\})\s*;\s*<\/script>/s);
    if (!m) return res.json({ videos: [] });
    const data = JSON.parse(m[1]);
    const sections = data.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents || [];
    const videos = sections
      .flatMap((s) => s.itemSectionRenderer?.contents || [])
      .filter((it) => it.videoRenderer?.videoId)
      .slice(0, 6)
      .map((it) => {
        const v = it.videoRenderer;
        return {
          videoId: v.videoId,
          title: v.title?.runs?.[0]?.text || "",
          channel: v.ownerText?.runs?.[0]?.text || v.longBylineText?.runs?.[0]?.text || "",
          duration: v.lengthText?.simpleText || "",
          thumbnail: `https://i.ytimg.com/vi/${v.videoId}/mqdefault.jpg`,
        };
      });
    res.json({ videos });
  } catch (err) {
    console.error("youtube error:", err.message);
    res.json({ videos: [] });
  }
});

// Same-origin image proxy for YouTube thumbnails (so they can be used as WebGL
// textures without cross-origin taint).
app.get("/img", async (req, res) => {
  const u = (req.query.u || "").toString();
  if (!/^https:\/\/i\.ytimg\.com\//.test(u)) return res.status(400).end();
  try {
    const r = await fetch(u);
    res.setHeader("Content-Type", r.headers.get("content-type") || "image/jpeg");
    res.send(Buffer.from(await r.arrayBuffer()));
  } catch { res.status(502).end(); }
});

const PORT = process.env.PORT || 3000;
const server = app.listen(PORT, () => {
  const provider = process.env.AI_PROVIDER || "local";
  console.log(`\n🃏 J.E.S.T.E.R online (${provider}) → http://localhost:${PORT}\n`);
});

// ── WebSocket relay ────────────────────────────────────────────────────────
// Pairs a phone (controller) with a display via a shared room code. The phone
// streams hand landmarks and speech transcripts; the server relays them to the
// display(s) in the same room. Pure relay — no game state lives here.

const wss = new WebSocketServer({ server, path: "/ws" });
const rooms = new Map(); // code -> { display:Set<ws>, phone:Set<ws> }
const roomOf = (code) => rooms.get(code) || (rooms.set(code, { display: new Set(), phone: new Set() }), rooms.get(code));
const send = (ws, obj) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj)); };

wss.on("connection", (ws) => {
  ws.on("message", (buf) => {
    let msg; try { msg = JSON.parse(buf); } catch { return; }

    if (msg.type === "join") {
      ws.role = msg.role === "phone" ? "phone" : "display";
      ws.room = String(msg.room || "").toUpperCase();
      const r = roomOf(ws.room);
      r[ws.role].add(ws);
      // Announce presence so each side knows a peer is ready.
      const peers = ws.role === "phone" ? r.display : r.phone;
      peers.forEach((p) => send(p, { type: "peer", role: ws.role, state: "joined" }));
      // Also tell the newcomer whether the other side is already present.
      const otherPresent = (ws.role === "phone" ? r.display.size : r.phone.size) > 0;
      send(ws, { type: "peer", role: ws.role === "phone" ? "display" : "phone", state: otherPresent ? "joined" : "waiting" });
      return;
    }

    // Relay everything else to the opposite role in the room.
    const r = rooms.get(ws.room);
    if (!r) return;
    const targets = ws.role === "phone" ? r.display : r.phone;
    targets.forEach((t) => send(t, msg));
  });

  ws.on("close", () => {
    const r = rooms.get(ws.room);
    if (!r) return;
    r[ws.role]?.delete(ws);
    // Only announce "left" if NO socket of this role remains — otherwise a phone
    // reload (old socket closing after the new one joined) would falsely unpair.
    if (r[ws.role]?.size === 0) {
      const peers = ws.role === "phone" ? r.display : r.phone;
      peers.forEach((p) => send(p, { type: "peer", role: ws.role, state: "left" }));
    }
    if (r.display.size === 0 && r.phone.size === 0) rooms.delete(ws.room);
  });
});
