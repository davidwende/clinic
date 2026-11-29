// Speech-to-text dictation for Visits text fields, via Soniox's realtime
// transcription WebSocket. Hand-rolled vanilla JS (no SDK) to match this
// codebase's no-framework, no-build-step style: native WebSocket (auth via
// the protocols list, since browser JS can't set custom WS headers) +
// native Web Audio API for mic capture.
//
// The permanent Soniox key never reaches the browser -- each recording
// session fetches a short-lived temp key from our own backend first
// (POST /api/speech/token, app/speech/routes.py).

console.log("[speech] speech_to_text.js loaded");

function attachSpeechToText(fieldEl, { onError } = {}) {
  console.log("[speech] attachSpeechToText() called for field", fieldEl.id || fieldEl.name || "(unnamed)");
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "mic-button";
  btn.textContent = "\u{1F3A4}";
  btn.title = "Dictate into this field";

  let ws = null;
  let audioCtx = null;
  let sourceNode = null;
  let processorNode = null;
  let muteNode = null;
  let mediaStream = null;
  let stopDrainTimer = null;
  let intentionalClose = false;

  function reportError(message) {
    if (onError) onError(message);
    else console.error(message);
  }

  function setButtonState(next) {
    btn.classList.toggle("recording", next === "recording");
    btn.classList.toggle("connecting", next === "connecting");
    btn.disabled = next === "connecting";
    btn.textContent = next === "recording" ? "⏹" : "\u{1F3A4}";
    btn.title = next === "recording" ? "Stop dictation" : "Dictate into this field";
  }

  function teardown() {
    clearTimeout(stopDrainTimer);
    stopDrainTimer = null;
    if (processorNode) { processorNode.onaudioprocess = null; processorNode.disconnect(); processorNode = null; }
    if (muteNode) { muteNode.disconnect(); muteNode = null; }
    if (sourceNode) { sourceNode.disconnect(); sourceNode = null; }
    if (audioCtx) { audioCtx.close(); audioCtx = null; }
    if (mediaStream) { for (const track of mediaStream.getTracks()) track.stop(); mediaStream = null; }
    if (ws) {
      intentionalClose = true;
      try { ws.close(); } catch { /* already closed */ }
      ws = null;
    }
    setButtonState("idle");
  }

  function appendFinalText(text) {
    if (!text) return;
    const sep = fieldEl.value && !/\s$/.test(fieldEl.value) ? " " : "";
    fieldEl.value += sep + text;
    fieldEl.dispatchEvent(new Event("input", { bubbles: true }));
  }

  async function start() {
    console.log("[speech] start() called");
    setButtonState("connecting");

    try {
      // navigator.mediaDevices is undefined on an insecure (http://, not
      // localhost) origin -- that throws here as a plain TypeError, not a
      // permission-denied error, and is the single most likely cause of a
      // totally silent failure if this is ever reached over plain HTTP.
      mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      console.log("[speech] mic permission granted");
    } catch (err) {
      console.log("[speech] getUserMedia failed:", err);
      reportError("Microphone access was denied or is unavailable. Allow microphone access and try again.");
      setButtonState("idle");
      return;
    }

    let tempKey;
    try {
      const res = await fetch("/api/speech/token", { method: "POST" });
      if (!res.ok) throw new Error("token endpoint returned " + res.status);
      tempKey = (await res.json()).api_key;
      console.log("[speech] got temp key, length", tempKey.length);
    } catch (err) {
      console.log("[speech] token fetch failed", err);
      reportError("Could not start speech-to-text (failed to get a session token from the server).");
      teardown();
      return;
    }

    try {
      audioCtx = new AudioContext();
      // Browsers can start a new AudioContext "suspended" if it's created
      // too long after the click that triggered this async flow -- the
      // awaited getUserMedia/token-fetch calls above can burn through the
      // window browsers treat as a live user gesture. A suspended context
      // never fires onaudioprocess: no error, no audio sent, nothing
      // transcribed. resume() is a harmless no-op if already running.
      if (audioCtx.state === "suspended") await audioCtx.resume();
      console.log("[speech] audioCtx state:", audioCtx.state, "sampleRate:", audioCtx.sampleRate);
      sourceNode = audioCtx.createMediaStreamSource(mediaStream);
      // ScriptProcessorNode is deprecated but universally supported; an
      // AudioWorklet would need a second static file for this modest use case.
      processorNode = audioCtx.createScriptProcessor(4096, 1, 1);
      // ScriptProcessorNode only fires onaudioprocess while connected
      // through to a destination -- route through a muted gain node so the
      // mic audio is actually processed without echoing out the speakers.
      muteNode = audioCtx.createGain();
      muteNode.gain.value = 0;

      intentionalClose = false;
      ws = new WebSocket("wss://stt-rt.soniox.com/transcribe-websocket", ["soniox-api-key", tempKey]);
      ws.binaryType = "arraybuffer";
    } catch (err) {
      // Anything here (e.g. a malformed temp key rejected by the WebSocket
      // constructor itself, or the audio graph failing to build) was
      // previously an uncaught exception: the button stayed stuck on
      // "connecting" with no feedback and nothing was ever transcribed.
      reportError(`Could not start speech-to-text: ${err.message || err}`);
      teardown();
      return;
    }

    let framesSent = 0;
    ws.addEventListener("open", () => {
      console.log("[speech] ws open, sending config");
      ws.send(JSON.stringify({
        model: "stt-rt-v6",
        audio_format: "s16le",
        sample_rate: audioCtx.sampleRate,
        num_channels: 1,
        // Mixed English/Hebrew dictation -- hints, not a hard restriction.
        language_hints: ["en", "he"],
      }));

      processorNode.onaudioprocess = (e) => {
        if (!ws || ws.readyState !== WebSocket.OPEN) return;
        const floatSamples = e.inputBuffer.getChannelData(0);
        const pcm16 = new Int16Array(floatSamples.length);
        for (let i = 0; i < floatSamples.length; i++) {
          const s = Math.max(-1, Math.min(1, floatSamples[i]));
          pcm16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
        }
        ws.send(pcm16.buffer);
        framesSent += 1;
        if (framesSent === 1 || framesSent % 20 === 0) console.log("[speech] audio frames sent:", framesSent);
      };
      sourceNode.connect(processorNode);
      processorNode.connect(muteNode);
      muteNode.connect(audioCtx.destination);
      setButtonState("recording");
    });

    ws.addEventListener("message", (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch (err) {
        console.log("[speech] non-JSON ws message, ignoring", err);
        return;
      }
      console.log("[speech] ws message", msg);
      if (msg.error_code) {
        reportError(`Speech-to-text error: ${msg.error_message || msg.error_code}`);
        teardown();
        return;
      }
      const finalText = (msg.tokens || [])
        .filter((t) => t.is_final)
        .map((t) => t.text)
        .join("");
      appendFinalText(finalText);
    });

    ws.addEventListener("error", (event) => {
      console.log("[speech] ws error event", event);
      if (intentionalClose) return;
      reportError("Speech-to-text connection failed.");
      teardown();
    });

    ws.addEventListener("close", (event) => {
      console.log("[speech] ws close, code:", event.code, "reason:", event.reason, "wasClean:", event.wasClean);
      if (intentionalClose) return;
      // A server-side rejection (bad/expired temp key, bad config) can
      // close the socket cleanly with no preceding "error" event and no
      // error_code message -- previously that meant total silence with
      // zero feedback, indistinguishable from "working but nothing said".
      reportError(
        `Speech-to-text connection closed unexpectedly (code ${event.code}` +
        (event.reason ? `: ${event.reason}` : "") + ").",
      );
      teardown();
    });
  }

  function stop() {
    // Stop sending new audio immediately, but keep the socket open briefly
    // so Soniox can send back final tokens for audio already in flight,
    // instead of cutting off the last word or two.
    if (processorNode) { processorNode.onaudioprocess = null; }
    if (sourceNode) sourceNode.disconnect();
    if (mediaStream) { for (const track of mediaStream.getTracks()) track.stop(); }
    if (ws && ws.readyState === WebSocket.OPEN) {
      // An empty binary frame is Soniox's end-of-audio signal. Without it,
      // recently-recognized words can stay non-final indefinitely (confirmed
      // live: tokens kept arriving and growing throughout a whole recording,
      // but none ever flipped is_final) -- closing the socket without this
      // meant nothing was ever appended, with no error anywhere, because
      // nothing had actually gone wrong.
      console.log("[speech] sending end-of-audio marker");
      ws.send(new ArrayBuffer(0));
    }
    setButtonState("connecting");
    stopDrainTimer = setTimeout(teardown, 1500);
  }

  btn.addEventListener("click", () => {
    console.log("[speech] mic button clicked, currently recording:", !!ws);
    if (ws) stop();
    else start();
  });

  return btn;
}
