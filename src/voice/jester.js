// jester.js — the client half of the JESTER brain. Streams a transcript to the
// /jester proxy and dispatches two kinds of events back to the caller:
//
//   onSay(text)      spoken text (feed it to the TTS speaker)
//   onAction(action) a structured scene command, e.g. { command:"spawn", target:"reactor" }
//
// Provider credentials remain on the server. See server/jester.js.

export async function askJester(transcript, { onSay, onAction, onDone } = {}) {
  const res = await fetch("/jester", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ transcript }),
  });
  if (!res.body) throw new Error(`JESTER proxy returned no response body (${res.status}).`);

  // The proxy streams newline-delimited JSON events. Parse them as they arrive.
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let completed = false;

  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let nl;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      const ev = JSON.parse(line);
      if (ev.type === "say") onSay?.(ev.text);
      else if (ev.type === "action") onAction?.(ev.action);
      else if (ev.type === "error") throw new Error(ev.message || `JESTER proxy error ${res.status}`);
      else if (ev.type === "done") { completed = true; onDone?.(); }
    }
  }
  if (!res.ok && !completed) throw new Error(`JESTER proxy error ${res.status}`);
  if (!completed) onDone?.();
}
