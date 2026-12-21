import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server.address().port;
}

async function unusedPort() {
  const probe = createServer();
  const port = await listen(probe);
  await new Promise((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
  return port;
}

test("HTTP routes use local AI services and preserve client response contracts", async () => {
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    if (req.url === "/api/chat") {
      if (JSON.parse(body).messages[1].content === "simulate a local model failure") {
        res.writeHead(503, { "Content-Type": "text/plain" });
        res.end("model unavailable");
        return;
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({
        message: {
          content: "One reactor, summoned.",
          tool_calls: [{ function: { name: "perform_action", arguments: { command: "spawn", target: "reactor" } } }],
        },
      }));
    } else if (req.url === "/inference") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ text: "pull up the reactor" }));
    } else if (req.url === "/synthesize") {
      res.setHeader("Content-Type", "audio/wav");
      res.end(Buffer.from([0x52, 0x49, 0x46, 0x46]));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  const upstreamPort = await listen(upstream);
  const port = await unusedPort();
  const env = {
    ...process.env,
    AI_PROVIDER: "local",
    AI_TIMEOUT_MS: "5000",
    PORT: String(port),
    OLLAMA_BASE_URL: `http://127.0.0.1:${upstreamPort}`,
    OLLAMA_MODEL: "route-test-model",
    WHISPER_URL: `http://127.0.0.1:${upstreamPort}/inference`,
    PIPER_URL: `http://127.0.0.1:${upstreamPort}/synthesize`,
    OPENAI_API_KEY: "",
  };
  const child = spawn(process.execPath, [fileURLToPath(new URL("./jester.js", import.meta.url))], {
    env,
    stdio: "ignore",
  });
  const childExit = once(child, "exit");
  const base = `http://127.0.0.1:${port}`;

  try {
    let ready = false;
    for (let attempt = 0; attempt < 50; attempt++) {
      try {
        const response = await fetch(base);
        if (response.ok) { ready = true; break; }
      } catch { /* the server is still starting */ }
      await delay(100);
    }
    assert.equal(ready, true, "J.E.S.T.E.R server should start");

    const chat = await fetch(`${base}/jester`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ transcript: "show the reactor" }),
    });
    assert.equal(chat.status, 200);
    const events = (await chat.text()).trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(events.map((event) => event.type), ["say", "action", "done"]);
    assert.deepEqual(events[1].action, { command: "spawn", target: "reactor" });

    const failedChat = await fetch(`${base}/jester`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ transcript: "simulate a local model failure" }),
    });
    assert.equal(failedChat.status, 502);
    const errorEvents = (await failedChat.text()).trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(errorEvents.map((event) => event.type), ["error", "done"]);
    assert.match(errorEvents[0].message, /Ollama chat returned HTTP 503/);

    const stt = await fetch(`${base}/stt`, {
      method: "POST",
      headers: { "Content-Type": "audio/webm" },
      body: Buffer.from([1, 2, 3]),
    });
    assert.equal(stt.status, 200);
    assert.deepEqual(await stt.json(), { text: "pull up the reactor" });

    const tts = await fetch(`${base}/tts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Hello, sir." }),
    });
    assert.equal(tts.status, 200);
    assert.equal(tts.headers.get("content-type"), "audio/wav");
    assert.deepEqual([...new Uint8Array(await tts.arrayBuffer())], [0x52, 0x49, 0x46, 0x46]);
  } finally {
    child.kill();
    await childExit;
    upstream.closeAllConnections?.();
    await new Promise((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve()));
  }
});
