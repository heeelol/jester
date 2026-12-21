import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { chatJester, synthesizeSpeech, transcribeAudio } from "./ai.js";

const requests = [];
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks).toString();
  requests.push({ url: req.url, headers: req.headers, body });

  if (req.url === "/api/chat") {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({
      message: {
        content: "Summoning the reactor, sir.",
        tool_calls: [{ function: { name: "perform_action", arguments: { command: "spawn", target: "reactor" } } }],
      },
    }));
    return;
  }
  if (req.url === "/inference") {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ text: "pull up the reactor" }));
    return;
  }
  if (req.url === "/synthesize") {
    res.setHeader("Content-Type", "audio/wav");
    res.end(Buffer.from([0x52, 0x49, 0x46, 0x46]));
    return;
  }
  res.writeHead(404);
  res.end();
});

let baseUrl;
before(async () => {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});
after(async () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));

function useLocalProvider(t) {
  const names = ["AI_PROVIDER", "AI_TIMEOUT_MS", "OLLAMA_BASE_URL", "OLLAMA_MODEL", "WHISPER_URL", "PIPER_URL", "PIPER_VOICE", "OPENAI_API_KEY"];
  const old = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  Object.assign(process.env, {
    AI_PROVIDER: "local",
    AI_TIMEOUT_MS: "5000",
    OLLAMA_BASE_URL: baseUrl,
    OLLAMA_MODEL: "test-model",
    WHISPER_URL: `${baseUrl}/inference`,
    PIPER_URL: `${baseUrl}/synthesize`,
    PIPER_VOICE: "test-voice",
  });
  delete process.env.OPENAI_API_KEY;
  t.after(() => {
    for (const name of names) {
      if (old[name] === undefined) delete process.env[name];
      else process.env[name] = old[name];
    }
  });
}

test("local chat preserves structured tool calls without an API key", async (t) => {
  useLocalProvider(t);
  delete process.env.AI_PROVIDER;
  requests.length = 0;
  const result = await chatJester({
    transcript: "show the reactor",
    system: "You are JESTER.",
    tools: [{ type: "function", function: { name: "perform_action" } }],
  });

  assert.equal(result.content, "Summoning the reactor, sir.");
  assert.deepEqual(result.toolCalls[0], {
    name: "perform_action",
    arguments: { command: "spawn", target: "reactor" },
  });
  assert.equal(requests[0].url, "/api/chat");
  assert.equal(JSON.parse(requests[0].body).model, "test-model");
});

test("local Whisper receives the recorded audio and Piper returns WAV audio", async (t) => {
  useLocalProvider(t);
  requests.length = 0;

  const transcript = await transcribeAudio({
    audio: Buffer.from([1, 2, 3]),
    contentType: "audio/webm",
    filename: "audio.webm",
    prompt: "JESTER voice command",
  });
  assert.equal(transcript, "pull up the reactor");
  assert.match(requests[0].headers["content-type"], /^multipart\/form-data; boundary=/);
  assert.match(requests[0].body, /JESTER voice command/);

  const speech = await synthesizeSpeech("Hello, sir.");
  assert.equal(speech.contentType, "audio/wav");
  assert.deepEqual([...speech.audio], [0x52, 0x49, 0x46, 0x46]);
  assert.equal(requests[1].url, "/synthesize");
  assert.deepEqual(JSON.parse(requests[1].body), { text: "Hello, sir.", voice: "test-voice" });
});

test("cloud mode requires an explicit API key", async (t) => {
  const oldProvider = process.env.AI_PROVIDER;
  const oldKey = process.env.OPENAI_API_KEY;
  process.env.AI_PROVIDER = "openai";
  delete process.env.OPENAI_API_KEY;
  t.after(() => {
    if (oldProvider === undefined) delete process.env.AI_PROVIDER;
    else process.env.AI_PROVIDER = oldProvider;
    if (oldKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = oldKey;
  });

  await assert.rejects(
    chatJester({ transcript: "hello", system: "system", tools: [] }),
    /AI_PROVIDER=openai requires OPENAI_API_KEY/,
  );
});
