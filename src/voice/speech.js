// speech.js — voice in and out.
//
// OUT: speak() plays audio from the selected provider's /tts route.
// IN: transcribeOnce() records the mic and sends it to the selected /stt provider.

// ── Speech in (desktop): record → Whisper ──────────────────────────────────
export async function transcribeOnce({ onState } = {}) {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const mime = MediaRecorder.isTypeSupported("audio/webm;codecs=opus") ? "audio/webm;codecs=opus" : "audio/webm";
  const rec = new MediaRecorder(stream, { mimeType: mime });
  const chunks = [];
  rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);

  // Silence detection: stop ~1.2s after speech ends, or after 9s hard cap.
  const ac = new AudioContext();
  const analyser = ac.createAnalyser(); analyser.fftSize = 512;
  ac.createMediaStreamSource(stream).connect(analyser);
  const buf = new Uint8Array(analyser.fftSize);
  const START = performance.now();
  let lastLoud = START, spoke = false;
  const MAX_MS = 9000, SILENCE_MS = 1200, THRESH = 0.02;

  return new Promise((resolve, reject) => {
    rec.onstop = async () => {
      stream.getTracks().forEach((t) => t.stop());
      ac.close().catch(() => {});
      onState?.("done");
      if (!chunks.length) return resolve("");
      try {
        const blob = new Blob(chunks, { type: mime });
        const res = await fetch("/stt", { method: "POST", headers: { "Content-Type": mime }, body: blob });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `STT request failed (${res.status}).`);
        resolve((data.text || "").trim());
      } catch (err) { reject(err); }
    };
    rec.start();
    onState?.("listening");
    const tick = () => {
      if (rec.state !== "recording") return;
      analyser.getByteTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) { const v = (buf[i] - 128) / 128; sum += v * v; }
      const rms = Math.sqrt(sum / buf.length);
      const now = performance.now();
      if (rms > THRESH) { lastLoud = now; spoke = true; }
      if (now - START > MAX_MS || (spoke && now - lastLoud > SILENCE_MS)) return rec.stop();
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

// ── Speech out: selected server-side TTS provider ──────────────────────────
let chain = Promise.resolve(); // serialise playback so lines don't overlap

async function playTTS(text) {
  const res = await fetch("/tts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }) });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `TTS request failed (${res.status}).`);
  }
  const url = URL.createObjectURL(await res.blob());
  const audio = new Audio(url);
  await new Promise((done) => { audio.onended = done; audio.onerror = done; audio.play().catch(done); });
  URL.revokeObjectURL(url);
}

export function speak(text) {
  if (!text.trim()) return;
  chain = chain.then(() => playTTS(text)).catch((error) => console.error("TTS error:", error));
}

// Speaks each complete sentence as it streams in — the first sentence plays
// while later ones are still being generated.
export function sentenceSpeaker() {
  let buffer = "";
  const flush = (force = false) => {
    let m;
    while ((m = buffer.match(/^(.*?[.!?…])\s+/s))) { speak(m[1]); buffer = buffer.slice(m[0].length); }
    if (force && buffer.trim()) { speak(buffer); buffer = ""; }
  };
  return { feed: (delta) => { buffer += delta; flush(); }, end: () => flush(true) };
}
