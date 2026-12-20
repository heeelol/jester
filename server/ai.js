const OPENAI_API = "https://api.openai.com/v1";
const DEFAULT_TIMEOUT_MS = 120_000;

const value = (name, fallback) => process.env[name]?.trim() || fallback;
const joinUrl = (base, route) => `${base.replace(/\/+$/, "")}${route}`;

function provider() {
  const selected = value("AI_PROVIDER", "local").toLowerCase();
  if (selected !== "local" && selected !== "openai") {
    throw new Error(`Unsupported AI_PROVIDER "${selected}". Use "local" or "openai".`);
  }
  return selected;
}

function timeoutSignal() {
  const timeout = Number(value("AI_TIMEOUT_MS", String(DEFAULT_TIMEOUT_MS)));
  if (!Number.isInteger(timeout) || timeout < 1_000) {
    throw new Error("AI_TIMEOUT_MS must be an integer of at least 1000.");
  }
  return AbortSignal.timeout(timeout);
}

function openAIHeaders() {
  const key = process.env.OPENAI_API_KEY?.trim();
  if (!key) throw new Error("AI_PROVIDER=openai requires OPENAI_API_KEY in .env.");
  return { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
}

async function request(url, options, service) {
  try {
    return await fetch(url, { ...options, signal: timeoutSignal() });
  } catch (error) {
    throw new Error(`${service} request failed (${url}): ${error.message}`, { cause: error });
  }
}

async function responseJSON(response, service) {
  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).slice(0, 300);
    throw new Error(`${service} returned HTTP ${response.status}${detail ? `: ${detail}` : ""}`);
  }
  try {
    return await response.json();
  } catch (error) {
    throw new Error(`${service} returned invalid JSON: ${error.message}`, { cause: error });
  }
}

function normalizeChatMessage(data, selectedProvider) {
  const message = selectedProvider === "openai"
    ? data.choices?.[0]?.message
    : data.message;
  if (!message || typeof message !== "object") {
    throw new Error(`${selectedProvider} returned no assistant message.`);
  }
  return {
    content: typeof message.content === "string" ? message.content : "",
    toolCalls: (message.tool_calls || []).map((call) => ({
      name: call.function?.name,
      arguments: call.function?.arguments,
    })),
  };
}

export async function chatJester({ transcript, system, tools }) {
  const selectedProvider = provider();
  const url = selectedProvider === "openai"
    ? `${OPENAI_API}/chat/completions`
    : joinUrl(value("OLLAMA_BASE_URL", "http://127.0.0.1:11434"), "/api/chat");
  const headers = selectedProvider === "openai"
    ? openAIHeaders()
    : { "Content-Type": "application/json" };
  const body = selectedProvider === "openai"
    ? {
        model: value("OPENAI_CHAT_MODEL", "gpt-4o-mini"),
        max_tokens: 300,
        tools,
        messages: [{ role: "system", content: system }, { role: "user", content: transcript }],
      }
    : {
        model: value("OLLAMA_MODEL", "qwen3:8b"),
        messages: [{ role: "system", content: system }, { role: "user", content: transcript }],
        tools,
        stream: false,
        think: false,
        options: { num_predict: 300 },
      };

  const response = await request(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  }, selectedProvider === "openai" ? "OpenAI chat" : "Ollama chat");
  const service = selectedProvider === "openai" ? "OpenAI chat" : "Ollama chat";
  return normalizeChatMessage(await responseJSON(response, service), selectedProvider);
}

export async function transcribeAudio({ audio, contentType, filename, prompt }) {
  const selectedProvider = provider();
  const form = new FormData();
  form.append("file", new Blob([audio], { type: contentType }), filename);
  form.append("language", value("STT_LANGUAGE", "en"));
  form.append("prompt", prompt);

  let url;
  let headers;
  if (selectedProvider === "openai") {
    const key = process.env.OPENAI_API_KEY?.trim();
    if (!key) throw new Error("AI_PROVIDER=openai requires OPENAI_API_KEY in .env.");
    form.append("model", value("OPENAI_STT_MODEL", "gpt-4o-transcribe"));
    headers = { Authorization: `Bearer ${key}` };
    url = `${OPENAI_API}/audio/transcriptions`;
  } else {
    form.append("temperature", "0");
    form.append("response_format", "json");
    url = value("WHISPER_URL", "http://127.0.0.1:8080/inference");
  }

  const response = await request(url, { method: "POST", headers, body: form },
    `${selectedProvider === "openai" ? "OpenAI transcription" : "Whisper.cpp"}`);
  const data = await responseJSON(response, selectedProvider === "openai" ? "OpenAI transcription" : "Whisper.cpp");
  if (typeof data.text !== "string") {
    throw new Error(`${selectedProvider === "openai" ? "OpenAI transcription" : "Whisper.cpp"} returned no transcript.`);
  }
  return data.text;
}

export async function synthesizeSpeech(text) {
  const selectedProvider = provider();
  const url = selectedProvider === "openai"
    ? `${OPENAI_API}/audio/speech`
    : value("PIPER_URL", "http://127.0.0.1:5000/synthesize");
  const headers = selectedProvider === "openai"
    ? openAIHeaders()
    : { "Content-Type": "application/json" };
  const body = selectedProvider === "openai"
    ? {
        model: value("OPENAI_TTS_MODEL", "gpt-4o-mini-tts"),
        voice: value("OPENAI_TTS_VOICE", "ash"),
        input: text,
        instructions: "A sleek, confident AI concierge with a dry, playful wit — think a suave secret-agent's assistant. Smooth and cool, measured pace, a subtle smirk in the delivery. Never robotic.",
      }
    : {
        text,
        ...(process.env.PIPER_VOICE?.trim() ? { voice: process.env.PIPER_VOICE.trim() } : {}),
      };

  const response = await request(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  }, selectedProvider === "openai" ? "OpenAI TTS" : "Piper TTS");
  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).slice(0, 300);
    throw new Error(`${selectedProvider === "openai" ? "OpenAI TTS" : "Piper TTS"} returned HTTP ${response.status}${detail ? `: ${detail}` : ""}`);
  }
  const audio = Buffer.from(await response.arrayBuffer());
  if (!audio.length) throw new Error(`${selectedProvider === "openai" ? "OpenAI TTS" : "Piper TTS"} returned empty audio.`);
  return {
    audio,
    contentType: selectedProvider === "openai" ? "audio/mpeg" : response.headers.get("content-type") || "audio/wav",
  };
}
