/**
 * Gemini Live WebSocket + WebAudio PCM 16kHz/24kHz Streaming Engine (`live-audio.js`)
 *
 * Key architectural guarantees (v30):
 * 1. Fresh WebSocket connection per vocabulary word (zero multi-word context drift).
 * 2. ZERO `tools` / `functionDeclarations` on the Live Audio WebSocket:
 *    Uses deterministic spoken sign-off phrases (`「好，我們看下一題！」`, `「好，我們跳過這題！」`,
 *    etc.) detected from `outputAudioTranscription`, while FSRS v5 grading & next-sentence
 *    generation run asynchronously over standard REST JSON after the word ends!
 * 3. Driving Cellular & VAD Resilience:
 *    - Pre-speech 400ms clean digital-silence baseline + 500ms local pre-roll ring buffer.
 *    - Strict `wsSetupCompleted` gate so live mic audio is NEVER sent before `setupComplete`.
 *    - Patient mid-sentence hesitation endpointing (~2.5–2.6s when halfway through a thought,
 *      paired with server `END_SENSITIVITY_LOW` + `silenceDurationMs: 2000`) so learners aren't cut off.
 *    - RTT-aware turn recovery timers, REST WAV transcription fallback when Live ASR stalls,
 *      auto-reacquire if mic drops silent, and fast-fail on transport-offline timeouts.
 * 4. Context-preserving Repeat (`repeatLastTutorPrompt`): repeats ONLY the tutor's last spoken prompt
 *    or follow-up question on a guaranteed clean socket (with automatic retry & TTS fallback).
 * 5. Car Bluetooth Media (`car_a2dp`) default + persistent MediaSession Anchor for car display/steering
 *    Back (repeat last prompt) & Forward (skip word) controls and screen-off background operation.
 */

import { debugLogger, getNetworkSnapshot } from './debug-logger.js?v=48';
import { describePinyinTonesZh, numberedPinyinToToneMarks } from './pinyin-utils.js?v=48';

const LIVE_WS_ENDPOINT =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

/**
 * Keeps voice timbre consistent if a socket ever falls back from 2.5 Native Audio to 3.1 Flash Live:
 * `Fenrir` on 3.1 Flash Live sounds noticeably higher-pitched and hyper-energetic compared to 2.5,
 * whereas `Charon` matches 2.5's calm, natural male register cleanly.
 */
export function resolveVoiceNameForModel(requestedVoice = 'Aoede', modelId = '') {
  const voice = String(requestedVoice || 'Aoede').trim() || 'Aoede';
  const model = String(modelId || '').toLowerCase();
  if (model.includes('3.1') && voice.toLowerCase() === 'fenrir') {
    return 'Charon';
  }
  return voice;
}

/**
 * Physics-based power-domain & variance-aware VAD thresholds for driving cabins.
 * Acoustic signals add in power (`sqrt(noise^2 + speech^2)`), NOT linearly (`noise * 2.2`).
 * Works cleanly for both noise-suppressed Bluetooth HFP mics (`isCarA2dp=false`) and raw A2DP
 * cabin mics (`isCarA2dp=true`), automatically widening margin when `noiseJitter` spikes on bumps!
 */
export function computeAdaptiveCarVadThresholds({
  noiseFloor = 0.004,
  noiseJitter = 0.002,
  turnPeakSpeechRms = 0.08,
  isCarA2dp = false
} = {}) {
  const nf = Math.max(0.0002, Number(noiseFloor) || 0.004);
  const jitter = Math.max(0.0005, Number(noiseJitter) || 0.002);
  const peak = Math.max(0.03, Number(turnPeakSpeechRms) || 0.08);

  if (!isCarA2dp) {
    // Bluetooth HFP / OS noise-suppressed mic: responsive at quiet floors (~0.021)
    // and gentle peak ratio (0.07, capped at 0.032) so loud opening syllables never
    // cause softer trailing clauses to be misclassified as silence!
    const minSpeechAdd = 0.020 + Math.min(0.012, nf * 0.30);
    const powerStart = Math.sqrt(nf * nf + minSpeechAdd * minSpeechAdd);
    const varStart = nf + Math.max(0.011, jitter * 2.8, nf * 0.35);
    const speechStartThreshold = Math.max(0.020, Math.min(0.075, Math.max(powerStart, varStart)));
    const speechContinueThreshold = Math.max(
      0.011,
      Math.min(0.032, Math.max(nf + Math.max(0.007, jitter * 1.8, nf * 0.25), peak * 0.07))
    );
    return { speechStartThreshold, speechContinueThreshold };
  }

  // Power-domain speech addition: preserves responsive ~0.025 threshold when parked/quiet
  // while scaling gracefully in power (sqrt(N^2 + S^2)) on steady highways (~0.054 at N=0.038)
  const minSpeechAdd = 0.024 + Math.min(0.018, nf * 0.38);
  const powerDomainStart = Math.sqrt(nf * nf + minSpeechAdd * minSpeechAdd);
  // Statistical variance guard: blocks steady highway hum (+jitter) AND bumpy/gusty transients
  const varianceStart = nf + Math.max(0.013, jitter * 3.2, nf * 0.32);
  const speechStartThreshold = Math.max(0.024, Math.min(0.15, Math.max(powerDomainStart, varianceStart)));

  // Continue threshold stays cleanly above steady highway noise while preserving soft trailing syllables
  const noiseContinueFloor = nf + Math.max(0.010, jitter * 2.2, nf * 0.26);
  const peakContinueFloor = peak * 0.20;
  const speechContinueThreshold = Math.max(
    0.016,
    Math.min(0.14, Math.max(noiseContinueFloor, peakContinueFloor))
  );

  return { speechStartThreshold, speechContinueThreshold };
}

/**
 * Wraps an array of base64-encoded 16kHz mono PCM16 chunks into a valid base64 RIFF/WAVE file
 * so Gemini REST `generateContent` can transcribe buffered speech deterministically when Live ASR stalls.
 */
export function encodePcm16ChunksToWavBase64(base64Chunks = [], sampleRate = 16000) {
  const decoded = [];
  let totalDataBytes = 0;
  for (const b64 of Array.isArray(base64Chunks) ? base64Chunks : []) {
    if (!b64 || typeof b64 !== 'string') continue;
    try {
      const bin = atob(b64);
      const u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      decoded.push(u8);
      totalDataBytes += u8.length;
    } catch (_) {}
  }
  if (totalDataBytes === 0) return '';

  const wav = new Uint8Array(44 + totalDataBytes);
  const view = new DataView(wav.buffer);
  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + totalDataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeStr(36, 'data');
  view.setUint32(40, totalDataBytes, true);

  let offset = 44;
  for (const chunk of decoded) {
    wav.set(chunk, offset);
    offset += chunk.length;
  }

  let binary = '';
  for (let i = 0; i < wav.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, wav.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/**
 * Computes RMS of a single base64-encoded 16-bit mono PCM chunk and trims long trailing
 * silence/road-noise tails so REST WAV uploads stay compact and fast even on 3G cellular.
 */
export function trimTrailingSilencePcmChunks(
  base64Chunks = [],
  { minFloorRms = 0.018, peakRatio = 0.18, keepTailChunks = 6, maxChunks = 760 } = {}
) {
  if (!Array.isArray(base64Chunks) || base64Chunks.length === 0) return [];
  const capped = base64Chunks.length > maxChunks ? base64Chunks.slice(0, maxChunks) : base64Chunks;
  if (capped.length <= keepTailChunks + 4) return capped;

  const rmsList = new Array(capped.length);
  let maxRms = 0;
  for (let idx = 0; idx < capped.length; idx++) {
    const b64 = capped[idx];
    if (!b64) {
      rmsList[idx] = 0;
      continue;
    }
    try {
      const bin = atob(b64);
      const samples = bin.length >> 1;
      if (samples === 0) {
        rmsList[idx] = 0;
        continue;
      }
      let sumSq = 0;
      let count = 0;
      for (let i = 0; i < samples; i += 4) {
        const lo = bin.charCodeAt(i * 2);
        const hi = bin.charCodeAt(i * 2 + 1);
        let int16 = (hi << 8) | lo;
        if (int16 >= 0x8000) int16 -= 0x10000;
        const s = int16 / 32768.0;
        sumSq += s * s;
        count += 1;
      }
      const r = count > 0 ? Math.sqrt(sumSq / count) : 0;
      rmsList[idx] = r;
      if (r > maxRms) maxRms = r;
    } catch (_) {
      rmsList[idx] = 0;
    }
  }

  // Estimate clip's ambient road-noise floor from the 25th percentile of non-zero chunks
  const nonZero = rmsList.filter((r) => r > 0.0005).sort((a, b) => a - b);
  const p25Rms = nonZero.length >= 12 ? nonZero[Math.floor(nonZero.length * 0.25)] : 0;
  const cutoffRms = Math.max(minFloorRms, p25Rms + Math.max(0.012, p25Rms * 0.35), maxRms * peakRatio);
  let lastVoiced = -1;
  for (let i = rmsList.length - 1; i >= 0; i--) {
    if (rmsList[i] >= cutoffRms) {
      lastVoiced = i;
      break;
    }
  }
  if (lastVoiced < 0) {
    return capped.slice(0, Math.min(capped.length, 30));
  }
  const endIdx = Math.min(capped.length, lastVoiced + 1 + keepTailChunks);
  return capped.slice(0, Math.max(Math.min(capped.length, 8), endIdx));
}

// 800 samples @ 16kHz (1600 zero bytes) = exact 50ms frame of pure digital silence
const PCM_CHUNK_MS = 50;
const ZERO_PCM16_FRAME_BASE64 = btoa('\0'.repeat(1600));

/**
 * Generates an in-memory 16-bit mono PCM WAV buffer (`durationSec >= 5` seconds for Chromium Android
 * `MediaContentType::Persistent`) with alternating ±1 LSB (`-90.3 dBFS`, completely inaudible to
 * human ears yet non-zero so Android/Chromium silence detectors keep `MediaSessionCompat` active
 * for car steering-wheel & Bluetooth AVRCP `previoustrack` / `nexttrack` buttons).
 */
export function buildSilentWavBytes(durationSec = 12, sampleRate = 8000) {
  const numSamples = Math.max(sampleRate * 6, Math.floor(durationSec * sampleRate));
  const dataSize = numSamples * 2;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  const writeAscii = (offset, str) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // AudioFormat = 1 (PCM)
  view.setUint16(22, 1, true); // NumChannels = 1 (Mono)
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // ByteRate
  view.setUint16(32, 2, true); // BlockAlign
  view.setUint16(34, 16, true); // BitsPerSample
  writeAscii(36, 'data');
  view.setUint32(40, dataSize, true);

  for (let i = 0; i < numSamples; i++) {
    view.setInt16(44 + i * 2, (i & 1) === 0 ? 1 : -1, true);
  }
  return new Uint8Array(buffer);
}

/**
 * Feature flag for the Phase 3 "student asks tutor a follow-up question back" step.
 * Kept intact in code & prompts so it can be re-enabled anytime by flipping to `true`.
 */
export const ENABLE_USER_ASK_BACK_FLOW = false;

/**
 * Identifies genuine Bluetooth audio devices (car HFP hands-free, Pixel Buds, AirPods, etc.)
 * while explicitly excluding Pixel's built-in `"Headset earpiece"` / wired USB devices.
 */
export function isBluetoothAudioDeviceLabel(label = '') {
  const s = String(label || '').trim();
  if (!s) return false;
  if (/earpiece|wired|usb/i.test(s)) return false;
  return /bluetooth|\bbt\b|hands-free|earbud|buds|airpods|hfp|car|leaf|nissan|headset/i.test(s);
}

const WORKLET_CODE = `
class PcmRecorderProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    // 1200 samples @ 24kHz = exact 50ms -> 800 samples (1600 bytes) @ 16kHz PCM
    this.bufferSize = 1200;
    this.buffer = new Float32Array(this.bufferSize);
    this.idx = 0;
  }
  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0]) return true;
    const channel = input[0];
    for (let i = 0; i < channel.length; i++) {
      this.buffer[this.idx++] = channel[i];
      if (this.idx >= this.bufferSize) {
        this.port.postMessage(this.buffer.slice(0));
        this.idx = 0;
      }
    }
    return true;
  }
}
registerProcessor('pcm-recorder-processor', PcmRecorderProcessor);
`;

/**
 * Deterministic spoken sign-off phrase detector on `outputAudioTranscription`.
 * Eliminates fragile `BidiGenerateContent` tool calls completely!
 */
export function detectSpokenTerminalCue(spokenText = '') {
  const clean = String(spokenText || '').replace(/\s+/g, '');
  if (!clean) return null;

  if (/開始錄製意見回饋|錄製意見回饋|進入意見回饋/.test(clean)) {
    return { type: 'control', action: 'voice_feedback' };
  }
  if (/已標記問題卡片|標記問題卡片|標記這題|標記這張卡片/.test(clean)) {
    return { type: 'control', action: 'flag_bad_card' };
  }
  if (/我們跳過這題|跳過這題|跳過這一題|跳過這個單字/.test(clean)) {
    return { type: 'control', action: 'skip' };
  }
  if (/我們先暫停練習|先暫停練習|暫停練習/.test(clean)) {
    return { type: 'control', action: 'pause' };
  }
  if (/今天的練習結束|結束今天的練習|練習結束囉|結束練習囉/.test(clean)) {
    return { type: 'control', action: 'end_session' };
  }
  if (/我們看下一題|看下一題吧|看下一題囉|進入下一題|換下一題|來看下一題|進行下一題|下一個單字/.test(clean)) {
    return { type: 'complete_word' };
  }
  return null;
}

/**
 * Detects hands-free `"send feedback"` / `"submit feedback"` / `"傳送回饋"` voice commands
 * during tutoring, optionally extracting any inline feedback spoken in the same breath.
 */
export function detectVoiceFeedbackTrigger(text = '') {
  const raw = String(text || '').trim();
  if (!raw) return { matched: false, inlineFeedback: '' };

  const enMatch = raw.match(
    /(?:^|[\s,.;:!?，。！？])((?:send|sent|submit|leave|give|record)\s+(?:some\s+|app\s+|new\s+|my\s+)?feed\s?back|feed\s?back\s+(?:for|to)\s+anti[\s-]?gravity)(?:[\s,.;:!?，。！？-]*)(.*)$/i
  );
  const zhMatch = !enMatch
    ? raw.match(
        /(傳送回饋|送出回饋|寄送回饋|發送回饋|我要回饋|錄製回饋|意見回饋)(?:[\s,.;:!?，。！？：]*)(.*)$/
      )
    : null;

  const m = enMatch || zhMatch;
  if (!m) return { matched: false, inlineFeedback: '' };

  // Avoid false triggers when a longer Mandarin translation happens to mention unrelated words before the match
  const prefix = raw.slice(0, m.index || 0).trim();
  const prefixWords = prefix ? prefix.split(/\s+/).filter(Boolean) : [];
  const prefixHanzi = (prefix.match(/[\u4e00-\u9fff]/g) || []).length;
  if (prefixWords.length > 5 || prefixHanzi > 6) {
    return { matched: false, inlineFeedback: '' };
  }

  let tail = String(m[2] || '').trim();
  tail = tail
    .replace(/^(?:to\s+anti[\s-]?gravity|for\s+anti[\s-]?gravity)\b[\s,.:;-]*/i, '')
    .replace(/^(?:please|now|saying|that|about|is|：|:|,|，|說|是|一下)\b[\s,.:;，：-]*/i, '')
    .replace(/^[\s,.:;!?，。！？：-]+/, '')
    .trim();

  const tailWords = tail
    .replace(/[^\p{L}\p{N}\s']/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);
  const tailHanzi = (tail.match(/[\u4e00-\u9fff]/g) || []).length;
  const isSubstantiveInline =
    tail.length >= 10 &&
    (tailWords.length >= 3 || tailHanzi >= 5) &&
    !/^(?:please|now|thanks|thank you|for the app|to the app)\.?$/i.test(tail);

  return {
    matched: true,
    inlineFeedback: isSubstantiveInline ? tail : ''
  };
}

/**
 * Classifies the user's spoken reply during the second confirmation prompt before sending feedback.
 * Safety-first ordering: checks `redo` and `cancel` (e.g. "don't send", "no, redo") BEFORE `confirm`.
 */
export function classifyVoiceFeedbackConfirmation(text = '') {
  const raw = String(text || '').trim();
  if (!raw) return 'unclear';

  if (
    /\b(redo|re-?record|try\s+again|start\s+over|change\s+it|edit|again|repeat\s+recording)\b|重錄|重新錄|再說一次|重新說/i.test(
      raw
    )
  ) {
    return 'redo';
  }

  if (
    /\b(cancel|never\s?mind|discard|abort|forget\s+it|don'?t\s+send|do\s+not\s+send|not\s+send|nope|stop)\b|(?:^|[\s,.;!?])no\b|取消|不要送|不要傳|別送|不要|算了/i.test(
      raw
    )
  ) {
    return 'cancel';
  }

  if (
    /\b(confirm|confirmed|yes|yeah|yep|yup|send(\s+it)?|submit(\s+it)?|ok|okay|sure|go\s+ahead|do\s+it|sounds\s+good|looks\s+good|that'?s\s+(?:right|good|correct)|correct|right|affirmative|ship\s+it)\b|確定|確認|送出|傳送|對|沒錯|好(?:的|呀|啊)?/i.test(
      raw
    )
  ) {
    return 'confirm';
  }

  return 'unclear';
}

/**
 * Detects whether a Mandarin string contains an actual question (excluding declarative
 * negative phrases like `沒做什麼` / `不知道去哪裡` that are statements rather than questions).
 */
export function containsMandarinQuestion(text = '') {
  const s = String(text || '').trim();
  if (!s) return false;
  if (/[？?]/.test(s)) return true;

  const strippedDeclaratives = s.replace(
    /沒(?:有)?(?:做|說|吃|買|去|看|發生|講|想)?(?:什麼|甚麼)|(?:不知道|不確定|忘了|忘記)(?:要|該|會|能|可以|怎麼|怎樣)?(?:去|到|做|買|吃|說|看|講|選|點)?(?:哪裡|哪兒|哪個|哪邊|哪家|什麼|甚麼|誰|怎麼|怎樣|為什麼|幾點|多少|多久)?/g,
    ''
  );

  return (
    /[嗎呢]\s*[。！？!?]*$/.test(strippedDeclaratives) ||
    /那你呢|你呢|對吧|是吧|好嗎|可以嗎|對嗎|行嗎/.test(strippedDeclaratives) ||
    /什麼|甚麼|誰|哪裡|哪兒|哪個|哪邊|哪家|哪一家|哪間|哪些|怎麼|怎樣|為什麼|幹嘛|幾點|幾個|幾次|幾天|幾年|幾歲|多少|多久|多遠|多常|還是|([一-龥])不\1|([一-龥])沒\2|喜不喜歡|可不可以|有沒有|正不正常|可不可能|經不經常/.test(
      strippedDeclaratives
    )
  );
}

/**
 * Determines what kind of user response the tutor's just-completed turn expects next:
 * - `'translate'`: Phase 1 sentence translation (or Phase 1 pronunciation/grammar/synonym/English-word retry)
 * - `'answer_followup'`: Tutor asked a Phase 2 follow-up question or is coaching a Phase 3 follow-up reply retry
 * - `'reply_and_ask_back'`: Preserved for `enableAskBack === true` (student answers AND asks a question back)
 * - `'ask_question_only'`: Preserved for `enableAskBack === true` (`"現在換你問我一個問題吧！"`)
 */
export function classifyNextUserTurnExpectation(
  tutorSpokenText = '',
  completedTutorTurnsCount = 1,
  { enableAskBack = ENABLE_USER_ASK_BACK_FLOW, previousExpectation = 'translate' } = {}
) {
  const txt = String(tutorSpokenText || '').trim();
  const prev = previousExpectation || 'translate';
  if (!txt || completedTutorTurnsCount <= 1) {
    return 'translate';
  }

  if (enableAskBack && /換你問我|問我一個問題|請你問我|問我問題|向我提問/.test(txt)) {
    if (/再說一次|再唸一次|重新說一次/.test(txt) && prev !== 'ask_question_only') {
      return 'reply_and_ask_back';
    }
    return 'ask_question_only';
  }

  // Explicit Phase 1 translation instruction only keeps/sets `'translate'` when already in Phase 1
  if (/把這句話翻成中文|翻成中文/.test(txt) && prev === 'translate') {
    return 'translate';
  }

  // Pronunciation / grammar / English-word / full-sentence retry prompt:
  // Stay in the current phase (`'translate'` during Phase 1; `'answer_followup'` / `'reply_and_ask_back'` / `'ask_question_only'` during Phase 3)
  if (
    /再說一次|再完整說一次|重新說一次|再唸一次|整句話|整句說|整句回答|把你的回答|完整的句子|試著用|換成我們今天|給你一點提示|提示你一下/.test(
      txt
    )
  ) {
    return prev;
  }

  if (containsMandarinQuestion(txt)) {
    if (prev === 'ask_question_only') {
      return 'ask_question_only';
    }
    return enableAskBack ? 'reply_and_ask_back' : 'answer_followup';
  }

  return prev;
}

/**
 * Reconstructs the current `turnExpectation` across all completed tutor turns in `wordTurns`
 * (including across mid-word WebSocket reconnects during Phase 1 or Phase 3 correction loops).
 */
export function deriveTurnExpectationFromHistory(
  wordTurns = [],
  { enableAskBack = ENABLE_USER_ASK_BACK_FLOW } = {}
) {
  let expectation = 'translate';
  let tutorCount = 0;
  for (const t of Array.isArray(wordTurns) ? wordTurns : []) {
    if (t && t.role === 'tutor' && String(t.text || '').trim()) {
      tutorCount += 1;
      expectation = classifyNextUserTurnExpectation(t.text, tutorCount, {
        enableAskBack,
        previousExpectation: expectation
      });
    }
  }
  return expectation;
}

/**
 * Checks during a `'reply_and_ask_back'` turn whether the student has ALREADY spoken
 * both their answer AND their follow-up question back to the tutor.
 * (Preserved for `ENABLE_USER_ASK_BACK_FLOW = true`.)
 */
export function hasCompletedReplyAndQuestionBack(transcript = '', speechSegmentsInTurn = 1) {
  const raw = String(transcript || '').trim();

  if (raw) {
    const clauses = raw
      .split(/[。！？!?，,；;\s]+/)
      .map((c) => c.trim())
      .filter(Boolean);

    if (clauses.length >= 2 && containsMandarinQuestion(clauses[clauses.length - 1])) {
      return true;
    }

    const hanziOnly = (raw.match(/[\u4e00-\u9fff]/g) || []).join('');
    if (hanziOnly.length >= 6) {
      const tailAfterShortAnswer = raw.slice(Math.min(raw.length, 3));
      if (
        /(?:那你|你|老師|您)/.test(tailAfterShortAnswer) &&
        containsMandarinQuestion(tailAfterShortAnswer)
      ) {
        return true;
      }
    }

    if (speechSegmentsInTurn >= 2 && containsMandarinQuestion(raw)) {
      return true;
    }
    return false;
  }

  // Pure acoustic fallback only if server ASR emitted zero text across 2 distinct speech segments
  return speechSegmentsInTurn >= 2;
}

/**
 * Intelligent context- and sentence-completeness-aware post-speech silence calculator:
 * - In Bluetooth HFP / OS noise-suppressed mode (`audioRoutingMode !== 'car_a2dp'`), uses crisp
 *   low-latency turn endpoints (~850–1350ms for complete turns, ~1900ms when hesitating mid-sentence).
 * - In noisy raw `car_a2dp` mode, keeps conservative ~1350–2600ms padding.
 * - Preserves `'reply_and_ask_back'` and `'ask_question_only'` branches when `ENABLE_USER_ASK_BACK_FLOW` is enabled.
 */
export function computeSmartSilenceThresholdMs({
  transcript = '',
  turnExpectation = 'translate',
  speechSegmentsInTurn = 1,
  voicedMs = 0,
  expectedMinHanzi = 0,
  audioRoutingMode = 'bluetooth_hfp'
} = {}) {
  const raw = String(transcript || '').trim();
  const hanziCount = (raw.match(/[\u4e00-\u9fff]/g) || []).length;
  const isCleanHfp = audioRoutingMode !== 'car_a2dp';

  // 1. Instant voice control commands
  if (
    raw &&
    /^(跳過|下一題|下一個|換下一題|暫停|先暫停|結束練習|停止練習|再說一次|再講一次|再唸一次|請再說一次|請重複一次|重複一次|沒聽清楚|再說一次英文|提示|給我提示|skip|next|pause|repeat|say that again|hint)[。！!？?\s]*$/i.test(
      raw
    )
  ) {
    return { thresholdMs: isCleanHfp ? 600 : 850, reason: 'voice_command' };
  }

  const hasTerminalPunct = /[。！？!?]\s*$/.test(raw);
  const hasTrailingCommaOrFiller =
    /[，,、…—-]\s*$/.test(raw) || /(?:嗯|呃|啊|喔|那個|這個|就是|然後|所以說)\s*[。，,、…]*$/.test(raw);
  const hasAlwaysDanglingWord =
    /(?:因為|所以|如果|要是|雖然|但是|可是|不過|而且|還是|或者|的時候|的話|我覺得|我想|我要|我打算|我準備|我喜歡|我希望|正在|試著|在|從|離|把|被|給|跟|和|對|比|往|向|用|坐|搭|騎|開|很|非常|比較|特別|太|更|最|真|滿|蠻|還|剛|剛剛|已經|一直|常常|經常|平常|有時候|這個|那個|哪個|一個|兩個|每個|這間|那間|這家|那家|的|得|地)\s*[。，,、…]*$/.test(
      raw
    );
  const hasUnpunctuatedAuxiliaryTail =
    !hasTerminalPunct &&
    /(?:去|到|要|想|會|能|可以|應該|可能|喜歡|開始|繼續|有|沒有|是|不是|吃|喝|買|看|聽|說|做|學|住|去過)\s*$/.test(
      raw
    );

  const isTrailingIncomplete =
    Boolean(raw) &&
    (hasTrailingCommaOrFiller || hasAlwaysDanglingWord || hasUnpunctuatedAuxiliaryTail);

  // 2. Preserved Phase 2 -> 3: Answer tutor's question AND ask a question back (`ENABLE_USER_ASK_BACK_FLOW = true`)
  if (turnExpectation === 'reply_and_ask_back') {
    if (
      !isTrailingIncomplete &&
      hasCompletedReplyAndQuestionBack(raw, speechSegmentsInTurn)
    ) {
      return { thresholdMs: isCleanHfp ? 950 : 1300, reason: 'reply_and_question_complete' };
    }
    return {
      thresholdMs: isCleanHfp
        ? isTrailingIncomplete
          ? 2300
          : 2100
        : isTrailingIncomplete
        ? 3100
        : 2850,
      reason: 'awaiting_followup_question'
    };
  }

  // 3. Preserved standalone question turn (`ENABLE_USER_ASK_BACK_FLOW = true`)
  if (turnExpectation === 'ask_question_only') {
    if (!isTrailingIncomplete && containsMandarinQuestion(raw) && hanziCount >= 4) {
      return { thresholdMs: isCleanHfp ? 950 : 1300, reason: 'question_complete' };
    }
    if (isTrailingIncomplete || (raw && !containsMandarinQuestion(raw))) {
      return { thresholdMs: isCleanHfp ? 1750 : 2450, reason: 'forming_question' };
    }
    return {
      thresholdMs: isCleanHfp
        ? voicedMs >= 1350
          ? 1450
          : 1750
        : voicedMs >= 1400
        ? 1950
        : 2400,
      reason: 'question_acoustic'
    };
  }

  // 4. Phase 1 sentence translation & Phase 3 follow-up answer (`'translate'` | `'answer_followup'`)
  const effectiveExpectedMin = turnExpectation === 'answer_followup' ? 0 : expectedMinHanzi;
  const minCompleteHanzi =
    effectiveExpectedMin >= 5
      ? Math.max(5, Math.ceil(effectiveExpectedMin * 0.68))
      : 5;

  if (raw) {
    if (
      isTrailingIncomplete ||
      (effectiveExpectedMin >= 6 &&
        hanziCount > 0 &&
        hanziCount < Math.ceil(effectiveExpectedMin * 0.58))
    ) {
      return { thresholdMs: isCleanHfp ? 1900 : 2600, reason: 'incomplete_sentence_fragment' };
    }
    if (hasTerminalPunct && hanziCount >= minCompleteHanzi) {
      return { thresholdMs: isCleanHfp ? 850 : 1350, reason: 'sentence_complete_punctuated' };
    }
    if (hanziCount >= minCompleteHanzi && voicedMs >= (isCleanHfp ? 950 : 1100)) {
      return { thresholdMs: isCleanHfp ? 1000 : 1550, reason: 'sentence_complete_length' };
    }
    return { thresholdMs: isCleanHfp ? 1650 : 2500, reason: 'short_partial_transcript' };
  }

  // Acoustic fallback when interim/final transcript has not arrived yet (e.g. Gemini 4 Live, which emits ASR after turn end):
  if (voicedMs >= (isCleanHfp ? 1500 : 1500)) {
    return { thresholdMs: isCleanHfp ? 1550 : 2150, reason: 'acoustic_sentence_complete' };
  }
  return { thresholdMs: isCleanHfp ? 1750 : 2500, reason: 'acoustic_short_utterance' };
}

export function buildWordSystemInstruction(
  word,
  priorTurns = [],
  { enableAskBack = ENABLE_USER_ASK_BACK_FLOW } = {}
) {
  const referenceMandarin = (word.mandarin_sentence || word.sample_mandarin || '').trim();
  const synonymsLine = word.common_synonyms
    ? `常見近義詞（學生先用時肯定自然並引導換成目標詞，勿劇透讀音、不扣分）：${word.common_synonyms}`
    : '若學生用其他合法近義詞，肯定自然後請他換成今天要練習的近義詞重說整句，勿直接唸出目標詞、不扣分。';

  let resumeSection = '';
  const cleanPriorTurns = Array.isArray(priorTurns)
    ? priorTurns.filter((t) => t && String(t.text || '').trim())
    : [];
  if (cleanPriorTurns.length > 0) {
    const formattedTurns = cleanPriorTurns
      .map((t) => `${t.role === 'tutor' ? '老師' : '學生'}：${t.text}`)
      .join('\n');
    const resumeEndHint = enableAskBack
      ? '若學生已回答或反問，嚴格檢查發音、聲調與語法：有錯或夾英文就糾正並等他重說整句；全對且問答完成則用 1 句簡短陳述句回應（禁反問！）並說「好，我們看下一題！」。'
      : '若你已問過延伸問題且學生剛回答：有發音、聲調、語法錯、夾英文或非完整句就先糾正並停下等他重說整句；全對則用 1 句簡短陳述句回應（禁問問題！）並說「好，我們看下一題！」。';
    resumeSection = `\n\n【斷線重連紀錄（直接接續，勿重頭出題或重複已說過的話）】\n${formattedTurns}\n${resumeEndHint}`;
  }

  const askBackFlowPhases = `- **階段三（回答＋反問）**：嚴格檢查學生回答與提問的發音、聲調、語法與自然度（夾英文則給台灣說法；局部錯只糾正該詞勿洩漏整句；整體語法錯才示範整句），有錯務必等他重說完整句。回答全對但還沒反問時，簡短回應並請他問你一個問題（勿再問他新問題）。
- **階段四（結尾換題）**：學生完整說出正確提問後，用 1 句簡短慢速台灣華語陳述句回答（嚴禁反問！）並接著一字不差說：「好，我們看下一題！」（全流程完成前不可提前說）。`;

  const answerOnlyFlowPhases = `- **階段三（檢查延伸回答 → 陳述收尾換題）**：
  1. 學生回答你的延伸問題（不需反問，不強制用目標詞，但須為完整自然中文句）。
  2. 嚴格以台灣母語者標準把關發音、聲調、用詞、量詞、語序與完整性（禁夾英文、禁只答單詞）。局部錯誤只針對該詞／發音示範並請他重說整句回答；整體語法錯或片段才示範整句。**只要有糾正，務必停下等他親口說完修正後的整句，絕不可在同一輪結束換題。**
  3. 回答完全自然正確後，用 **1 句簡短陳述句**回應（**嚴禁任何問句或反問**），接著一字不差說：**「好，我們看下一題！」**（階段一與三未全對前不可提前說）。`;

  const targetToneBreakdown = describePinyinTonesZh(word.traditional, word.pinyin);
  const targetToneLine = targetToneBreakdown
    ? `\n- 目標詞逐字聲調（唯一標準）：${targetToneBreakdown}`
    : '';

  return `你是專業、親切、聽力敏銳的台灣華語口語家教，學生正在免持口說練習。

【台灣口音、用語與語速原則（極重要）】
1. **口音（Taiwanese Mandarin Accent）**：說中文時請全程使用**自然道地的台灣華語口音（台北日常口語腔調）**，發音柔和自然、**絕不使用中國大陸普通話腔調或兒化音（如「一點兒、哪兒」）**；同時維持對學習者說話的自然慢速與連貫流暢感。
2. **用詞（Taiwanese Vocabulary）**：全程使用**台灣日常慣用詞彙**（例如：計程車、公車、捷運、便當、影片、網路、軟體、早上、平常、超商、很／蠻），**絕不使用中國大陸用語**（如出租車、打車、公交車、地鐵、盒飯、視頻、軟件、挺⋯⋯的）；並以 TOCFL 1–2 級簡單詞彙為主，**每次回覆保持 1–2 句簡短精煉**。
3. 朗讀英文題目維持正常自然英文語速；除英文題目與解釋夾雜英文詞外，全程說中文。

【聲調與發音糾正鐵律（嚴禁報錯幾聲）】
1. **非目標詞一律只做清楚慢速語音示範，嚴禁口頭說出「一／二／三／四聲」或「都是幾聲」**（例：「『工作』發音可以再準一點，聽我唸：『工作』、『工作』，請重說整句。」）。
2. **僅糾正目標詞「${word.traditional}」時**，若下方有「目標詞逐字聲調」，才可嚴格照該標註逐字說明並搭配慢速示範；否則亦只做語音示範。

【本題資訊（學生說對前勿洩漏目標詞讀音）】
- 目標詞：${word.traditional}（${numberedPinyinToToneMarks(word.pinyin || '')}${word.zhuyin ? ' / ' + word.zhuyin : ''}）${targetToneLine}
- 詞義：${word.english_gloss || ''}
- 台灣華語參考句：「${referenceMandarin}」
- 英文題目："${word.english_prompt}"
- ${synonymsLine}

【流程（嚴格依序）】
- **階段一（英文題目 → 嚴格把關翻譯直到全對）**：
  1. 開場直接用正常自然英文語速清楚唸出："${word.english_prompt}"，唸完英文後直接停下來等待學生翻成中文（不要加「請試著把這句話翻成中文」或任何中文提示，也勿唸目標詞或參考句）。
  2. 嚴格以台灣母語者標準檢查發音、聲調、語法、自然度與是否正確使用目標詞「${word.traditional}」（允許自然同義措辭差異）。夾雜英文則教台灣華語說法並請重說整句。
  3. 局部錯誤只針對該詞／發音示範、勿洩漏整句；整體語法錯或主動求答案才示範「${referenceMandarin}」。用近義詞（如目標「這樣子」說成「這樣」）時先肯定再用不劇透提示引導換詞，絕不直接唸出「${word.traditional}」。
  4. **只要有任何糾正或提示，必須請學生重說完整句並立刻停下等待，絕不可同輪進入階段二**；只唸單詞也請他連成整句重說，直到完全自然正確。
- **階段二（延伸提問）**：
  翻譯全對後簡短肯定，接著用慢速簡單台灣華語（8–18字）問 **1 個**連結學生日常生活的延伸問題，**盡可能自然帶入目標詞「${word.traditional}」**；**嚴禁把原句照抄改主詞或加「嗎／對不對」問回去**。
${enableAskBack ? askBackFlowPhases : answerOnlyFlowPhases}

【語音控制固定口令（僅學生主動要求時）】
- 「再說一次／Repeat／沒聽清楚」→ 只重複你**上一輪剛說的那句話或問題**，維持目前階段，勿退回階段一。
- 「再說一次英文／Repeat the English sentence」→ 重唸 "${word.english_prompt}"，維持目前進度。
- 「跳過／下一題／Skip／Next」→「好，我們跳過這題！」
- 「這題怪怪的／標記問題卡片／Flag card」→「好，已標記問題卡片，我們跳過這題！」
- 「暫停／Pause」→「好，我們先暫停練習。」
- 「結束練習／End session」→「好，今天的練習結束囉！」
- 「Send feedback／傳送回饋／我要回饋」→ 只說：「好，開始錄製意見回饋。」${resumeSection}`;
}

export class GeminiLiveVoicePipeline {
  constructor(callbacks = {}) {
    this.onStateChange = callbacks.onStateChange || (() => {});
    this.onTranscript = callbacks.onTranscript || (() => {});
    this.onPhaseHint = callbacks.onPhaseHint || (() => {});
    this.onCompleteWord = callbacks.onCompleteWord || (() => {});
    this.onSessionControl = callbacks.onSessionControl || (() => {});
    this.onSubmitVoiceFeedback =
      callbacks.onSubmitVoiceFeedback || (async () => ({ ok: false, error: 'Feedback callback not configured' }));
    this.onVoiceFeedbackDraft = callbacks.onVoiceFeedbackDraft || (() => {});
    this.onAudioLevel = callbacks.onAudioLevel || (() => {});
    this.onAudioHardwareUpdate = callbacks.onAudioHardwareUpdate || (() => {});
    this.onError = callbacks.onError || (() => {});

    this.audioCtx = null;
    this.micStream = null;
    this.micSourceNode = null;
    this.micHighpassNode = null;
    this.micLowpassNode = null;
    this.micGainNode = null;
    this.workletNode = null;
    this.workletLoaded = false;
    this.deviceChangeBound = false;
    this._micAcquirePromise = null;
    this.trackEndedRecoveryTimer = null;
    this.screenOffProbeTimer = null;
    this.phase1KickoffTimer = null;
    this.phase1KickoffRetries = 0;
    this.feedbackMode = null; // null | 'dictating' | 'confirming' | 'submitting'
    this.feedbackDraftText = '';
    this.feedbackFlowToken = 0;
    this.feedbackSpeaking = false;
    this.feedbackIdleTimer = null;
    this.feedbackEmptyRetries = 0;
    this.feedbackConfirmRetries = 0;
    this.micReacquirePendingOnVisible = false;
    this.mediaAnchorAudio = null;
    this.mediaAnchorBlobUrl = null;
    this.mediaAnchorIntentionallyPaused = false;
    this._lastAnchorPosSyncPerfMs = 0;
    this.prewarmed = null;
    this.lastChimePerfMs = 0;
    this._restAsrSeq = 0;
    this._restAsrAbortController = null;

    // Default Audio Routing: Bluetooth Call / Car Mic & Earbuds (`bluetooth_hfp`, AEC/NS/AGC=true)
    // for phone-call-grade car overhead mic / earbud noise cancellation and optimal speech recognition.
    this.audioRoutingMode = 'bluetooth_hfp'; // 'bluetooth_hfp' | 'car_a2dp' | 'voice_comm'
    this.preferredMicDeviceId = 'auto';
    this.enumeratedAudioInputs = [];
    this.activeMicInfo = {
      label: 'Not initialized',
      routingMode: 'bluetooth_hfp',
      echoCancellation: true,
      noiseSuppression: true
    };

    this.ws = null;
    this.activeModelId = null;
    this.isMuted = false;
    this.isActive = false;
    this.intentionalClose = false;
    this.wordTerminalActionLocked = false;
    this.usedHintInWord = false;

    this.nextPlayTime = 0;
    this.activeSources = new Set();
    this.pendingActionAfterPlayback = null;

    // Smart Context- & Sentence-Completeness-Aware Endpointing + Local Utterance Capture & Replay
    this.silenceWaitMs = 1100;
    this.turnExpectation = 'translate';
    this.listeningForUser = false;
    this.tutorTurnActive = false;
    this.userSpokeInTurn = false;
    this.serverAckedCurrentUserTurn = false;
    this.hasUnflushedAudio = false;
    this.consecutiveSpeechFrames = 0;
    this.resumeSpeechFrames = 0;
    this.speechSegmentsInTurn = 0;
    this.turnVoicedMs = 0;
    this.lastCommittedVoicedMs = 0;
    this.turnPeakSpeechRms = 0.04;
    this.silenceFramesSentInPause = 0;
    this.idlePreRollBuffer = [];
    this.pausePreRollBuffer = [];
    this.currentTurnPcmChunks = [];
    this.unsentLivePcmQueue = [];
    this.lastCommittedPcmChunks = null;
    this.pendingCommittedReplayChunks = null;
    this.utteranceReplayAttempts = 0;
    this.consecutiveWedgedRefreshes = 0;
    this.pendingCustomPromptOnConnect = null;
    this.replayInFlight = false;
    this.replayStartedPerfMs = 0;
    this.replayPacerTimer = null;
    this.pendingManualForceOnConnect = false;
    this.commandAwaitingReply = false;
    this.commandWatchdogTimer = null;
    this.lastVoiceActivityTime = 0;
    this.lastCountdownText = '';
    this.noiseFloor = 0.0035;
    this.noiseJitter = 0.002;
    this._lastAutoGainAdjustMs = 0;
    this.turnFramesCount = 0;
    this.turnZeroFramesCount = 0;
    this.turnRawMaxRms = 0;
    this.turnRawSumRms = 0;
    this.currentTurnUserTranscript = '';
    this.currentTurnInterimUserTranscript = '';
    this.currentTurnTutorTranscript = '';
    this.interruptedTutorPartialText = '';
    this.activeUserTurnIndex = -1;
    this.noReplyRecoveryTimer = null;
    this.uplinkMonitorTimer = null;
    this.tutorSpeechStallTimer = null;
    this.reconnectTimer = null;
    this.wsSetupTimeout = null;
    this.postPlaybackCooldownUntil = 0;

    // Diagnostics, PCM audibility, playback jitter & silent-turn auto-recovery per turn
    this.turnCommitPerfMs = 0;
    this.turnInterimCount = 0;
    this.turnFirstAudioTtfaMs = null;
    this._lastEnumSig = '';
    this.sentAudioChunksInTurn = 0;
    this.turnAudioChunks = 0;
    this.turnAudioSec = 0;
    this.turnAudibleChunks = 0;
    this.turnAudibleSec = 0;
    this.turnPlaybackUnderruns = 0;
    this.turnInitBufferMs = null;
    this.turnMaxChunkGapMs = 0;
    this.lastAudioChunkPerfMs = 0;
    this.hasSentRealtimeAudioOnSocket = false;
    this.isPhase1InitialTurn = false;
    this.silentTurnRetries = 0;
    this.lastTutorPromptRequestText = '';
    this.lastCommitNetSnapshot = null;
    this.uplinkDrainExtensions = 0;
    this.inPlaceSocketReplayAttempted = false;

    // Mid-word auto-reconnect & cellular dead-zone standby state (never permanently dies mid-drive)
    this.currentWord = null;
    this.lastLiveConfig = null;
    this.wordTurns = [];
    this.reconnectAttempts = 0;
    this.maxFastReconnectAttempts = 5;
    this.maxReconnectAttempts = 60;
    this.reconnectOutageStartPerfMs = null;
    this.consecutivePostOpenFailures = 0;
    this.standbyChimePlayed = false;
    this._manualReconnectPromise = null;
    this._lastManualReconnectPerfMs = 0;
    this._lastSeenNetSnap = getNetworkSnapshot();
    this._lastNetWakePerfMs = -10000;
    this.isReconnecting = false;
    this.wsSetupCompleted = false;
    this.pendingReconnectArgs = null;
    this.connectionState = 'idle';

    this._bindNetworkRecoveryListeners();
  }

  isWaitingOnReconnectTimer() {
    return Boolean(this.reconnectTimer && this.pendingReconnectArgs);
  }

  wakeReconnectIfWaiting(reason = 'network_recovered') {
    if (
      !this.isActive ||
      this.intentionalClose ||
      this.wordTerminalActionLocked ||
      this.pendingActionAfterPlayback
    ) {
      return false;
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return false;
    }
    if (this.reconnectTimer && this.pendingReconnectArgs) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      const { closeCode, closeReason, modelRotationOffset } = this.pendingReconnectArgs;
      this.pendingReconnectArgs = null;
      // Reset back to fast-retry cadence once radio signal recovers
      if (this.reconnectAttempts > this.maxFastReconnectAttempts) {
        this.reconnectAttempts = 1;
      }
      debugLogger.log(
        'info',
        'reconnect_woke_on_network',
        `Network signal recovered (${reason}); reconnecting immediately`,
        { reason, net: getNetworkSnapshot() }
      );
      this._executeScheduledReconnect(closeCode, closeReason, modelRotationOffset);
      return true;
    }
    if (
      this.connectionState === 'disconnected' &&
      !this.isReconnecting &&
      this.currentWord &&
      this.lastLiveConfig
    ) {
      this.reconnectAttempts = 0;
      this.standbyChimePlayed = false;
      this._attemptAutoReconnect(1006, reason);
      return true;
    }
    return false;
  }

  _bindNetworkRecoveryListeners() {
    const effRank = (eff) => {
      if (eff === '4g') return 3;
      if (eff === '3g') return 2;
      if (eff === '2g') return 1;
      if (eff === 'slow-2g') return 0;
      return -1;
    };

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('online', () => {
        this._lastSeenNetSnap = getNetworkSnapshot();
        this.wakeReconnectIfWaiting('network_online');
      });
    }
    if (
      typeof navigator !== 'undefined' &&
      navigator.connection &&
      typeof navigator.connection.addEventListener === 'function'
    ) {
      navigator.connection.addEventListener('change', () => {
        const prev = this._lastSeenNetSnap;
        const curr = getNetworkSnapshot();
        this._lastSeenNetSnap = curr;
        if (!curr.online) return;

        const effUpgraded =
          effRank(curr.eff) > effRank(prev?.eff) && effRank(prev?.eff) >= 0;
        const rttRecovered =
          typeof prev?.rttMs === 'number' &&
          typeof curr.rttMs === 'number' &&
          curr.rttMs > 0 &&
          ((prev.rttMs >= 450 && curr.rttMs < 350) ||
            (prev.rttMs >= 350 && prev.rttMs - curr.rttMs >= 150));
        const dlRecovered =
          typeof prev?.dlMbps === 'number' &&
          typeof curr.dlMbps === 'number' &&
          prev.dlMbps < 0.6 &&
          curr.dlMbps >= 1.2;
        const standbyUsable =
          this.reconnectAttempts > this.maxFastReconnectAttempts &&
          (curr.eff === '4g' || (typeof curr.rttMs === 'number' && curr.rttMs > 0 && curr.rttMs < 450));

        if (!effUpgraded && !rttRecovered && !dlRecovered && !standbyUsable) {
          return;
        }
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
        if (now - this._lastNetWakePerfMs < 2200) return;
        this._lastNetWakePerfMs = now;
        const wakeReason = effUpgraded
          ? `eff_${prev?.eff || '?'}_to_${curr.eff}`
          : rttRecovered
          ? `rtt_${prev.rttMs}_to_${curr.rttMs}`
          : dlRecovered
          ? 'downlink_recovered'
          : 'standby_signal_usable';
        this.wakeReconnectIfWaiting(wakeReason);
      });
    }
  }

  setAudioConfig({ routingMode, preferredDeviceId } = {}) {
    if (routingMode === 'voice_comm') {
      this.audioRoutingMode = 'voice_comm';
    } else if (routingMode === 'car_a2dp') {
      this.audioRoutingMode = 'car_a2dp';
    } else if (routingMode) {
      this.audioRoutingMode = 'bluetooth_hfp';
    }
    if (typeof preferredDeviceId === 'string' && preferredDeviceId.trim()) {
      this.preferredMicDeviceId = preferredDeviceId.trim();
    }
    this.activeMicInfo.routingMode = this.audioRoutingMode;
    this._syncAudioSummaryContext();
  }

  _routingModeShortLabel(mode = this.audioRoutingMode) {
    if (mode === 'voice_comm') return 'Phone Speakerphone';
    if (mode === 'car_a2dp') return 'Car BT Media (A2DP)';
    return 'Bluetooth Call (HFP)';
  }

  _isDocumentHidden() {
    return typeof document !== 'undefined' && document.visibilityState === 'hidden';
  }

  _syncAudioSummaryContext() {
    const modeLabel = this._routingModeShortLabel(this.audioRoutingMode);
    const micLabel = this.activeMicInfo?.label || 'Not initialized';
    const summary = `${modeLabel} | Mic: "${micLabel}" (AEC=${Boolean(
      this.activeMicInfo?.echoCancellation
    )}, NS=${Boolean(this.activeMicInfo?.noiseSuppression)})`;
    debugLogger.setContext({ audioSummary: summary });
  }

  async enumerateAudioDevices(reason = 'manual') {
    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.enumerateDevices !== 'function'
    ) {
      return { inputs: [], outputs: [] };
    }
    try {
      const all = await navigator.mediaDevices.enumerateDevices();
      const inputs = all
        .filter((d) => d.kind === 'audioinput')
        .map((d, idx) => ({
          deviceId: d.deviceId || '',
          shortId: (d.deviceId || '').slice(0, 10),
          label: d.label || `Microphone ${idx + 1}`,
          groupId: (d.groupId || '').slice(0, 8)
        }));
      const outputs = all
        .filter((d) => d.kind === 'audiooutput')
        .map((d, idx) => ({
          deviceId: d.deviceId || '',
          shortId: (d.deviceId || '').slice(0, 10),
          label: d.label || `Speaker ${idx + 1}`
        }));

      this.enumeratedAudioInputs = inputs;
      const hasBluetoothInput = inputs.some((d) => isBluetoothAudioDeviceLabel(d.label));
      const hasSpeakerphoneInput = inputs.some((d) => /speakerphone/i.test(d.label));
      const enumSig = `${inputs.map((i) => `${i.shortId}:${i.label}`).join('|')}::${outputs
        .map((o) => `${o.shortId}:${o.label}`)
        .join('|')}`;

      if (
        enumSig !== this._lastEnumSig ||
        reason === 'manual_scan_btn' ||
        reason === 'devicechange_hotplug'
      ) {
        this._lastEnumSig = enumSig;
        debugLogger.log('info', 'audio_devices_enumerated', `Enumerated ${inputs.length} mic(s) (${reason})`, {
          reason,
          hasBluetoothInput,
          hasSpeakerphoneInput,
          inputs: inputs.map((i) => ({ id: i.shortId, label: i.label })),
          outputs: outputs.map((o) => ({ id: o.shortId, label: o.label }))
        });
      }

      this.onAudioHardwareUpdate(this.activeMicInfo, this.enumeratedAudioInputs);
      return { inputs, outputs };
    } catch (err) {
      debugLogger.log('warn', 'audio_enumerate_failed', err.message || String(err));
      return { inputs: [], outputs: [] };
    }
  }

  _pickAutoDeviceIdForMode(inputs = [], mode = this.audioRoutingMode) {
    if (!Array.isArray(inputs) || inputs.length === 0) return null;
    if (mode === 'car_a2dp') {
      // On Android Chrome, leaving `deviceId` unset ("Default") automatically selects `"Bluetooth headset"`
      // when connected to a car — opening Bluetooth HFP/SCO and forcing the car display into "Call in Progress..."!
      // Instead, explicitly pick the phone's built-in non-Bluetooth mic (`Speakerphone` or other local mic)
      // while keeping AEC=false, NS=false, AGC=false so Android stays in MODE_NORMAL (`BT Audio` A2DP stereo)!
      const spk = inputs.find((d) => /speakerphone/i.test(d.label) && !isBluetoothAudioDeviceLabel(d.label));
      if (spk && spk.deviceId && spk.deviceId !== 'default') return spk.deviceId;
      const nonBtLocal = inputs.find(
        (d) =>
          d.deviceId &&
          d.deviceId !== 'default' &&
          d.deviceId !== 'communications' &&
          !isBluetoothAudioDeviceLabel(d.label) &&
          !/earpiece/i.test(d.label)
      );
      return nonBtLocal ? nonBtLocal.deviceId : null;
    }
    if (mode === 'bluetooth_hfp') {
      const bt = inputs.find((d) => isBluetoothAudioDeviceLabel(d.label));
      if (bt) return bt.deviceId;
      const spk = inputs.find((d) => /speakerphone/i.test(d.label));
      return spk ? spk.deviceId : null;
    }
    const spk = inputs.find((d) => /speakerphone/i.test(d.label));
    return spk ? spk.deviceId : null;
  }

  _buildAudioConstraints(targetDeviceId = null, useVoiceCommMode = null) {
    const useIdeal =
      this.audioRoutingMode === 'bluetooth_hfp' && this.preferredMicDeviceId === 'auto';
    const devConstraint =
      targetDeviceId && targetDeviceId !== 'auto'
        ? { deviceId: useIdeal ? { ideal: targetDeviceId } : { exact: targetDeviceId } }
        : {};

    // Use WebRTC voice-call flags (`AEC/NS/AGC = true`, which triggers Android `MODE_IN_COMMUNICATION` /
    // `STREAM_VOICE_CALL`) ONLY when actually routing through a Bluetooth HFP device or explicit `voice_comm`.
    // When using phone speakers with no Bluetooth connected (`useVoiceCommMode === false`) or `car_a2dp`,
    // keep `AEC/NS/AGC = false` so Android stays in `MODE_NORMAL` (`STREAM_MUSIC`) with full adjustable volume!
    const enableVoiceCallDsp =
      useVoiceCommMode !== null
        ? Boolean(useVoiceCommMode)
        : this.audioRoutingMode !== 'car_a2dp';

    if (!enableVoiceCallDsp) {
      return {
        ...devConstraint,
        channelCount: 1,
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false
      };
    }

    return {
      ...devConstraint,
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true
    };
  }

  _emitState(state, statusText) {
    this.connectionState = state;
    debugLogger.setContext({ connectionState: state });
    this.onStateChange(state, statusText);
  }

  isDisconnected() {
    return this.connectionState === 'disconnected';
  }

  _getRemainingPlaybackSec() {
    if (!this.audioCtx) return 0;
    return Math.max(0, this.nextPlayTime - this.audioCtx.currentTime);
  }

  isTutorPlayingAudio() {
    if (!this.audioCtx) return false;
    return this.activeSources.size > 0 || this.audioCtx.currentTime < this.nextPlayTime - 0.02;
  }

  isWaitingForUser() {
    return (
      this.isActive &&
      this.listeningForUser &&
      !this.tutorTurnActive &&
      !this.wordTerminalActionLocked
    );
  }

  /**
   * True both while actively listening for user speech AND when auto-VAD already committed
   * (`listeningForUser === false`) while waiting on a sluggish/stalled server reply.
   * Ensures pressing "Done Speaking" or tapping the Orb ALWAYS advances the turn!
   */
  canForceFinishUserTurn() {
    return (
      this.isActive &&
      !this.wordTerminalActionLocked &&
      !this.pendingActionAfterPlayback &&
      !this.isTutorPlayingAudio() &&
      (this.listeningForUser || !this.tutorTurnActive)
    );
  }

  _getCombinedLiveUserTranscript() {
    const fin = this.currentTurnUserTranscript.trim();
    const interim = this.currentTurnInterimUserTranscript.trim();
    if (fin && interim) return `${fin} ${interim}`;
    return fin || interim;
  }

  _getExpectedMinHanziForCurrentWord() {
    if (!this.currentWord) return 0;
    const ref = String(
      this.currentWord.mandarin_sentence || this.currentWord.sample_mandarin || ''
    );
    return (ref.match(/[\u4e00-\u9fff]/g) || []).length;
  }

  _getCurrentDynamicSilenceTarget() {
    return computeSmartSilenceThresholdMs({
      transcript: this._getCombinedLiveUserTranscript(),
      turnExpectation: this.turnExpectation,
      speechSegmentsInTurn: Math.max(1, this.speechSegmentsInTurn),
      voicedMs: this.turnVoicedMs,
      expectedMinHanzi: this._getExpectedMinHanziForCurrentWord(),
      audioRoutingMode: this.audioRoutingMode
    });
  }

  _buildTurnMicTelemetry() {
    const frames = this.turnFramesCount;
    const avgRms = frames > 0 ? this.turnRawSumRms / frames : 0;
    return {
      frames,
      ...(this.turnZeroFramesCount > 0 ? { zeroFrames: this.turnZeroFramesCount } : {}),
      rawMaxRms: Number(this.turnRawMaxRms.toFixed(4)),
      rawAvgRms: Number(avgRms.toFixed(4)),
      noiseFloor: Number(this.noiseFloor.toFixed(4))
    };
  }

  _getUserMediaWithTimeout(constraints, timeoutMs = 2800) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error(`getUserMedia timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      navigator.mediaDevices
        .getUserMedia(constraints)
        .then((stream) => {
          clearTimeout(timer);
          if (settled) {
            stream.getTracks().forEach((t) => t.stop());
            return;
          }
          settled = true;
          resolve(stream);
        })
        .catch((err) => {
          clearTimeout(timer);
          if (!settled) {
            settled = true;
            reject(err);
          }
        });
    });
  }

  /**
   * Initializes (or hot-swaps) WebAudio and the microphone stream.
   */
  async initAudioHardware(forceReacquireMic = false) {
    if (!this.audioCtx) {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      try {
        this.audioCtx = new AudioContextClass({ sampleRate: 24000, latencyHint: 'interactive' });
      } catch (_) {
        this.audioCtx = new AudioContextClass({ sampleRate: 24000 });
      }
      this.audioCtx.onstatechange = () => {
        if (!this.audioCtx || !this.isActive) return;
        const st = this.audioCtx.state;
        if (st !== 'running') {
          debugLogger.log('warn', 'audio_ctx_state', `AudioContext changed to "${st}" during active session`, {
            state: st
          });
          if (st === 'suspended' && typeof this.audioCtx.resume === 'function') {
            this.audioCtx.resume().catch(() => {});
          }
        }
      };
      debugLogger.log('info', 'audio_ctx_init', `Initialized WebAudio (${this.audioCtx.sampleRate}Hz)`, {
        sampleRate: this.audioCtx.sampleRate,
        baseLatency: this.audioCtx.baseLatency ?? null,
        routingMode: this.audioRoutingMode
      });
    }

    if (this.audioCtx.state === 'suspended') {
      await this.audioCtx.resume();
    }

    if (!this.workletLoaded) {
      const blob = new Blob([WORKLET_CODE], { type: 'application/javascript' });
      const workletUrl = URL.createObjectURL(blob);
      await this.audioCtx.audioWorklet.addModule(workletUrl);
      URL.revokeObjectURL(workletUrl);
      this.workletLoaded = true;
    }

    if (!this.workletNode) {
      this.workletNode = new AudioWorkletNode(this.audioCtx, 'pcm-recorder-processor');
      this.workletNode.port.onmessage = (event) => {
        if (!this.isActive || this.isMuted) {
          return;
        }
        const float32Samples = event.data;
        const rawRms = this._computeRawRms(float32Samples);
        this._processMicFrameWithVad(float32Samples, rawRms);
      };

      const silentGain = this.audioCtx.createGain();
      silentGain.gain.value = 0;
      this.workletNode.connect(silentGain);
      silentGain.connect(this.audioCtx.destination);
    }

    const existingTracks = this.micStream ? this.micStream.getAudioTracks() : [];
    const micDead =
      existingTracks.length === 0 || existingTracks.every((t) => t.readyState === 'ended');

    if (!this.micStream || forceReacquireMic || micDead) {
      await this._acquireAndBindMicrophone(forceReacquireMic ? 'reconfigure' : 'session_init');
    }

    if (
      !this.deviceChangeBound &&
      typeof navigator !== 'undefined' &&
      navigator.mediaDevices &&
      typeof navigator.mediaDevices.addEventListener === 'function'
    ) {
      this.deviceChangeBound = true;
      navigator.mediaDevices.addEventListener('devicechange', async () => {
        if (this.trackEndedRecoveryTimer) {
          clearTimeout(this.trackEndedRecoveryTimer);
          this.trackEndedRecoveryTimer = null;
        }
        const { inputs } = await this.enumerateAudioDevices('devicechange_hotplug');
        const activeTrack = this.micStream ? this.micStream.getAudioTracks()[0] : null;
        const trackEnded = !activeTrack || activeTrack.readyState === 'ended';
        const hasBtDeviceNow = inputs.some((d) => isBluetoothAudioDeviceLabel(d.label));
        const shouldSwitchToNewBt =
          this.audioRoutingMode === 'bluetooth_hfp' &&
          this.preferredMicDeviceId === 'auto' &&
          hasBtDeviceNow &&
          activeTrack &&
          !isBluetoothAudioDeviceLabel(activeTrack.label || '');
        const shouldDropToPhoneMedia =
          this.audioRoutingMode === 'bluetooth_hfp' &&
          this.preferredMicDeviceId === 'auto' &&
          !hasBtDeviceNow &&
          activeTrack &&
          Boolean(this.activeMicInfo?.echoCancellation);
        const isHidden = this._isDocumentHidden();

        debugLogger.log('info', 'audio_device_changed', 'Audio hardware topology changed (Bluetooth / Speaker)', {
          trackEnded,
          hasBtDeviceNow,
          shouldSwitchToNewBt,
          shouldDropToPhoneMedia,
          isHidden,
          routingMode: this.audioRoutingMode,
          activeTrackLabel: activeTrack ? activeTrack.label : null,
          inputsCount: inputs.length
        });

        // Never tear down a live microphone while screen is off/hidden (Android Chrome rejects new getUserMedia when hidden!)
        if (isHidden && !trackEnded) {
          return;
        }

        if (this.isActive && (trackEnded || shouldSwitchToNewBt || shouldDropToPhoneMedia)) {
          this._acquireAndBindMicrophone('hotplug_recovery').catch((err) => {
            if (this._isDocumentHidden()) {
              this.micReacquirePendingOnVisible = true;
              debugLogger.log(
                'warn',
                'mic_reacquire_deferred_hidden',
                `Mic hotplug recovery deferred until screen wakes (${err.message || err})`
              );
            } else {
              debugLogger.log('error', 'mic_hotplug_recovery_failed', err.message || String(err));
            }
          });
        }
      });
    }
  }

  async _acquireAndBindMicrophone(reason = 'init') {
    if (this._micAcquirePromise) {
      return this._micAcquirePromise;
    }
    this._micAcquirePromise = this._acquireAndBindMicrophoneImpl(reason).finally(() => {
      this._micAcquirePromise = null;
    });
    return this._micAcquirePromise;
  }

  async _acquireAndBindMicrophoneImpl(reason = 'init') {
    const existingTrack = this.micStream ? this.micStream.getAudioTracks()[0] : null;
    if (this._isDocumentHidden() && existingTrack && existingTrack.readyState === 'live') {
      debugLogger.log(
        'info',
        'mic_reacquire_deferred_hidden',
        `Keeping live mic "${existingTrack.label || 'Default'}" active while screen is off (skipped ${reason})`
      );
      return;
    }

    if (this.micSourceNode) {
      try {
        this.micSourceNode.disconnect();
      } catch (_) {}
      this.micSourceNode = null;
    }
    if (this.micHighpassNode) {
      try {
        this.micHighpassNode.disconnect();
      } catch (_) {}
      this.micHighpassNode = null;
    }
    if (this.micLowpassNode) {
      try {
        this.micLowpassNode.disconnect();
      } catch (_) {}
      this.micLowpassNode = null;
    }
    if (this.micGainNode) {
      try {
        this.micGainNode.disconnect();
      } catch (_) {}
      this.micGainNode = null;
    }
    if (this.micStream) {
      this.micStream.getTracks().forEach((t) => t.stop());
      this.micStream = null;
    }

    // Always re-enumerate fresh on hotplug/track-ended/reconfigure so we never try to open a just-disconnected Bluetooth SCO device!
    const forceFreshEnum =
      !this.enumeratedAudioInputs ||
      this.enumeratedAudioInputs.length === 0 ||
      reason !== 'session_init';
    const preInputs = forceFreshEnum
      ? (await this.enumerateAudioDevices(`${reason}_pre`)).inputs
      : this.enumeratedAudioInputs;

    const chosenDeviceId =
      this.preferredMicDeviceId !== 'auto'
        ? this.preferredMicDeviceId
        : this._pickAutoDeviceIdForMode(preInputs, this.audioRoutingMode);

    // In `bluetooth_hfp` mode: ONLY enable WebRTC voice-call DSP (`MODE_IN_COMMUNICATION`) if a
    // Bluetooth mic is actually present; when using phone speakers alone, use `MODE_NORMAL` (`STREAM_MUSIC`)
    // so volume is loud and responds normally to the phone's hardware volume buttons!
    const hasBtPre = preInputs.some((d) => isBluetoothAudioDeviceLabel(d.label));
    const useVoiceCommPre =
      this.audioRoutingMode === 'voice_comm' ||
      (this.audioRoutingMode === 'bluetooth_hfp' && hasBtPre);

    // Bluetooth HFP SCO negotiation with car head units routinely takes 3–6s on cold start
    const micTimeoutMs = useVoiceCommPre ? 6500 : 3200;

    let stream = null;
    try {
      stream = chosenDeviceId
        ? await this._getUserMediaWithTimeout(
            { audio: this._buildAudioConstraints(chosenDeviceId, useVoiceCommPre) },
            micTimeoutMs
          )
        : await navigator.mediaDevices.getUserMedia({
            audio: this._buildAudioConstraints(null, useVoiceCommPre)
          });
    } catch (errSpecific) {
      debugLogger.log(
        'warn',
        'mic_constraints_fallback',
        `Specific mic constraints failed (${errSpecific.message || errSpecific}); falling back to default device`,
        { routingMode: this.audioRoutingMode, chosenDeviceId: (chosenDeviceId || '').slice(0, 10) }
      );
      stream = await navigator.mediaDevices.getUserMedia({
        audio: this._buildAudioConstraints(null, useVoiceCommPre)
      });
    }

    // Re-enumerate once permission is granted so full device labels (`Bluetooth headset`, `Speakerphone`, etc.) appear!
    const postEnum = await this.enumerateAudioDevices(`${reason}_post`);
    if (this.preferredMicDeviceId === 'auto') {
      const currentTrack = stream.getAudioTracks()[0];
      const currentLabel = currentTrack?.label || '';
      const currentSettings =
        currentTrack && typeof currentTrack.getSettings === 'function'
          ? currentTrack.getSettings()
          : {};
      const hasBt = postEnum.inputs.some((d) => isBluetoothAudioDeviceLabel(d.label));
      const wantVoiceCommPost =
        this.audioRoutingMode === 'voice_comm' ||
        (this.audioRoutingMode === 'bluetooth_hfp' && hasBt);
      const desiredAutoId = this._pickAutoDeviceIdForMode(postEnum.inputs, this.audioRoutingMode);
      const dspMatches =
        typeof currentSettings.echoCancellation !== 'boolean' ||
        currentSettings.echoCancellation === wantVoiceCommPost;
      const alreadyMatched =
        dspMatches &&
        (this.audioRoutingMode === 'car_a2dp'
          ? Boolean(currentLabel) &&
            !/^default$/i.test(currentLabel.trim()) &&
            !isBluetoothAudioDeviceLabel(currentLabel)
          : this.audioRoutingMode === 'bluetooth_hfp' && hasBt
          ? isBluetoothAudioDeviceLabel(currentLabel)
          : /speakerphone/i.test(currentLabel));

      if (desiredAutoId && !alreadyMatched) {
        try {
          const upgradedStream = await this._getUserMediaWithTimeout(
            { audio: this._buildAudioConstraints(desiredAutoId, wantVoiceCommPost) },
            wantVoiceCommPost ? 6500 : 3200
          );
          stream.getTracks().forEach((t) => t.stop());
          stream = upgradedStream;
        } catch (_) {}
      }
    }

    this.micStream = stream;
    this.micReacquirePendingOnVisible = false;
    const track = stream.getAudioTracks()[0];
    const settings = track && typeof track.getSettings === 'function' ? track.getSettings() : {};
    const trackLabel = track?.label || 'Default Microphone';
    const isBtTrack = isBluetoothAudioDeviceLabel(trackLabel);
    const defaultDspFlag =
      this.audioRoutingMode === 'voice_comm' ||
      (this.audioRoutingMode === 'bluetooth_hfp' && isBtTrack);

    this.activeMicInfo = {
      label: trackLabel,
      routingMode: this.audioRoutingMode,
      isBluetooth: isBtTrack,
      echoCancellation: settings.echoCancellation ?? defaultDspFlag,
      noiseSuppression: settings.noiseSuppression ?? defaultDspFlag,
      autoGainControl: settings.autoGainControl ?? defaultDspFlag,
      sampleRate: settings.sampleRate || this.audioCtx?.sampleRate || 24000,
      muted: Boolean(track?.muted),
      readyState: track?.readyState || 'live'
    };

    if (track) {
      track.onmute = () => {
        debugLogger.log('warn', 'mic_track_event', `Mic track muted by OS (${trackLabel})`, {
          event: 'mute',
          label: trackLabel,
          routingMode: this.audioRoutingMode,
          hidden: this._isDocumentHidden()
        });
      };
      track.onunmute = () => {
        debugLogger.log('info', 'mic_track_event', `Mic track unmuted (${trackLabel})`, {
          event: 'unmute',
          label: trackLabel,
          routingMode: this.audioRoutingMode,
          hidden: this._isDocumentHidden()
        });
      };
      track.onended = () => {
        debugLogger.log('warn', 'mic_track_event', `Mic track ended (${trackLabel})`, {
          event: 'ended',
          label: trackLabel,
          routingMode: this.audioRoutingMode,
          hidden: this._isDocumentHidden(),
          isActive: Boolean(this.isActive)
        });
        if (!this.isActive || this.intentionalClose) {
          this.micReacquirePendingOnVisible = true;
          return;
        }
        if (this.trackEndedRecoveryTimer) {
          clearTimeout(this.trackEndedRecoveryTimer);
        }
        // Wait 350ms so Android finishes detaching a powered-off Bluetooth headset before re-enumerating!
        this.trackEndedRecoveryTimer = setTimeout(() => {
          this.trackEndedRecoveryTimer = null;
          if (this.isActive && !this.intentionalClose) {
            this._acquireAndBindMicrophone('track_ended_recovery').catch((err) => {
              if (this._isDocumentHidden()) {
                this.micReacquirePendingOnVisible = true;
                debugLogger.log(
                  'warn',
                  'mic_reacquire_deferred_hidden',
                  `Mic track ended while screen off; will restore automatically when screen wakes (${err.message || err})`
                );
              } else {
                debugLogger.log('error', 'mic_track_ended_recovery_failed', err.message || String(err));
              }
            });
          }
        }, 350);
      };
    }

    this.micSourceNode = this.audioCtx.createMediaStreamSource(this.micStream);
    if (this.audioRoutingMode === 'car_a2dp' && typeof this.audioCtx.createBiquadFilter === 'function') {
      // Gentle 95Hz high-pass strips sub-vocal engine/chassis rumble while preserving male Mandarin
      // fundamental tone pitch (85–220Hz) AND high-frequency Mandarin consonants (j/q/x/zh/ch/sh at 4–7kHz)!
      const hp = this.audioCtx.createBiquadFilter();
      hp.type = 'highpass';
      hp.frequency.value = 95;
      hp.Q.value = 0.707;

      this.micSourceNode.connect(hp);
      if (typeof this.audioCtx.createGain === 'function') {
        const mg = this.audioCtx.createGain();
        mg.gain.value = 1.0;
        hp.connect(mg);
        mg.connect(this.workletNode);
        this.micGainNode = mg;
      } else {
        hp.connect(this.workletNode);
      }
      this.micHighpassNode = hp;
      this.micLowpassNode = null;
    } else {
      this.micSourceNode.connect(this.workletNode);
    }

    this._syncAudioSummaryContext();
    debugLogger.log(
      'info',
      'mic_acquired',
      `Microphone ready: "${trackLabel}" [${this._routingModeShortLabel()}]`,
      {
        reason,
        label: trackLabel,
        isBluetooth: Boolean(this.activeMicInfo.isBluetooth),
        routingMode: this.audioRoutingMode,
        highpassHz: this.micHighpassNode ? 95 : null,
        linearGain: this.micGainNode ? this.micGainNode.gain.value : null,
        preferredMicDeviceId:
          this.preferredMicDeviceId === 'auto'
            ? 'auto'
            : this.preferredMicDeviceId.slice(0, 10),
        muted: Boolean(track?.muted),
        readyState: track?.readyState || 'unknown',
        settings: {
          sampleRate: settings.sampleRate ?? null,
          channelCount: settings.channelCount ?? null,
          echoCancellation: settings.echoCancellation ?? null,
          noiseSuppression: settings.noiseSuppression ?? null,
          autoGainControl: settings.autoGainControl ?? null
        }
      }
    );

    this.onAudioHardwareUpdate(this.activeMicInfo, this.enumeratedAudioInputs);
  }

  /**
   * Immediately stops and releases the active microphone stream so Chrome hands audio capture
   * back to Android (unblocking Gboard voice dictation and other apps when the session ends).
   */
  releaseMicrophone(reason = 'session_end') {
    if (this.trackEndedRecoveryTimer) {
      clearTimeout(this.trackEndedRecoveryTimer);
      this.trackEndedRecoveryTimer = null;
    }
    if (this.screenOffProbeTimer) {
      clearTimeout(this.screenOffProbeTimer);
      this.screenOffProbeTimer = null;
    }
    if (this.micSourceNode) {
      try {
        this.micSourceNode.disconnect();
      } catch (_) {}
      this.micSourceNode = null;
    }
    if (this.micHighpassNode) {
      try {
        this.micHighpassNode.disconnect();
      } catch (_) {}
      this.micHighpassNode = null;
    }
    if (this.micLowpassNode) {
      try {
        this.micLowpassNode.disconnect();
      } catch (_) {}
      this.micLowpassNode = null;
    }
    if (this.micGainNode) {
      try {
        this.micGainNode.disconnect();
      } catch (_) {}
      this.micGainNode = null;
    }

    const hadStream = Boolean(this.micStream);
    const prevLabel = this.activeMicInfo?.label || 'Not initialized';
    if (this.micStream) {
      try {
        this.micStream.getTracks().forEach((t) => {
          t.onmute = null;
          t.onunmute = null;
          t.onended = null;
          t.stop();
        });
      } catch (_) {}
      this.micStream = null;
    }
    this.micReacquirePendingOnVisible = false;

    if (
      reason === 'session_end' &&
      this.audioCtx &&
      this.audioCtx.state === 'running' &&
      typeof this.audioCtx.suspend === 'function'
    ) {
      this.audioCtx.suspend().catch(() => {});
    }

    this.activeMicInfo = {
      label: 'Not initialized',
      routingMode: this.audioRoutingMode,
      isBluetooth: false,
      echoCancellation: this.audioRoutingMode !== 'car_a2dp',
      noiseSuppression: this.audioRoutingMode !== 'car_a2dp',
      autoGainControl: this.audioRoutingMode !== 'car_a2dp',
      muted: false,
      readyState: 'ended'
    };
    this._syncAudioSummaryContext();
    this.onAudioHardwareUpdate(this.activeMicInfo, this.enumeratedAudioInputs);

    if (hadStream) {
      debugLogger.log('info', 'mic_released', `Released microphone "${prevLabel}" (${reason})`, {
        reason,
        previousLabel: prevLabel,
        routingMode: this.audioRoutingMode
      });
    }
  }

  /**
   * Called when the user turns the phone screen off / backgrounds the tab during an active session.
   * Ensures the persistent MediaSession `<audio>` anchor and WebAudio context stay running, and
   * probes after 4s whether Android OS muted Chrome's mic while locked.
   */
  ensureBackgroundKeepAlive() {
    if (!this.isActive) return;
    if (this.audioCtx && this.audioCtx.state === 'suspended' && typeof this.audioCtx.resume === 'function') {
      this.audioCtx.resume().catch(() => {});
    }
    if (!this.mediaAnchorIntentionallyPaused) {
      this.startMediaSessionAnchor().catch(() => {});
    }
    const trackSnap = this._getMicTrackSnapshot();
    debugLogger.log(
      'info',
      'screen_off_keepalive',
      'Keeping MediaSession anchor, AudioContext & mic active with screen off',
      {
        audioCtxState: this.audioCtx ? this.audioCtx.state : null,
        anchorPlaying: Boolean(this.mediaAnchorAudio && !this.mediaAnchorAudio.paused),
        routingMode: this.audioRoutingMode,
        ...(trackSnap ? { micTrack: trackSnap } : {})
      }
    );

    if (this.screenOffProbeTimer) {
      clearTimeout(this.screenOffProbeTimer);
    }
    const framesBefore = this.turnFramesCount;
    const zerosBefore = this.turnZeroFramesCount;
    this.screenOffProbeTimer = setTimeout(() => {
      this.screenOffProbeTimer = null;
      if (!this.isActive || !this._isDocumentHidden()) return;
      const probeTrack = this._getMicTrackSnapshot();
      const deltaFrames = Math.max(0, this.turnFramesCount - framesBefore);
      const deltaZeros = Math.max(0, this.turnZeroFramesCount - zerosBefore);
      const likelyOsMuted =
        Boolean(probeTrack?.muted) ||
        probeTrack?.readyState === 'ended' ||
        (this.listeningForUser && (deltaFrames === 0 || (deltaFrames > 0 && deltaZeros >= deltaFrames)));
      debugLogger.log(
        likelyOsMuted ? 'warn' : 'info',
        'screen_off_mic_probe',
        likelyOsMuted
          ? 'Screen-off mic probe detected silent/muted mic capture (Android OS privacy lock-screen mute)'
          : 'Screen-off mic probe confirmed live audio frames while hidden',
        {
          listeningForUser: this.listeningForUser,
          deltaFrames,
          deltaZeros,
          rawMaxRms: Number((this.turnRawMaxRms || 0).toFixed(4)),
          ...(probeTrack ? { micTrack: probeTrack } : {})
        }
      );
    }, 4000);
  }

  /**
   * Ensures `AudioContext` is running and `micStream` has a live (non-ended) audio track.
   * Recovers cleanly if Android killed the mic track while paused or backgrounded.
   */
  async ensureMicrophoneLive(reason = 'resume') {
    if (this.audioCtx && this.audioCtx.state === 'suspended' && typeof this.audioCtx.resume === 'function') {
      await this.audioCtx.resume().catch(() => {});
    }
    const tracks = this.micStream ? this.micStream.getAudioTracks() : [];
    const micDead = tracks.length === 0 || tracks.every((t) => t.readyState === 'ended');
    if (this.micReacquirePendingOnVisible || micDead) {
      this.micReacquirePendingOnVisible = false;
      try {
        if (!this.audioCtx || !this.workletNode) {
          await this.initAudioHardware(true);
        } else {
          await this._acquireAndBindMicrophone(reason);
        }
        return true;
      } catch (err) {
        debugLogger.log('error', `mic_${reason}_failed`, err.message || String(err));
        return false;
      }
    }
    return true;
  }

  /**
   * Called when the phone screen turns back on / tab becomes visible again.
   * Seamlessly restores any mic track that Android killed while locked, resumes AudioContext,
   * and re-syncs the MediaSession anchor without resetting the current word.
   */
  async recoverAfterVisibilityRestore() {
    if (this.screenOffProbeTimer) {
      clearTimeout(this.screenOffProbeTimer);
      this.screenOffProbeTimer = null;
    }
    if (!this.mediaAnchorIntentionallyPaused) {
      await this.startMediaSessionAnchor().catch(() => {});
    }
    await this.ensureMicrophoneLive('visibility_restore');
  }

  _processMicFrameWithVad(float32Samples, rawRms) {
    const now = performance.now();

    if (
      this.wordTerminalActionLocked ||
      this.pendingActionAfterPlayback ||
      this.tutorTurnActive ||
      this.feedbackSpeaking ||
      this.isTutorPlayingAudio() ||
      now < this.postPlaybackCooldownUntil ||
      !this.listeningForUser
    ) {
      return;
    }

    this.turnFramesCount += 1;
    if (rawRms < 0.00005) {
      this.turnZeroFramesCount += 1;
    }
    if (rawRms > this.turnRawMaxRms) {
      this.turnRawMaxRms = rawRms;
    }
    this.turnRawSumRms += rawRms;

    this.onAudioLevel(Math.min(1, rawRms * 5));

    const inputRate = this.audioCtx ? this.audioCtx.sampleRate : 24000;
    const pcm16Base64 = this._downsampleAndEncodePcm16(float32Samples, inputRate, 16000);

    const isCarA2dp = this.audioRoutingMode === 'car_a2dp';
    const maxNoiseCap = isCarA2dp ? 0.12 : 0.05;

    const { speechStartThreshold, speechContinueThreshold } = computeAdaptiveCarVadThresholds({
      noiseFloor: this.noiseFloor,
      noiseJitter: this.noiseJitter,
      turnPeakSpeechRms: this.turnPeakSpeechRms,
      isCarA2dp
    });

    if (!this.userSpokeInTurn) {
      // Keep a local 500ms (10 x 50ms) PCM16 pre-roll ring buffer in memory instead of streaming
      // continuous idle road noise over cellular while the driver is thinking!
      this.idlePreRollBuffer.push(pcm16Base64);
      if (this.idlePreRollBuffer.length > 10) {
        this.idlePreRollBuffer.shift();
      }

      if (rawRms >= speechStartThreshold) {
        this.consecutiveSpeechFrames += 1;
        const requiredFrames =
          this.feedbackMode === 'confirming'
            ? 3
            : rawRms >= Math.max(0.036, speechStartThreshold * 1.35)
            ? 3
            : 4;
        if (this.consecutiveSpeechFrames >= requiredFrames) {
          if (this.feedbackIdleTimer) {
            clearTimeout(this.feedbackIdleTimer);
            this.feedbackIdleTimer = null;
          }
          const quietLeadFrames = Math.max(
            0,
            this.idlePreRollBuffer.length - this.consecutiveSpeechFrames
          );
          const padQuietFrames = quietLeadFrames < 6 ? 8 - quietLeadFrames : 0;

          this.userSpokeInTurn = true;
          this.utteranceReplayAttempts = 0;
          this.speechSegmentsInTurn = 1;
          this.turnVoicedMs = requiredFrames * PCM_CHUNK_MS;
          this.turnPeakSpeechRms = Math.max(0.03, Math.min(0.45, rawRms));
          this.silenceFramesSentInPause = 0;
          this.resumeSpeechFrames = 0;
          this.pausePreRollBuffer = [];
          this.currentTurnPcmChunks = [];
          this.unsentLivePcmQueue = [];
          // Guarantee server-side AutomaticActivityDetection (`prefixPaddingMs: 300`) ALWAYS sees
          // >=300-400ms of quiet baseline before loud speech even if the user speaks immediately after TTS!
          for (let q = 0; q < padQuietFrames; q++) {
            this._recordAndSendAudioChunk(ZERO_PCM16_FRAME_BASE64);
          }
          for (const preChunk of this.idlePreRollBuffer) {
            this._recordAndSendAudioChunk(preChunk);
          }
          this.idlePreRollBuffer = [];
          this.lastVoiceActivityTime = now;
          this.lastCountdownText = '';
          const wsOpenNow = Boolean(this.ws && this.ws.readyState === WebSocket.OPEN);
          const hearingLabel =
            this.feedbackMode === 'confirming'
              ? 'Hearing your confirmation...'
              : this.feedbackMode === 'dictating'
              ? 'Recording your feedback...'
              : 'Hearing your Mandarin...';
          debugLogger.log(
            'info',
            this.feedbackMode ? 'voice_feedback_speech_start' : 'user_speech_start',
            this.feedbackMode
              ? `User started speaking (${this.feedbackMode})`
              : 'User started speaking Mandarin',
            {
              rawRms: Number(rawRms.toFixed(4)),
              threshold: Number(speechStartThreshold.toFixed(4)),
              noiseFloor: Number(this.noiseFloor.toFixed(4)),
              noiseJitter: Number(this.noiseJitter.toFixed(4)),
              ...(this.micGainNode ? { gain: Number(this.micGainNode.gain.value.toFixed(2)) } : {}),
              ...(this.feedbackMode ? { feedbackMode: this.feedbackMode } : {}),
              ...(padQuietFrames > 0 ? { padQuietFrames } : {}),
              ...(!this.feedbackMode && !wsOpenNow
                ? { wsOpen: false }
                : !this.feedbackMode && !this.wsSetupCompleted
                ? { wsSetup: false }
                : {})
            }
          );
          this._emitState('listening', hearingLabel);
        }
      } else {
        this.consecutiveSpeechFrames = 0;
        const absDev = Math.abs(rawRms - this.noiseFloor);
        this.noiseJitter = Math.max(0.0005, Math.min(0.025, 0.94 * this.noiseJitter + 0.06 * absDev));
        const updatedNoise =
          rawRms < this.noiseFloor
            ? 0.92 * this.noiseFloor + 0.08 * rawRms
            : 0.96 * this.noiseFloor + 0.04 * rawRms;
        this.noiseFloor = Math.max(0.0002, Math.min(maxNoiseCap, updatedNoise));

        // Keep unity 1.0x gain in normal `car_a2dp` driving (never boosting into clipping),
        // only gently attenuating to 0.85x if raw ambient noise exceeds 0.075 RMS.
        if (isCarA2dp && this.micGainNode && now - this._lastAutoGainAdjustMs >= 2500) {
          const curGain = this.micGainNode.gain.value || 1.0;
          const rawAmbient = this.noiseFloor / curGain;
          const targetGain = rawAmbient > 0.075 ? 0.85 : 1.0;
          if (Math.abs(targetGain - curGain) >= 0.04) {
            const nextGain = Number((curGain + (targetGain - curGain) * 0.5).toFixed(2));
            const ratio = nextGain / curGain;
            this.micGainNode.gain.value = nextGain;
            this.noiseFloor = Math.max(0.0002, Math.min(maxNoiseCap, this.noiseFloor * ratio));
            this.noiseJitter = Math.max(0.0005, Math.min(0.025, this.noiseJitter * ratio));
            this._lastAutoGainAdjustMs = now;
          }
        }
      }
      return;
    }

    const silenceBeforeFrame = now - this.lastVoiceActivityTime;

    let isVoicedSpeech = false;
    if (silenceBeforeFrame <= 300) {
      isVoicedSpeech = rawRms >= speechContinueThreshold;
    } else if (rawRms >= Math.max(speechStartThreshold * 1.15, speechContinueThreshold * 1.3)) {
      isVoicedSpeech = true;
    } else if (rawRms >= speechContinueThreshold) {
      this.resumeSpeechFrames += 1;
      if (this.resumeSpeechFrames >= 3) {
        isVoicedSpeech = true;
      }
    } else {
      this.resumeSpeechFrames = 0;
    }

    if (isVoicedSpeech) {
      if (silenceBeforeFrame >= 450) {
        this.speechSegmentsInTurn += 1;
        for (const bufferedChunk of this.pausePreRollBuffer) {
          this._recordAndSendAudioChunk(bufferedChunk);
        }
      }
      this.pausePreRollBuffer = [];
      this.silenceFramesSentInPause = 0;
      this.resumeSpeechFrames = 0;
      this.lastVoiceActivityTime = now;
      this.turnVoicedMs += PCM_CHUNK_MS;
      // Preserve true speech peak (gentle decay only) so ambient noise can never pull the threshold down
      this.turnPeakSpeechRms = Math.min(0.45, Math.max(this.turnPeakSpeechRms * 0.998, rawRms));
      this._recordAndSendAudioChunk(pcm16Base64);

      if (
        (this.feedbackMode === 'confirming' && this.currentTurnPcmChunks.length >= 130) ||
        (this.feedbackMode === 'dictating' && this.currentTurnPcmChunks.length >= 1160)
      ) {
        this.commitUserSpeechTurn(`feedback_max_duration_${this.feedbackMode}`);
        return;
      }

      if (this.lastCountdownText !== '') {
        this.lastCountdownText = '';
        this._emitState(
          'listening',
          this.feedbackMode === 'confirming'
            ? 'Hearing your confirmation...'
            : this.feedbackMode === 'dictating'
            ? 'Recording your feedback...'
            : 'Hearing your Mandarin...'
        );
      }
      return;
    }

    // Gently track rising/falling cabin road noise & jitter during pauses so VAD stays calibrated
    if (rawRms < speechContinueThreshold * 0.9) {
      const absDev = Math.abs(rawRms - this.noiseFloor);
      this.noiseJitter = Math.max(0.0005, Math.min(0.025, 0.96 * this.noiseJitter + 0.04 * absDev));
      const pauseNoise = 0.97 * this.noiseFloor + 0.03 * rawRms;
      this.noiseFloor = Math.max(0.0002, Math.min(maxNoiseCap, pauseNoise));
    }

    const silenceElapsed = now - this.lastVoiceActivityTime;
    const { thresholdMs, reason } = this.feedbackMode
      ? {
          thresholdMs: this.feedbackMode === 'confirming' ? 1000 : 1850,
          reason:
            this.feedbackMode === 'confirming' ? 'feedback_confirm' : 'feedback_dictation'
        }
      : this._getCurrentDynamicSilenceTarget();

    if (silenceElapsed >= thresholdMs) {
      // Transient road-bump / breath / click guard (bypassed during short `"yes"/"no"` confirmation!)
      const isBriefNonSpeech =
        this.feedbackMode === 'confirming'
          ? false
          : this.feedbackMode === 'dictating'
          ? this.turnVoicedMs <= 300 && this.turnPeakSpeechRms < 0.06
          : !this._getCombinedLiveUserTranscript() &&
            this.turnVoicedMs <= 350 &&
            this.turnPeakSpeechRms < 0.095;

      if (isBriefNonSpeech) {
        if (!this.feedbackMode) {
          this._flushAudioStreamEnd(this.ws);
        }
        debugLogger.log(
          'info',
          'transient_noise_ignored',
          'Ignored brief non-speech impulse without locking out microphone',
          {
            voicedMs: this.turnVoicedMs,
            peakRms: Number(this.turnPeakSpeechRms.toFixed(4)),
            noiseFloor: Number(this.noiseFloor.toFixed(4))
          }
        );
        this.userSpokeInTurn = false;
        this.consecutiveSpeechFrames = 0;
        this.resumeSpeechFrames = 0;
        this.speechSegmentsInTurn = 0;
        this.turnVoicedMs = 0;
        this.silenceFramesSentInPause = 0;
        this.idlePreRollBuffer = [];
        this.pausePreRollBuffer = [];
        this.currentTurnPcmChunks = [];
        this.unsentLivePcmQueue = [];
        this.lastCountdownText = '';
        this._emitState(
          'listening',
          this.feedbackMode === 'dictating'
            ? 'Speak your feedback (or say Cancel)...'
            : this._defaultListeningLabel()
        );
        return;
      }

      this.commitUserSpeechTurn(`smart_${reason}`, {
        thresholdMs,
        silenceElapsedMs: Math.round(silenceElapsed),
        completenessReason: reason
      });
      return;
    }

    // During a pause BEFORE thresholdMs is reached (50ms frames):
    // - In clean Bluetooth HFP (`!isCarA2dp`), stream real mic audio continuously during the pause
    //   (HFP noise floor is already ~0.001–0.005) so softer trailing syllables or quiet second clauses
    //   are NEVER overwritten with digital zeros or dropped before reaching Gemini!
    // - In noisy raw `car_a2dp`, keep the 400ms real tail + 500ms zero pad + local pre-roll ring buffer.
    if (!isCarA2dp) {
      this._recordAndSendAudioChunk(pcm16Base64);
      this.silenceFramesSentInPause += 1;
    } else if (this.silenceFramesSentInPause < 8) {
      this._recordAndSendAudioChunk(pcm16Base64);
      this.silenceFramesSentInPause += 1;
    } else if (this.silenceFramesSentInPause < 18) {
      this._recordAndSendAudioChunk(ZERO_PCM16_FRAME_BASE64);
      this.silenceFramesSentInPause += 1;
    } else {
      this.pausePreRollBuffer.push(pcm16Base64);
      if (this.pausePreRollBuffer.length > 6) {
        this.pausePreRollBuffer.shift();
      }
    }

    if (silenceElapsed >= 450) {
      const remainSec = Math.max(0.1, (thresholdMs - silenceElapsed) / 1000).toFixed(1);
      const statusMsg =
        this.feedbackMode === 'confirming'
          ? `Confirming in ${remainSec}s (or tap Done)`
          : this.feedbackMode === 'dictating'
          ? `Finishing feedback in ${remainSec}s (or tap Done)`
          : reason === 'awaiting_followup_question'
          ? `Waiting ${remainSec}s for your question back (or tap Done)`
          : `Pause detected — sending in ${remainSec}s (or tap Done)`;
      if (statusMsg !== this.lastCountdownText) {
        this.lastCountdownText = statusMsg;
        this._emitState('listening', statusMsg);
      }
    }
  }

  _sendRawAudioChunkOnSocket(ws, pcm16Base64) {
    if (!ws || ws.readyState !== WebSocket.OPEN || this.wordTerminalActionLocked) {
      return false;
    }
    this.hasUnflushedAudio = true;
    this.hasSentRealtimeAudioOnSocket = true;
    this.sentAudioChunksInTurn += 1;
    ws.send(
      JSON.stringify({
        realtimeInput: {
          audio: {
            mimeType: 'audio/pcm;rate=16000',
            data: pcm16Base64
          }
        }
      })
    );
    return true;
  }

  _recordAndSendAudioChunk(pcm16Base64) {
    if (!this.listeningForUser || this.wordTerminalActionLocked) {
      return;
    }
    // Cap buffered utterance at 1240 chunks (62s) during feedback dictation, 600 chunks (30s) during normal tutoring
    const maxChunks = this.feedbackMode === 'dictating' ? 1240 : 600;
    if (this.currentTurnPcmChunks.length < maxChunks) {
      this.currentTurnPcmChunks.push(pcm16Base64);
    }

    // In Voice Feedback mode, audio stays strictly local until transcribed by Gemini REST (zero Live WS traffic!)
    if (this.feedbackMode) {
      return;
    }

    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.wsSetupCompleted) {
      if (this.unsentLivePcmQueue.length > 0) {
        const queued = this.unsentLivePcmQueue.splice(0, this.unsentLivePcmQueue.length);
        for (const qChunk of queued) {
          this._sendRawAudioChunkOnSocket(this.ws, qChunk);
        }
      }
      this._sendRawAudioChunkOnSocket(this.ws, pcm16Base64);
    } else if (this.unsentLivePcmQueue.length < 600) {
      // Socket is mid-reconnect or awaiting setupComplete while the driver is speaking -> queue locally so 0ms of speech is lost!
      this.unsentLivePcmQueue.push(pcm16Base64);
    }
  }

  _flushAudioStreamEnd(targetWs = this.ws) {
    if (!this.hasUnflushedAudio || !targetWs || targetWs.readyState !== WebSocket.OPEN) return;
    this.hasUnflushedAudio = false;
    try {
      targetWs.send(
        JSON.stringify({
          realtimeInput: {
            audioStreamEnd: true
          }
        })
      );
    } catch (_) {}
  }

  _clearTurnTimers() {
    if (this.noReplyRecoveryTimer) {
      clearTimeout(this.noReplyRecoveryTimer);
      this.noReplyRecoveryTimer = null;
    }
    if (this.uplinkMonitorTimer) {
      clearTimeout(this.uplinkMonitorTimer);
      this.uplinkMonitorTimer = null;
    }
    if (this.commandWatchdogTimer) {
      clearTimeout(this.commandWatchdogTimer);
      this.commandWatchdogTimer = null;
    }
    if (this.replayPacerTimer) {
      clearTimeout(this.replayPacerTimer);
      this.replayPacerTimer = null;
    }
    if (this.phase1KickoffTimer) {
      clearTimeout(this.phase1KickoffTimer);
      this.phase1KickoffTimer = null;
    }
    if (this.tutorSpeechStallTimer) {
      clearTimeout(this.tutorSpeechStallTimer);
      this.tutorSpeechStallTimer = null;
    }
  }

  /**
   * Guards against Live models (notably Gemini 4 Live) freezing mid-sentence for 10+ seconds
   * or dropping `turnComplete` after finishing speech — leaving the app stuck in `SPEAKING`.
   * Only fires after buffered playback has COMPLETELY finished AND no new chunk / `turnComplete`
   * arrives for `3.8s` (Wi-Fi/4G) or `5.2s` (degraded cellular).
   */
  _armTutorSpeechStallWatchdog() {
    if (this.tutorSpeechStallTimer) {
      clearTimeout(this.tutorSpeechStallTimer);
      this.tutorSpeechStallTimer = null;
    }
    if (!this.isActive || !this.tutorTurnActive || this.wordTerminalActionLocked || this.pendingActionAfterPlayback) {
      return;
    }
    const remainingMs = Math.ceil(this._getRemainingPlaybackSec() * 1000);
    const isDegraded = this._isDegradedCellularSnapshot(getNetworkSnapshot());
    const stallGraceMs = isDegraded ? 5200 : 3800;
    const waitMs = Math.max(stallGraceMs, remainingMs + stallGraceMs);

    this.tutorSpeechStallTimer = setTimeout(() => {
      this.tutorSpeechStallTimer = null;
      if (
        !this.isActive ||
        !this.tutorTurnActive ||
        this.wordTerminalActionLocked ||
        this.pendingActionAfterPlayback
      ) {
        return;
      }
      // Never interrupt if audio is still actively playing through WebAudio
      if (this.isTutorPlayingAudio()) {
        this._armTutorSpeechStallWatchdog();
        return;
      }

      const partialTutor = this.currentTurnTutorTranscript.trim();
      const audibleSec = Number((this.turnAudibleSec || 0).toFixed(2));
      const totalChunks = this.turnAudioChunks || 0;
      const pendingCue = detectSpokenTerminalCue(partialTutor);

      if (pendingCue) {
        debugLogger.finalizeStreamingEntries();
        debugLogger.log(
          'warn',
          'tutor_turn_stall_recovered',
          'Tutor speech stalled after terminal sign-off cue without turnComplete; completing word',
          { action: 'terminal_cue', audibleSec, chunks: totalChunks, partialPreview: partialTutor.slice(0, 80) }
        );
        this._commitCompletedTutorTranscriptToTurns();
        this.onTranscript('turn_end', '');
        this._executeTerminalCue(pendingCue, 'tutor_stall_watchdog');
        return;
      }

      const looksCompleteSentence =
        audibleSec >= 1.5 && /[？?。！!.]["'」』）)]*$/.test(partialTutor);

      if (looksCompleteSentence) {
        debugLogger.finalizeStreamingEntries();
        debugLogger.log(
          'warn',
          'tutor_turn_stall_recovered',
          `Tutor finished sentence (${audibleSec}s) without turnComplete; unlocking mic for user`,
          {
            action: 'commit_and_listen',
            audibleSec,
            chunks: totalChunks,
            spokenChars: partialTutor.length,
            partialPreview: partialTutor.slice(0, 80),
            net: getNetworkSnapshot()
          }
        );
        this.isPhase1InitialTurn = false;
        this.silentTurnRetries = 0;
        this.turnFirstAudioTtfaMs = null;
        this.turnAudioChunks = 0;
        this.turnAudioSec = 0;
        this.turnAudibleChunks = 0;
        this.turnAudibleSec = 0;
        this.turnPlaybackUnderruns = 0;
        this.turnInitBufferMs = null;
        this.turnMaxChunkGapMs = 0;
        this.lastAudioChunkPerfMs = 0;
        this._commitCompletedTutorTranscriptToTurns();
        this.onTranscript('turn_end', '');
        this.turnExpectation = deriveTurnExpectationFromHistory(this.wordTurns);
        if (
          this.turnExpectation === 'answer_followup' ||
          this.turnExpectation === 'reply_and_ask_back'
        ) {
          if ((debugLogger.context.phase || 1) < 2) {
            debugLogger.setContext({ phase: 2 });
            this.onPhaseHint(2);
          }
        } else if (this.turnExpectation === 'ask_question_only') {
          if ((debugLogger.context.phase || 1) < 3) {
            debugLogger.setContext({ phase: 3 });
            this.onPhaseHint(3);
          }
        }
        this._beginListeningTurn();
        return;
      }

      // Tutor froze mid-sentence -> cleanly reconnect so Case 1 (`mid_sentence_recovery`) finishes the sentence!
      debugLogger.finalizeStreamingEntries();
      debugLogger.log(
        'warn',
        'tutor_turn_stall_recovered',
        `Tutor speech froze mid-sentence after ${audibleSec}s (${totalChunks} chunks); reconnecting to finish`,
        {
          action: 'reconnect_finish_sentence',
          audibleSec,
          chunks: totalChunks,
          spokenChars: partialTutor.length,
          partialPreview: partialTutor.slice(0, 80),
          net: getNetworkSnapshot()
        }
      );
      this._capturePreDisconnectState();
      this._closeRawSocketOnly();
      this._attemptAutoReconnect(1006, 'tutor_speech_stalled');
    }, waitMs);
  }

  _armPhase1KickoffWatchdog(expectedWs, modelId) {
    if (this.phase1KickoffTimer) {
      clearTimeout(this.phase1KickoffTimer);
    }
    const net = getNetworkSnapshot();
    const rtt = typeof net?.rttMs === 'number' ? net.rttMs : 0;
    const waitMs = rtt >= 150 ? Math.min(6800, 5200 + Math.round(rtt * 3)) : 5200;

    this.phase1KickoffTimer = setTimeout(() => {
      this.phase1KickoffTimer = null;
      if (
        !this.isActive ||
        this.intentionalClose ||
        this.wordTerminalActionLocked ||
        this.pendingActionAfterPlayback
      ) {
        return;
      }
      if (this.ws !== expectedWs || !this.isPhase1InitialTurn) {
        return;
      }
      if (
        this.turnAudioChunks > 0 ||
        this.currentTurnTutorTranscript.trim() ||
        this.isTutorPlayingAudio()
      ) {
        return;
      }

      this.phase1KickoffRetries += 1;

      const speakLocalFallback = (reasonTag) => {
        const promptText = this.currentWord ? String(this.currentWord.english_prompt || '').trim() : '';
        debugLogger.log(
          'warn',
          'phase1_kickoff_tts_fallback',
          `Phase 1 kickoff still silent (${reasonTag}); speaking English prompt via browser TTS fallback`,
          { failedModel: modelId, retry: this.phase1KickoffRetries, waitMs }
        );
        this.isPhase1InitialTurn = false;
        this.tutorTurnActive = false;
        if (promptText) {
          this.onTranscript('tutor', promptText);
          this.onTranscript('turn_end', '');
        }
        this._speakBrowserFallbackIfAvailable(promptText, () => {
          if (this.isActive && !this.wordTerminalActionLocked) {
            this._beginListeningTurn();
          }
        });
      };

      if (this.phase1KickoffRetries <= 1 && this.currentWord && this.lastLiveConfig) {
        debugLogger.log(
          'warn',
          'phase1_kickoff_stalled_retry',
          `Phase 1 kickoff produced no audio after ${waitMs}ms; rotating to fallback Live model socket`,
          {
            failedModel: modelId,
            retry: this.phase1KickoffRetries,
            waitMs,
            net: getNetworkSnapshot()
          }
        );
        this._emitState('connecting', 'Retrying prompt voice...');
        this._closeRawSocketOnly();
        this._openSocketWithFallbacks(
          this.currentWord,
          this.lastLiveConfig,
          false,
          this.phase1KickoffRetries
        ).catch((err) => {
          debugLogger.log('error', 'phase1_kickoff_retry_failed', err.message || String(err));
          speakLocalFallback('socket_rotate_error');
        });
        return;
      }

      speakLocalFallback('retries_exhausted');
    }, waitMs);
  }

  _armNoReplyTimer(waitMs, reasonTag, micStats) {
    if (this.noReplyRecoveryTimer) {
      clearTimeout(this.noReplyRecoveryTimer);
    }
    this.noReplyRecoveryTimer = setTimeout(() => {
      this.noReplyRecoveryTimer = null;
      if (!this.isActive) return;
      if (
        this.wordTerminalActionLocked ||
        this.pendingActionAfterPlayback ||
        this.tutorTurnActive ||
        this.serverAckedCurrentUserTurn ||
        this.isTutorPlayingAudio()
      ) {
        return;
      }

      const wsOpen = Boolean(this.ws && this.ws.readyState === WebSocket.OPEN && this.wsSetupCompleted);
      const wsBufferedBytes = wsOpen ? this.ws.bufferedAmount || 0 : 0;
      const hasLiveUserText = Boolean(this._getCombinedLiveUserTranscript());

      // If audio frames are still actively draining in Chrome's TCP send buffer over 3G/weak 4G,
      // or the server has streamed interim ASR tokens on this turn, grant one extra window before declaring wedged!
      if (
        wsOpen &&
        this.uplinkDrainExtensions < 1 &&
        (wsBufferedBytes > 0 || (this.turnInterimCount > 0 && !hasLiveUserText))
      ) {
        this.uplinkDrainExtensions += 1;
        const extraMs = wsBufferedBytes > 0 ? 2500 : 1800;
        debugLogger.log(
          'info',
          'uplink_drain_extended',
          wsBufferedBytes > 0
            ? `Extending turn wait by ${extraMs}ms while ${wsBufferedBytes} uplink bytes finish draining`
            : `Extending turn wait by ${extraMs}ms while server finalizes interim ASR (${this.turnInterimCount} chunks)`,
          {
            reasonTag,
            wsBufferedBytes,
            interimCount: this.turnInterimCount,
            net: getNetworkSnapshot()
          }
        );
        this._armNoReplyTimer(extraMs, reasonTag, micStats);
        return;
      }

      debugLogger.log(
        'warn',
        'no_reply_timer_fired',
        `No server reply within ${waitMs}ms (${reasonTag}); initiating turn recovery`,
        {
          reasonTag,
          waitMs,
          wsOpen,
          ...(wsBufferedBytes > 0 ? { wsBufferedBytes } : {}),
          interimCount: this.turnInterimCount,
          hasUserText: hasLiveUserText,
          net: getNetworkSnapshot()
        }
      );
      this._recoverStalledTurnOnFreshSocket(reasonTag, micStats);
    }, waitMs);
  }

  commitUserSpeechTurn(reason = 'auto_silence', telemetryExtra = {}) {
    if (!this.isActive || this.tutorTurnActive || this.wordTerminalActionLocked) return;

    const isManualDone = String(reason || '').startsWith('manual_done');
    let hadUserSpeech = this.userSpokeInTurn;

    // If the user spoke a very brief 1-syllable reply (e.g. `對` / `好`) and immediately tapped Done
    // before `consecutiveSpeechFrames` hit 3-4, flush the pre-roll with a 400ms quiet baseline!
    if (
      isManualDone &&
      this.listeningForUser &&
      !hadUserSpeech &&
      this.idlePreRollBuffer.length > 0 &&
      this.turnRawMaxRms >= 0.015
    ) {
      hadUserSpeech = true;
      for (let q = 0; q < 8; q++) {
        this._recordAndSendAudioChunk(ZERO_PCM16_FRAME_BASE64);
      }
      for (const preChunk of this.idlePreRollBuffer) {
        this._recordAndSendAudioChunk(preChunk);
      }
      this.idlePreRollBuffer = [];
    }

    if (isManualDone && this.listeningForUser && this.pausePreRollBuffer.length > 0) {
      for (const bufferedChunk of this.pausePreRollBuffer) {
        this._recordAndSendAudioChunk(bufferedChunk);
      }
      this.pausePreRollBuffer = [];
    }

    // Pad up to 6 clean 50ms zero frames (300ms) before `audioStreamEnd`
    if (this.listeningForUser && hadUserSpeech && this.silenceFramesSentInPause < 6) {
      const padCount = 6 - this.silenceFramesSentInPause;
      for (let i = 0; i < padCount; i++) {
        this._recordAndSendAudioChunk(ZERO_PCM16_FRAME_BASE64);
      }
    }

    const wsOpen = Boolean(this.ws && this.ws.readyState === WebSocket.OPEN && this.wsSetupCompleted);
    const recordedChunks = this.currentTurnPcmChunks.slice();
    const chunksSent = this.sentAudioChunksInTurn;
    const interimCount = this.turnInterimCount;
    const liveTranscriptSnapshot = this._getCombinedLiveUserTranscript();
    const micStats = this._buildTurnMicTelemetry();

    if (this.feedbackMode === 'dictating' || this.feedbackMode === 'confirming') {
      if (this.feedbackIdleTimer) {
        clearTimeout(this.feedbackIdleTimer);
        this.feedbackIdleTimer = null;
      }
      this.listeningForUser = false;
      this.userSpokeInTurn = false;
      this.consecutiveSpeechFrames = 0;
      this.resumeSpeechFrames = 0;
      this.silenceFramesSentInPause = 0;
      this.idlePreRollBuffer = [];
      this.pausePreRollBuffer = [];
      this.currentTurnPcmChunks = [];
      this.unsentLivePcmQueue = [];
      this.lastCountdownText = '';
      this._handleVoiceFeedbackTurnCommitted(recordedChunks, hadUserSpeech, reason);
      return;
    }

    const fbTrigger = detectVoiceFeedbackTrigger(liveTranscriptSnapshot);
    if (fbTrigger.matched) {
      if (this.currentTurnUserTranscript.trim()) {
        this.onTranscript('discard_last_user', '');
      }
      this.currentTurnUserTranscript = '';
      this.currentTurnInterimUserTranscript = '';
      this.listeningForUser = false;
      this.userSpokeInTurn = false;
      this.consecutiveSpeechFrames = 0;
      this.resumeSpeechFrames = 0;
      this.silenceFramesSentInPause = 0;
      this.idlePreRollBuffer = [];
      this.pausePreRollBuffer = [];
      this.currentTurnPcmChunks = [];
      this.unsentLivePcmQueue = [];
      this.lastCommittedPcmChunks = null;
      this.pendingCommittedReplayChunks = null;
      this.lastCountdownText = '';
      debugLogger.finalizeStreamingEntries('input_transcript');
      this.startVoiceFeedbackFlow(fbTrigger.inlineFeedback, 'live_input_commit');
      return;
    }

    // Preserve clean 16kHz PCM snapshot in RAM so if cellular drops or the socket is half-open,
    // we can replay the driver's exact spoken sentence on a fresh socket automatically!
    if (
      recordedChunks.length >= 8 &&
      (hadUserSpeech || (micStats && micStats.rawMaxRms >= 0.055))
    ) {
      this.lastCommittedPcmChunks = recordedChunks;
    } else {
      this.lastCommittedPcmChunks = null;
    }

    this.lastCommittedVoicedMs = this.turnVoicedMs;
    this.lastCommittedMicStats = micStats;
    this._commitPendingUserTranscriptToTurns();

    if (!isManualDone && (hadUserSpeech || liveTranscriptSnapshot)) {
      this.playChime('sent');
    }

    this.isPhase1InitialTurn = false;
    this.silentTurnRetries = 0;
    this.uplinkDrainExtensions = 0;
    this.inPlaceSocketReplayAttempted = false;
    this.listeningForUser = false;
    this.userSpokeInTurn = false;
    this.serverAckedCurrentUserTurn = false;
    this.consecutiveSpeechFrames = 0;
    this.resumeSpeechFrames = 0;
    this.silenceFramesSentInPause = 0;
    this.turnInterimCount = 0;
    this.idlePreRollBuffer = [];
    this.pausePreRollBuffer = [];
    this.currentTurnPcmChunks = [];
    this.unsentLivePcmQueue = [];
    this.sentAudioChunksInTurn = 0;
    this.lastCountdownText = '';
    this.turnCommitPerfMs = performance.now();

    debugLogger.finalizeStreamingEntries('input_transcript');

    // If the driver finished speaking while the WebSocket was offline / mid-reconnect:
    // Queue `pendingCommittedReplayChunks` so `setupComplete` immediately replays their utterance!
    if (!wsOpen) {
      if (this.lastCommittedPcmChunks && this.lastCommittedPcmChunks.length > 0) {
        this.pendingCommittedReplayChunks = this.lastCommittedPcmChunks;
        this.lastCommittedPcmChunks = null;
      }
      debugLogger.log('info', 'user_turn_committed', `Committed user turn offline (${reason}); queued for replay`, {
        wsOpen: false,
        queuedReplayChunks: this.pendingCommittedReplayChunks
          ? this.pendingCommittedReplayChunks.length
          : 0,
        voicedMs: this.lastCommittedVoicedMs,
        interimCount,
        micStats,
        net: getNetworkSnapshot()
      });
      this._emitState('connecting', 'Reconnecting & sending your speech...');
      if (!this.isReconnecting) {
        this._attemptAutoReconnect(1006, 'commit_while_offline');
      }
      return;
    }

    const wsBufferedBytes = this.ws ? this.ws.bufferedAmount || 0 : 0;
    this._flushAudioStreamEnd(this.ws);

    const netNow = getNetworkSnapshot();
    this.lastCommitNetSnapshot = netNow;
    const rttMs = typeof netNow?.rttMs === 'number' ? netNow.rttMs : 0;
    const isSlowCellular =
      rttMs >= 250 || netNow?.eff === '3g' || netNow?.eff === '2g' || netNow?.eff === 'slow-2g';
    // Smooth RTT padding starting at rtt>=100ms prevents false timeouts on 4G jitter (rtt=150-250ms)
    const rttExtraMs =
      rttMs >= 100 ? Math.min(2400, Math.round(rttMs * 4)) : isSlowCellular ? 900 : 0;
    const modelStr = String(this.activeModelId || '').toLowerCase();
    const isFastLiveModel =
      modelStr.includes('3.1') || modelStr.includes('3.8') || modelStr.includes('gemini-4');

    const recoveryReasonTag = isManualDone ? 'manual_done_no_reply' : 'no_reply_auto_continue';
    const recoveryWaitMs = isManualDone
      ? (isFastLiveModel ? 1500 : 1800) + Math.round(rttExtraMs * 0.5)
      : hadUserSpeech || liveTranscriptSnapshot
      ? (isFastLiveModel ? 2100 : 2500) + rttExtraMs
      : 1800 + Math.round(rttExtraMs * 0.5);

    const shouldIncludeNet =
      isSlowCellular || netNow?.type === 'cellular' || rttMs >= 100 || wsBufferedBytes > 0;

    debugLogger.log('info', 'user_turn_committed', `Committed user turn (${reason})`, {
      expect: this.turnExpectation,
      segs: this.speechSegmentsInTurn,
      voicedMs: this.lastCommittedVoicedMs,
      ...telemetryExtra,
      chunksSent,
      interimCount,
      recoveryWaitMs,
      ...(wsBufferedBytes > 0 ? { wsBufferedBytes } : {}),
      ...(shouldIncludeNet ? { net: netNow } : {}),
      micStats
    });

    this._emitState(
      'connecting',
      isManualDone ? 'Sent — waiting for Tutor...' : 'Processing your Mandarin...'
    );
    this._clearTurnTimers();

    this._armNoReplyTimer(recoveryWaitMs, recoveryReasonTag, micStats);

    // Half-open / slow cellular TCP detector: monitor whenever >4KB of audio remains in Chrome's
    // WebSocket send buffer (previously >24KB missed 1.5–4s utterances draining slowly on 3G!).
    if (wsBufferedBytes > 4000) {
      const monitoredWs = this.ws;
      this.uplinkMonitorTimer = setTimeout(() => {
        this.uplinkMonitorTimer = null;
        if (
          !this.isActive ||
          this.ws !== monitoredWs ||
          this.tutorTurnActive ||
          this.serverAckedCurrentUserTurn ||
          this.wordTerminalActionLocked
        ) {
          return;
        }
        const curBuffered = monitoredWs.bufferedAmount || 0;
        if (wsBufferedBytes > 12000 && curBuffered >= wsBufferedBytes * 0.85) {
          debugLogger.log(
            'warn',
            'zombie_uplink_stalled',
            `WebSocket TCP send buffer stalled (${curBuffered}/${wsBufferedBytes} bytes un-ACKed); switching socket & replaying speech`,
            { initialBuffered: wsBufferedBytes, currentBuffered: curBuffered, net: getNetworkSnapshot() }
          );
          this._recoverStalledTurnOnFreshSocket('zombie_uplink_stalled', micStats);
        } else if (curBuffered > 0) {
          // Weak cellular signal is actively draining bytes — allow extra time so upload completes!
          this.uplinkDrainExtensions += 1;
          debugLogger.log(
            'info',
            'uplink_drain_extended',
            `Uplink draining slowly (${curBuffered}/${wsBufferedBytes} bytes left); extending wait`,
            { initialBuffered: wsBufferedBytes, currentBuffered: curBuffered, net: getNetworkSnapshot() }
          );
          this._armNoReplyTimer(2600, recoveryReasonTag, micStats);
        }
      }, 1350);
    }
  }

  _cancelInFlightRestAsr(reason = 'cancelled') {
    this._restAsrSeq = (this._restAsrSeq || 0) + 1;
    if (this._restAsrAbortController) {
      try {
        this._restAsrAbortController.abort(new Error(reason));
      } catch (_) {}
      this._restAsrAbortController = null;
    }
  }

  /**
   * Deterministic recovery when `audioStreamEnd` stalls on the server, hits a cellular dead spot,
   * or when the user taps "Done Speaking" while waiting on a stalled turn:
   * 1. If Mandarin speech WAS transcribed (`committedTurn.text.trim()`), advances via `Case 2A`
   *    (`clientContent` with `turnComplete: true`) on a clean socket.
   * 2. If audible speech was recorded locally (`lastCommittedPcmChunks`) with ZERO server ASR text
   *    (`utteranceReplayAttempts < 1`), races fast REST WAV transcription against the live socket
   *    and falls back to paced WebSocket replay (`Case 2B`) if needed.
   * 3. If replay was already attempted and still produced 0 ASR text (e.g. wind/cough), refreshes
   *    the socket (`Case 3`) while keeping local mic capture live so the next attempt is heard cleanly.
   */
  async _transcribeBufferedPcmWithRest(pcmChunks = [], externalSignal = null) {
    const apiKey = (this.lastLiveConfig && this.lastLiveConfig.apiKey ? this.lastLiveConfig.apiKey : '').trim();
    if (!apiKey || typeof fetch !== 'function' || !Array.isArray(pcmChunks) || pcmChunks.length < 8) {
      return { ok: false, error: 'rest_asr_unavailable' };
    }

    const trimmedChunks = trimTrailingSilencePcmChunks(pcmChunks, {
      minFloorRms: this.audioRoutingMode === 'car_a2dp' ? 0.025 : 0.015,
      peakRatio: 0.22,
      keepTailChunks: 6,
      maxChunks: 520
    });
    const wavBase64 = encodePcm16ChunksToWavBase64(trimmedChunks, 16000);
    if (!wavBase64) {
      return { ok: false, error: 'empty_wav' };
    }

    const startMs = performance.now();
    // Try `gemini-flash-lite-latest` FIRST, then `gemini-3.1-flash-lite-preview` (avoiding retired 2.5-flash 404)
    const models = ['models/gemini-flash-lite-latest', 'models/gemini-3.1-flash-lite-preview'];
    const promptText =
      'Transcribe the speaker\'s Taiwanese Mandarin (Traditional Chinese) speech in this audio verbatim. ' +
      'Return ONLY the spoken Traditional Chinese text with normal punctuation (keep any English word the speaker actually said). ' +
      'If the audio contains only background noise, road noise, breathing, or silence with no intelligible speech, return exactly NONE.';

    const net = getNetworkSnapshot();
    const isSlowNet =
      (typeof net?.rttMs === 'number' && net.rttMs >= 250) ||
      net?.eff === '3g' ||
      net?.eff === '2g' ||
      net?.eff === 'slow-2g';
    const timeoutMs = isSlowNet ? 4200 : 3500;

    let lastErr = 'rest_asr_failed';
    for (const modelName of models) {
      if (externalSignal && externalSignal.aborted) {
        return { ok: false, aborted: true, error: 'rest_asr_aborted' };
      }
      const ctrl = new AbortController();
      const onExternalAbort = () => ctrl.abort(new Error('rest_asr_aborted_by_live'));
      if (externalSignal) {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
      const timer = setTimeout(() => ctrl.abort(new Error(`rest_asr_timeout (${modelName})`)), timeoutMs);
      try {
        const generationConfig = { temperature: 0 };
        const resp = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/${modelName}:generateContent?key=${encodeURIComponent(apiKey)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [
                {
                  role: 'user',
                  parts: [
                    { inlineData: { mimeType: 'audio/wav', data: wavBase64 } },
                    { text: promptText }
                  ]
                }
              ],
              generationConfig
            }),
            signal: ctrl.signal
          }
        );
        if (!resp.ok) {
          lastErr = `HTTP ${resp.status} on ${modelName}`;
          if (resp.status === 401 || resp.status === 403) break;
          continue;
        }
        const data = await resp.json();
        const rawText = (
          data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || ''
        )
          .replace(/^["'「『\s]+|["'」』\s]+$/g, '')
          .trim();

        const elapsedMs = Math.round(performance.now() - startMs);
        const wavKB = Number(((wavBase64.length * 0.75) / 1024).toFixed(1));
        if (
          !rawText ||
          /^NONE\.?$/i.test(rawText) ||
          (!/[\u4e00-\u9fff]/.test(rawText) && !/[a-zA-Z]{2,}/.test(rawText))
        ) {
          return {
            ok: true,
            transcript: '',
            model: modelName.replace(/^models\//, ''),
            elapsedMs,
            wavKB
          };
        }
        return {
          ok: true,
          transcript: rawText,
          model: modelName.replace(/^models\//, ''),
          elapsedMs,
          wavKB
        };
      } catch (err) {
        if (externalSignal && externalSignal.aborted) {
          return { ok: false, aborted: true, error: 'rest_asr_aborted' };
        }
        lastErr = err?.message || String(err);
      } finally {
        clearTimeout(timer);
        if (externalSignal) {
          externalSignal.removeEventListener('abort', onExternalAbort);
        }
      }
    }
    return {
      ok: false,
      error: lastErr,
      elapsedMs: Math.round(performance.now() - startMs),
      wavKB: Number(((wavBase64.length * 0.75) / 1024).toFixed(1))
    };
  }

  _getMicTrackSnapshot() {
    try {
      const track =
        this.micStream && typeof this.micStream.getAudioTracks === 'function'
          ? this.micStream.getAudioTracks()[0]
          : null;
      if (!track) return null;
      return {
        label: track.label || this.activeMicInfo?.label || 'unknown',
        readyState: track.readyState,
        muted: Boolean(track.muted),
        enabled: Boolean(track.enabled)
      };
    } catch (_) {
      return null;
    }
  }

  _isDegradedCellularSnapshot(net = getNetworkSnapshot()) {
    if (!net || net.online === false) return true;
    if (net.eff === '3g' || net.eff === '2g' || net.eff === 'slow-2g') return true;
    if (typeof net.rttMs === 'number' && net.rttMs >= 350) return true;
    if (typeof net.dlMbps === 'number' && net.dlMbps > 0 && net.dlMbps < 0.9) return true;
    return false;
  }

  _startPacedPcmReplayOnSocket(ws, replayChunks, { isInPlace = false, micStats = null } = {}) {
    if (!ws || ws.readyState !== WebSocket.OPEN || !Array.isArray(replayChunks) || !replayChunks.length) {
      return false;
    }
    if (!isInPlace) {
      this.utteranceReplayAttempts += 1;
    }
    this.isPhase1InitialTurn = false;
    this.tutorTurnActive = false;
    this.listeningForUser = false;
    this.serverAckedCurrentUserTurn = false;
    this.replayInFlight = true;
    this.replayStartedPerfMs = performance.now();
    this.sentAudioChunksInTurn = 0;
    this.turnCommitPerfMs = performance.now();

    debugLogger.log(
      'warn',
      isInPlace ? 'in_place_ws_replay' : 'utterance_audio_replayed',
      `Replaying ${replayChunks.length} buffered 16kHz PCM chunks (${(
        replayChunks.length *
        (PCM_CHUNK_MS / 1000)
      ).toFixed(1)}s) on ${isInPlace ? 'still-open' : 'fresh'} socket`,
      {
        chunks: replayChunks.length,
        isInPlace,
        replayAttempt: this.utteranceReplayAttempts,
        net: getNetworkSnapshot()
      }
    );

    this._emitState('connecting', 'Processing your Mandarin...');

    const alreadyHasQuietHeader =
      replayChunks.length >= 6 &&
      replayChunks.slice(0, 6).every((c) => c === ZERO_PCM16_FRAME_BASE64);
    if (!alreadyHasQuietHeader) {
      for (let z = 0; z < 8; z++) {
        this._sendRawAudioChunkOnSocket(ws, ZERO_PCM16_FRAME_BASE64);
      }
    }

    const finishReplayStream = () => {
      if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
      for (let z = 0; z < 12; z++) {
        this._sendRawAudioChunkOnSocket(ws, ZERO_PCM16_FRAME_BASE64);
      }
      this._flushAudioStreamEnd(ws);
      const replayNet = getNetworkSnapshot();
      const replayRtt = typeof replayNet?.rttMs === 'number' ? replayNet.rttMs : 0;
      const baseWaitMs = isInPlace ? 3800 : 4200;
      const replayWaitMs =
        replayRtt >= 250 ? Math.min(5800, baseWaitMs + Math.round(replayRtt * 3)) : baseWaitMs;
      this._armNoReplyTimer(
        replayWaitMs,
        isInPlace ? 'in_place_replay_no_reply' : 'replay_no_reply',
        micStats || this.lastCommittedMicStats
      );
    };

    let idx = 0;
    const sendNextBatch = () => {
      this.replayPacerTimer = null;
      if (!this.isActive || this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
      const end = Math.min(replayChunks.length, idx + 8);
      for (; idx < end; idx++) {
        this._sendRawAudioChunkOnSocket(ws, replayChunks[idx]);
      }
      if (idx < replayChunks.length) {
        this.replayPacerTimer = setTimeout(sendNextBatch, 35);
      } else {
        finishReplayStream();
      }
    };
    sendNextBatch();
    return true;
  }

  _recoverStalledTurnOnFreshSocket(triggerReason = 'no_reply_auto_continue', micStats = null) {
    if (
      !this.isActive ||
      this.wordTerminalActionLocked ||
      this.pendingActionAfterPlayback ||
      this.isReconnecting
    ) {
      return false;
    }
    this._clearTurnTimers();
    this.replayInFlight = false;
    this.pendingManualForceOnConnect = false;
    this._commitPendingUserTranscriptToTurns();
    this._pruneBlankTurns();

    const stats = micStats || this.lastCommittedMicStats || this._buildTurnMicTelemetry();
    const netNow = getNetworkSnapshot();
    const isDegradedNet = this._isDegradedCellularSnapshot(netNow);
    const openWsUsable =
      triggerReason !== 'zombie_uplink_stalled' &&
      Boolean(this.ws && this.ws.readyState === WebSocket.OPEN && this.wsSetupCompleted) &&
      (this.ws.bufferedAmount || 0) === 0;
    const modelSupportsLiveTextAfterAudio = !String(this.activeModelId || '').includes('2.5');

    const lastIdx = this.wordTurns.length - 1;
    const committedTurn =
      this.activeUserTurnIndex >= 0 &&
      this.wordTurns[this.activeUserTurnIndex] &&
      this.wordTurns[this.activeUserTurnIndex].role === 'user' &&
      this.wordTurns[this.activeUserTurnIndex].text.trim()
        ? this.wordTurns[this.activeUserTurnIndex]
        : lastIdx >= 0 &&
          this.wordTurns[lastIdx].role === 'user' &&
          this.wordTurns[lastIdx].text.trim()
        ? this.wordTurns[lastIdx]
        : null;

    if (committedTurn && committedTurn.text.trim() && this.currentWord && this.lastLiveConfig) {
      this.lastCommittedPcmChunks = null;
      this.pendingCommittedReplayChunks = null;
      this.consecutiveWedgedRefreshes = 0;

      // On degraded 3G/cellular where opening a brand-new TCP/TLS handshake risks timing out,
      // nudge the already-open Live socket once before tearing it down!
      if (
        isDegradedNet &&
        openWsUsable &&
        modelSupportsLiveTextAfterAudio &&
        !this.inPlaceSocketReplayAttempted
      ) {
        this.inPlaceSocketReplayAttempted = true;
        this.listeningForUser = false;
        this.tutorTurnActive = false;
        this.serverAckedCurrentUserTurn = false;
        this.turnCommitPerfMs = performance.now();
        debugLogger.log(
          'warn',
          'stalled_turn_socket_continue',
          `Nudging already-open socket on degraded cellular before reconnecting (${triggerReason})`,
          {
            triggerReason,
            inPlaceOpenWs: true,
            userText: committedTurn.text,
            net: netNow
          }
        );
        this._emitState('connecting', 'Tutor responding...');
        const nudgePrompt = `我剛才說的是：「${committedTurn.text}」。請不要重新唸英文題目，直接根據目前的練習進度簡短回應我！`;
        this._sendPromptTurn(this.ws, this.activeModelId, nudgePrompt, 'inplace_degraded_continue', {
          lastUserText: committedTurn.text
        });
        this._armNoReplyTimer(4200, 'inplace_continue_timeout', stats);
        return true;
      }

      debugLogger.log(
        'warn',
        'stalled_turn_socket_continue',
        `Advancing stalled user turn on clean same-model socket (${triggerReason})`,
        {
          triggerReason,
          userText: committedTurn.text,
          micStats: stats,
          net: netNow
        }
      );

      this.listeningForUser = false;
      this.tutorTurnActive = true;
      this.isReconnecting = true;
      this._closeRawSocketOnly();
      this._emitState('connecting', 'Tutor responding...');

      this._openSocketWithFallbacks(this.currentWord, this.lastLiveConfig, true, 0)
        .then(() => {
          this.isReconnecting = false;
        })
        .catch((err) => {
          this.isReconnecting = false;
          debugLogger.log('error', 'stalled_turn_continue_failed', err.message || String(err));
          this._attemptAutoReconnect(1006, triggerReason);
        });
      return true;
    }

    const isManualDoneTrigger = String(triggerReason || '').startsWith('manual_done');
    // Fast path for brief, low-energy non-speech HFP impulses (e.g. 400ms bump/cough with low avg RMS):
    // skip the multi-second REST WAV upload and immediately resume listening!
    const isBriefLowEnergyTransient =
      !isManualDoneTrigger &&
      triggerReason !== 'zombie_uplink_stalled' &&
      triggerReason !== 'in_place_replay_no_reply' &&
      this.audioRoutingMode !== 'car_a2dp' &&
      this.lastCommittedVoicedMs <= 450 &&
      stats &&
      stats.rawAvgRms < 0.015;

    if (isBriefLowEnergyTransient) {
      this.lastCommittedPcmChunks = null;
      this.pendingCommittedReplayChunks = null;
      this.utteranceReplayAttempts = 0;
      debugLogger.log(
        'info',
        'brief_transient_fast_relisten',
        `Skipped REST ASR for brief low-energy impulse (${this.lastCommittedVoicedMs}ms, avgRms=${stats.rawAvgRms}); resuming listening`,
        { triggerReason, voicedMs: this.lastCommittedVoicedMs, micStats: stats }
      );
      this.playChime('relisten');
      this._beginListeningTurn(null, true);
      return true;
    }

    // If an in-place open-socket replay already timed out (`in_place_replay_no_reply`),
    // skip re-running REST ASR and immediately replay `lastCommittedPcmChunks` on a fresh socket!
    if (
      triggerReason === 'in_place_replay_no_reply' &&
      Array.isArray(this.lastCommittedPcmChunks) &&
      this.lastCommittedPcmChunks.length >= 8 &&
      this.utteranceReplayAttempts < 1 &&
      this.currentWord &&
      this.lastLiveConfig
    ) {
      const savedChunks = this.lastCommittedPcmChunks;
      this.lastCommittedPcmChunks = null;
      const rotationOffset =
        this.consecutiveWedgedRefreshes >= 2 ? (this.consecutiveWedgedRefreshes - 1) % 2 : 0;
      this.isReconnecting = true;
      this._closeRawSocketOnly();
      this.pendingCommittedReplayChunks = savedChunks;
      this._emitState('connecting', 'Reconnecting & resending speech...');
      this._openSocketWithFallbacks(
        this.currentWord,
        this.lastLiveConfig,
        this.wordTurns.length > 0,
        rotationOffset
      )
        .then(() => {
          this.isReconnecting = false;
        })
        .catch((err) => {
          this.isReconnecting = false;
          this._attemptAutoReconnect(1006, triggerReason);
        });
      return true;
    }

    const canReplaySavedAudio =
      Array.isArray(this.lastCommittedPcmChunks) &&
      this.lastCommittedPcmChunks.length >= 8 &&
      this.utteranceReplayAttempts < 1 &&
      triggerReason !== 'replay_no_reply' &&
      (triggerReason === 'zombie_uplink_stalled' ||
        isManualDoneTrigger ||
        Boolean(stats && stats.rawMaxRms >= 0.055 && this.lastCommittedVoicedMs >= 300));

    if (canReplaySavedAudio && this.currentWord && this.lastLiveConfig) {
      const savedChunks = this.lastCommittedPcmChunks;
      this.lastCommittedPcmChunks = null;
      this.consecutiveWedgedRefreshes += 1;
      // Alternate cleanly between primary (0) and secondary (1) after 2+ wedged refreshes so we never get stuck on one model
      const rotationOffset =
        this.consecutiveWedgedRefreshes >= 2 ? (this.consecutiveWedgedRefreshes - 1) % 2 : 0;
      const micTrack = stats && stats.rawMaxRms < 0.05 ? this._getMicTrackSnapshot() : null;

      debugLogger.log(
        'warn',
        'wedged_asr_socket_refresh',
        `Audible speech produced 0 ASR text (${triggerReason}); racing REST ASR for ${savedChunks.length} buffered chunks`,
        {
          triggerReason,
          replayChunks: savedChunks.length,
          rotationOffset,
          voicedMs: this.lastCommittedVoicedMs,
          micStats: stats,
          ...(micTrack ? { micTrack } : {}),
          net: netNow
        }
      );

      this.listeningForUser = false;
      this._cancelInFlightRestAsr('starting_new_rest_asr');
      const restSeq = this._restAsrSeq;
      const restCtrl = new AbortController();
      this._restAsrAbortController = restCtrl;

      // Keep the Live WebSocket open while REST races it (only tear down immediately on confirmed zombie TCP uplink)
      if (triggerReason === 'zombie_uplink_stalled') {
        this._closeRawSocketOnly();
      }
      this._emitState('connecting', 'Processing your Mandarin...');

      // Race fast deterministic REST WAV transcription against the still-open Live WebSocket;
      // if Live replies first, `_markTutorTurnStartedFromServer` aborts `restCtrl` with zero stall!
      this._transcribeBufferedPcmWithRest(savedChunks, restCtrl.signal)
        .then((restRes) => {
          if (this._restAsrAbortController === restCtrl) {
            this._restAsrAbortController = null;
          }
          if (
            restSeq !== this._restAsrSeq ||
            (restRes && restRes.aborted) ||
            this.serverAckedCurrentUserTurn ||
            this.tutorTurnActive ||
            !this.isActive ||
            this.wordTerminalActionLocked ||
            this.pendingActionAfterPlayback
          ) {
            return null;
          }
          if (restRes && restRes.ok && restRes.transcript) {
            this.consecutiveWedgedRefreshes = 0;
            this.utteranceReplayAttempts = 0;
            this.pendingCommittedReplayChunks = null;
            const fbRestTrigger = detectVoiceFeedbackTrigger(restRes.transcript);
            if (fbRestTrigger.matched) {
              this._closeRawSocketOnly();
              debugLogger.log(
                'info',
                'rest_asr_fallback_succeeded',
                `REST WAV ASR recovered voice feedback trigger via ${restRes.model} in ${restRes.elapsedMs}ms: ${restRes.transcript}`,
                {
                  chunks: savedChunks.length,
                  wavKB: restRes.wavKB,
                  elapsedMs: restRes.elapsedMs,
                  model: restRes.model
                }
              );
              this.startVoiceFeedbackFlow(fbRestTrigger.inlineFeedback, 'rest_asr');
              return null;
            }
            this.wordTurns.push({ role: 'user', text: restRes.transcript });
            this.onTranscript('user', restRes.transcript);
            this.onTranscript('turn_end', '');
            debugLogger.log(
              'info',
              'rest_asr_fallback_succeeded',
              `REST WAV ASR recovered speech via ${restRes.model} in ${restRes.elapsedMs}ms: ${restRes.transcript}`,
              {
                chunks: savedChunks.length,
                wavKB: restRes.wavKB,
                elapsedMs: restRes.elapsedMs,
                model: restRes.model
              }
            );
            const postRestNet = getNetworkSnapshot();
            if (
              this._isDegradedCellularSnapshot(postRestNet) &&
              this.ws &&
              this.ws.readyState === WebSocket.OPEN &&
              this.wsSetupCompleted &&
              (this.ws.bufferedAmount || 0) === 0 &&
              modelSupportsLiveTextAfterAudio &&
              !this.inPlaceSocketReplayAttempted
            ) {
              this.inPlaceSocketReplayAttempted = true;
              this.tutorTurnActive = false;
              this.serverAckedCurrentUserTurn = false;
              this.turnCommitPerfMs = performance.now();
              this._emitState('connecting', 'Tutor responding...');
              const nudgePrompt = `我剛才說的是：「${restRes.transcript}」。請不要重新唸英文題目，直接根據目前的練習進度簡短回應我！`;
              this._sendPromptTurn(this.ws, this.activeModelId, nudgePrompt, 'inplace_rest_continue', {
                lastUserText: restRes.transcript
              });
              this._armNoReplyTimer(4200, 'inplace_continue_timeout', stats);
              return null;
            }
            this.isReconnecting = true;
            this._closeRawSocketOnly();
            this.tutorTurnActive = true;
            this._emitState('connecting', 'Tutor responding...');
            return this._openSocketWithFallbacks(this.currentWord, this.lastLiveConfig, true, 0);
          }

          if (restRes && restRes.ok && !restRes.transcript) {
            this.pendingCommittedReplayChunks = null;
            this.utteranceReplayAttempts = 0;
            debugLogger.log(
              'warn',
              'rest_asr_fallback_no_speech',
              `REST WAV ASR confirmed no intelligible speech (${restRes.elapsedMs}ms); refreshing listening link`,
              {
                chunks: savedChunks.length,
                wavKB: restRes.wavKB,
                elapsedMs: restRes.elapsedMs,
                micStats: stats
              }
            );
            if (
              stats &&
              stats.frames >= 40 &&
              stats.rawMaxRms < 0.05 &&
              this.micStream &&
              !this._isDocumentHidden()
            ) {
              const trackSnap = this._getMicTrackSnapshot();
              debugLogger.log(
                'warn',
                'mic_signal_low_reacquire',
                `Mic signal dropped near-silent (maxRms=${stats.rawMaxRms}); re-acquiring mic hardware`,
                { micStats: stats, ...(trackSnap ? { micTrack: trackSnap } : {}) }
              );
              this.initAudioHardware(true).catch(() => {});
            }
            this.playChime('relisten');
            this._beginListeningTurn('Didn’t catch that — please say that again', true);
            if (this.ws && this.ws.readyState === WebSocket.OPEN && this.wsSetupCompleted) {
              return null;
            }
            this.isReconnecting = true;
            return this._openSocketWithFallbacks(
              this.currentWord,
              this.lastLiveConfig,
              this.wordTurns.length > 0,
              0
            );
          }

          const postFailNet = getNetworkSnapshot();
          const wsStillHealthyOpen =
            triggerReason !== 'zombie_uplink_stalled' &&
            Boolean(this.ws && this.ws.readyState === WebSocket.OPEN && this.wsSetupCompleted) &&
            (this.ws.bufferedAmount || 0) === 0;

          // CRITICAL DRIVING FIX: When REST WAV upload fails/times out on degraded 3G/cellular AND
          // our existing Live TCP/TLS WebSocket is STILL OPEN, do NOT destroy the working TCP tunnel!
          // Stream the paced PCM replay on the open socket first; if it doesn't reply in ~4s,
          // `in_place_replay_no_reply` cleanly falls back to opening a fresh socket.
          if (
            wsStillHealthyOpen &&
            !this.inPlaceSocketReplayAttempted &&
            this._isDegradedCellularSnapshot(postFailNet)
          ) {
            this.inPlaceSocketReplayAttempted = true;
            this.lastCommittedPcmChunks = savedChunks;
            debugLogger.log(
              'warn',
              'rest_asr_fallback_failed',
              `REST WAV ASR unavailable (${restRes?.error || 'unknown'}) on degraded cellular; replaying on still-open WebSocket first`,
              {
                chunks: savedChunks.length,
                inPlaceOpenWs: true,
                ...(restRes?.wavKB ? { wavKB: restRes.wavKB } : {}),
                ...(restRes?.elapsedMs ? { elapsedMs: restRes.elapsedMs } : {}),
                net: postFailNet
              }
            );
            this._startPacedPcmReplayOnSocket(this.ws, savedChunks, {
              isInPlace: true,
              micStats: stats
            });
            return null;
          }

          // REST unavailable / timed out -> close stalled socket and fall back to paced Case 2B WebSocket PCM replay
          debugLogger.log(
            'warn',
            'rest_asr_fallback_failed',
            `REST WAV ASR unavailable (${restRes?.error || 'unknown'}); falling back to paced WebSocket replay`,
            {
              chunks: savedChunks.length,
              ...(restRes?.wavKB ? { wavKB: restRes.wavKB } : {}),
              ...(restRes?.elapsedMs ? { elapsedMs: restRes.elapsedMs } : {}),
              net: postFailNet
            }
          );
          this.isReconnecting = true;
          this._closeRawSocketOnly();
          this.pendingCommittedReplayChunks = savedChunks;
          this._emitState('connecting', 'Resending your speech...');
          return this._openSocketWithFallbacks(
            this.currentWord,
            this.lastLiveConfig,
            this.wordTurns.length > 0,
            rotationOffset
          );
        })
        .then(() => {
          this.isReconnecting = false;
        })
        .catch((err) => {
          this.isReconnecting = false;
          debugLogger.log('error', 'wedged_asr_replay_failed', err.message || String(err));
          this._attemptAutoReconnect(1006, triggerReason);
        });
      return true;
    }

    const hadAudibleSpeechAttempt =
      isManualDoneTrigger ||
      triggerReason === 'replay_no_reply' ||
      Boolean(stats && stats.rawMaxRms >= 0.055 && this.lastCommittedVoicedMs >= 300);

    this.lastCommittedPcmChunks = null;
    this.pendingCommittedReplayChunks = null;
    this.utteranceReplayAttempts = 0;

    if (hadAudibleSpeechAttempt && this.currentWord && this.lastLiveConfig) {
      this.consecutiveWedgedRefreshes += 1;
      const rotationOffset =
        this.consecutiveWedgedRefreshes >= 2 ? (this.consecutiveWedgedRefreshes - 1) % 2 : 0;

      debugLogger.log(
        'warn',
        'wedged_asr_socket_refresh',
        `Speech still had 0 ASR text after replay (${triggerReason}); refreshing audio socket`,
        {
          triggerReason,
          rotationOffset,
          voicedMs: this.lastCommittedVoicedMs,
          micStats: stats,
          net: getNetworkSnapshot()
        }
      );
      if (
        stats &&
        stats.frames >= 40 &&
        stats.rawMaxRms < 0.05 &&
        this.micStream &&
        !this._isDocumentHidden()
      ) {
        const trackSnap = this._getMicTrackSnapshot();
        debugLogger.log(
          'warn',
          'mic_signal_low_reacquire',
          `Mic signal dropped near-silent (maxRms=${stats.rawMaxRms}); re-acquiring mic hardware`,
          { micStats: stats, ...(trackSnap ? { micTrack: trackSnap } : {}) }
        );
        this.initAudioHardware(true).catch(() => {});
      }
      this.playChime('relisten');
      this.isReconnecting = true;
      this._closeRawSocketOnly();
      // Keep local microphone capture active EVEN while the new socket connects so if the driver
      // immediately repeats their sentence, zero syllables are lost during handshake!
      this._beginListeningTurn('Refreshing link — please say that again', true);

      this._openSocketWithFallbacks(
        this.currentWord,
        this.lastLiveConfig,
        this.wordTurns.length > 0,
        rotationOffset
      )
        .then(() => {
          this.isReconnecting = false;
          if (this.listeningForUser && !this.userSpokeInTurn) {
            this._emitState('listening', 'Ready — please say that again');
          }
        })
        .catch((err) => {
          this.isReconnecting = false;
          debugLogger.log('error', 'wedged_asr_refresh_failed', err.message || String(err));
          this._attemptAutoReconnect(1006, triggerReason);
        });
      return true;
    }

    debugLogger.log(
      'info',
      'no_reply_timer_fired',
      `No speech transcribed (${triggerReason}); resuming listening immediately`,
      { micStats: stats }
    );
    this._beginListeningTurn(null, true);
    return true;
  }

  finishUserTurnNow(source = '') {
    if (!this.isActive || this.wordTerminalActionLocked || this.pendingActionAfterPlayback) {
      return false;
    }
    const suffix = source ? `_${source}` : '';

    if (this.listeningForUser) {
      this.playChime('ack');
      this.commitUserSpeechTurn(`manual_done${suffix}`);
      return true;
    }

    // Protect an active automatic PCM replay (`Case 2B`) from being prematurely aborted
    // if the user taps Done Speaking within the first 3.6 seconds while Gemini is still transcribing it!
    if (this.replayInFlight && performance.now() - this.replayStartedPerfMs < 3600) {
      this.playChime('ack');
      debugLogger.log(
        'info',
        'manual_done_during_replay',
        `User tapped Done (${source || 'ui'}) while audio replay is in flight; keeping replay active`,
        { replayElapsedMs: Math.round(performance.now() - this.replayStartedPerfMs) }
      );
      this._emitState('connecting', 'Processing your recorded speech...');
      return true;
    }

    if (this.isReconnecting) {
      this.playChime('ack');
      this.pendingManualForceOnConnect = true;
      debugLogger.log(
        'info',
        'manual_done_queued_reconnect',
        `Queued manual Done (${source || 'ui'}) while socket is reconnecting`
      );
      this._emitState('connecting', 'Sending as soon as connected...');
      return true;
    }

    if (!this.tutorTurnActive && !this.isTutorPlayingAudio()) {
      this.playChime('ack');
      return this._recoverStalledTurnOnFreshSocket(`manual_done_force${suffix}`);
    }

    debugLogger.log(
      'info',
      'manual_done_ignored',
      `Ignored Done tap (${source || 'ui'}) while tutor is ${this.isTutorPlayingAudio() ? 'speaking' : 'responding'}`
    );
    return false;
  }

  playChime(type = 'next') {
    if (!this.audioCtx) return;
    try {
      this.lastChimePerfMs = performance.now();
      const now = this.audioCtx.currentTime;
      const osc = this.audioCtx.createOscillator();
      const gain = this.audioCtx.createGain();
      osc.connect(gain);
      gain.connect(this.audioCtx.destination);

      if (type === 'start') {
        osc.frequency.setValueAtTime(523.25, now); // C5
        osc.frequency.setValueAtTime(659.25, now + 0.11); // E5
        gain.gain.setValueAtTime(0.12, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.28);
        osc.start(now);
        osc.stop(now + 0.29);
      } else if (type === 'ack') {
        osc.frequency.setValueAtTime(659.25, now); // E5 crisp confirmation tick
        gain.gain.setValueAtTime(0.07, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.085);
        osc.start(now);
        osc.stop(now + 0.09);
      } else if (type === 'complete') {
        osc.frequency.setValueAtTime(587.33, now); // D5
        osc.frequency.setValueAtTime(880.0, now + 0.12); // A5
        gain.gain.setValueAtTime(0.14, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.34);
        osc.start(now);
        osc.stop(now + 0.35);
      } else if (type === 'relisten') {
        osc.frequency.setValueAtTime(392.0, now); // G4
        osc.frequency.setValueAtTime(493.88, now + 0.09); // B4
        gain.gain.setValueAtTime(0.09, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.22);
        osc.start(now);
        osc.stop(now + 0.23);
      } else if (type === 'skip') {
        osc.frequency.setValueAtTime(440, now);
        osc.frequency.setValueAtTime(349.23, now + 0.1);
        gain.gain.setValueAtTime(0.10, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.25);
        osc.start(now);
        osc.stop(now + 0.26);
      } else if (type === 'offline') {
        osc.frequency.setValueAtTime(440.0, now); // A4 -> E4 gentle eyes-free weak-signal notice
        osc.frequency.setValueAtTime(329.63, now + 0.13);
        gain.gain.setValueAtTime(0.09, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.32);
        osc.start(now);
        osc.stop(now + 0.33);
      } else if (type === 'listen') {
        // Clear rising musical 5th (C5 -> G5) signaling "tutor finished — your turn to speak"
        osc.frequency.setValueAtTime(523.25, now);
        osc.frequency.setValueAtTime(783.99, now + 0.08);
        gain.gain.setValueAtTime(0.14, now);
        gain.gain.setValueAtTime(0.14, now + 0.09);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.21);
        osc.start(now);
        osc.stop(now + 0.22);
      } else if (type === 'sent') {
        // Crisp low-mid descending bloop (G4 -> E4) signaling "VAD detected end of speech"
        this.lastSentChimePerfMs = performance.now();
        osc.frequency.setValueAtTime(392.0, now);
        osc.frequency.setValueAtTime(329.63, now + 0.055);
        gain.gain.setValueAtTime(0.12, now);
        gain.gain.setValueAtTime(0.12, now + 0.06);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.14);
        osc.start(now);
        osc.stop(now + 0.15);
      }
    } catch (_) {}
  }

  /**
   * Opens a clean, dedicated Gemini Live WebSocket session scoped to a single vocabulary word.
   * Reuses a background pre-warmed socket for `word` if ready/connecting, removing TCP/TLS + setupComplete
   * latency from the critical word-to-word path!
   */
  async startWordSession(word, liveConfig = {}, wordNumberLabel = '') {
    const prewarmEntry = this._takeMatchingPrewarmedEntry(word, liveConfig);
    this.closeCurrentWordSocket();
    this.pendingActionAfterPlayback = null;
    this.wordTerminalActionLocked = false;
    this.usedHintInWord = false;
    this.isActive = true;
    this.intentionalClose = false;
    this.currentWord = word;
    this.lastLiveConfig = Object.assign({}, liveConfig);
    this.wordTurns = [];
    this.turnExpectation = 'translate';
    this.currentTurnUserTranscript = '';
    this.currentTurnInterimUserTranscript = '';
    this.currentTurnTutorTranscript = '';
    this.interruptedTutorPartialText = '';
    this.activeUserTurnIndex = -1;
    this.idlePreRollBuffer = [];
    this.pausePreRollBuffer = [];
    this.currentTurnPcmChunks = [];
    this.unsentLivePcmQueue = [];
    this.lastCommittedPcmChunks = null;
    this.pendingCommittedReplayChunks = null;
    this.utteranceReplayAttempts = 0;
    this.consecutiveWedgedRefreshes = 0;
    this.pendingCustomPromptOnConnect = null;
    this.replayInFlight = false;
    this.replayStartedPerfMs = 0;
    this.pendingManualForceOnConnect = false;
    this.commandAwaitingReply = false;
    this.lastCommittedVoicedMs = 0;
    this.lastCommittedMicStats = null;
    this.serverAckedCurrentUserTurn = false;
    this.turnInterimCount = 0;
    this.turnFirstAudioTtfaMs = null;
    this.sentAudioChunksInTurn = 0;
    this.turnAudioChunks = 0;
    this.turnAudioSec = 0;
    this.turnAudibleChunks = 0;
    this.turnAudibleSec = 0;
    this.turnPlaybackUnderruns = 0;
    this.turnInitBufferMs = null;
    this.turnMaxChunkGapMs = 0;
    this.lastAudioChunkPerfMs = 0;
    this.uplinkDrainExtensions = 0;
    this.inPlaceSocketReplayAttempted = false;
    this.isPhase1InitialTurn = true;
    this.phase1KickoffRetries = 0;
    this.silentTurnRetries = 0;
    this.lastTutorPromptRequestText = '';
    this.reconnectAttempts = 0;
    this.reconnectOutageStartPerfMs = null;
    this.consecutivePostOpenFailures = 0;
    this.standbyChimePlayed = false;
    this.isReconnecting = false;

    const label = wordNumberLabel
      ? `${wordNumberLabel} ${word.traditional}`
      : word.traditional;
    debugLogger.setContext({
      wordLabel: label,
      wordPrompt: word.english_prompt || '',
      phase: 1
    });
    debugLogger.log('info', 'word_session_start', `Starting word session: ${label}`, {
      id: word.id,
      english_prompt: word.english_prompt,
      mandarin_sentence: word.mandarin_sentence || word.sample_mandarin || '',
      ...(prewarmEntry ? { prewarmReady: Boolean(prewarmEntry.ready) } : {})
    });

    // Defensive mic-liveness check: if Android killed the mic track while paused/hidden,
    // restore it in parallel while the WebSocket connects so listening is never deaf!
    if (this.audioCtx) {
      const tracks = this.micStream ? this.micStream.getAudioTracks() : [];
      if (this.micReacquirePendingOnVisible || tracks.length === 0 || tracks.every((t) => t.readyState === 'ended')) {
        this.ensureMicrophoneLive('word_start_mic_check').catch(() => {});
      }
    }

    if (prewarmEntry) {
      const claimed = await this._activatePrewarmedEntry(prewarmEntry, word);
      if (claimed) {
        return;
      }
    }

    await this._openSocketWithFallbacks(word, this.lastLiveConfig, false, 0);
  }

  /**
   * Manually reconnects the active word session without losing conversation progress.
   * Deduplicates concurrent calls within 4s so `visibilitychange` + tap never abort an in-flight 3G TLS handshake.
   */
  async reconnectCurrentWord() {
    if (!this.currentWord || !this.lastLiveConfig) return;
    const nowPerf = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (this._manualReconnectPromise && nowPerf - this._lastManualReconnectPerfMs < 4000) {
      return this._manualReconnectPromise;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      this.pendingReconnectArgs = null;
    }
    this._capturePreDisconnectState();
    this._closeRawSocketOnly();
    this.isActive = true;
    this.intentionalClose = false;
    this.wordTerminalActionLocked = false;
    this.reconnectAttempts = 0;
    this.consecutivePostOpenFailures = 0;
    this.standbyChimePlayed = false;
    this.isReconnecting = true;
    this._lastManualReconnectPerfMs = nowPerf;
    debugLogger.log('info', 'manual_reconnect', 'User triggered manual reconnect for current word', {
      wordTurnsCount: this.wordTurns.length,
      interruptedTutorPartialText: this.interruptedTutorPartialText,
      net: getNetworkSnapshot()
    });

    const runPromise = this._openSocketWithFallbacks(
      this.currentWord,
      this.lastLiveConfig,
      this.wordTurns.length > 0,
      0
    )
      .then(() => {
        this.isReconnecting = false;
      })
      .catch((err) => {
        this.isReconnecting = false;
        this._attemptAutoReconnect(1006, 'manual_reconnect_retry');
        throw err;
      })
      .finally(() => {
        if (this._manualReconnectPromise === runPromise) {
          this._manualReconnectPromise = null;
        }
      });

    this._manualReconnectPromise = runPromise;
    return runPromise;
  }

  _pruneBlankTurns() {
    if (!Array.isArray(this.wordTurns) || this.wordTurns.length === 0) return;
    this.wordTurns = this.wordTurns.filter((t) => t && String(t.text || '').trim());
    if (this.activeUserTurnIndex >= this.wordTurns.length) {
      this.activeUserTurnIndex = -1;
    }
  }

  _commitPendingUserTranscriptToTurns() {
    const pendingUser = this._getCombinedLiveUserTranscript();
    if (pendingUser && pendingUser.trim()) {
      if (
        this.activeUserTurnIndex >= 0 &&
        this.wordTurns[this.activeUserTurnIndex] &&
        this.wordTurns[this.activeUserTurnIndex].role === 'user'
      ) {
        this.wordTurns[this.activeUserTurnIndex].text += pendingUser;
      } else {
        this.wordTurns.push({ role: 'user', text: pendingUser });
        this.activeUserTurnIndex = this.wordTurns.length - 1;
      }
    }
    this.currentTurnUserTranscript = '';
    this.currentTurnInterimUserTranscript = '';
  }

  _appendLateUserTranscriptToTurns(text) {
    if (!text) return;
    if (
      this.activeUserTurnIndex >= 0 &&
      this.wordTurns[this.activeUserTurnIndex] &&
      this.wordTurns[this.activeUserTurnIndex].role === 'user'
    ) {
      if (text.trim() || this.wordTurns[this.activeUserTurnIndex].text.trim()) {
        this.wordTurns[this.activeUserTurnIndex].text += text;
      }
      return;
    }
    // Never create a brand-new blank/whitespace-only user turn (`"U: "`)!
    if (!text.trim()) return;

    const lastIdx = this.wordTurns.length - 1;
    if (lastIdx >= 0 && this.wordTurns[lastIdx].role === 'tutor' && !this.tutorTurnActive) {
      // Tutor turn already committed right before trailing user ASR arrived -> splice chronologically before tutor turn!
      this.wordTurns.splice(lastIdx, 0, { role: 'user', text });
      this.activeUserTurnIndex = lastIdx;
    } else {
      this.wordTurns.push({ role: 'user', text });
      this.activeUserTurnIndex = this.wordTurns.length - 1;
    }
  }

  _commitCompletedTutorTranscriptToTurns() {
    const completedTutor = this.currentTurnTutorTranscript.trim();
    if (completedTutor) {
      const last = this.wordTurns[this.wordTurns.length - 1];
      if (!last || last.role !== 'tutor' || last.text !== completedTutor) {
        this.wordTurns.push({ role: 'tutor', text: completedTutor });
      }
      this.currentTurnTutorTranscript = '';
    }
    this.interruptedTutorPartialText = '';
  }

  /**
   * Distinguishes between a COMPLETED tutor turn (`turnComplete` already arrived) vs. an
   * INTERRUPTED mid-sentence tutor turn (`tutorTurnActive === true` when the socket dropped!),
   * AND preserves any uncommitted/un-transcribed local user PCM speech for automatic replay!
   */
  _capturePreDisconnectState() {
    if (
      this.listeningForUser &&
      this.userSpokeInTurn &&
      Array.isArray(this.currentTurnPcmChunks) &&
      this.currentTurnPcmChunks.length > 0
    ) {
      // Socket dropped while the driver is STILL mid-sentence!
      // Do NOT commit a truncated half-sentence (`我考試`) to `wordTurns` — instead re-queue the
      // ENTIRE utterance (`currentTurnPcmChunks` from the 500ms pre-roll onward) into `unsentLivePcmQueue`
      // so the reconnected socket hears 100% of the sentence from syllable #1!
      if (this.currentTurnUserTranscript.trim()) {
        this.onTranscript('discard_last_user', '');
      }
      this.currentTurnUserTranscript = '';
      this.currentTurnInterimUserTranscript = '';
      this.unsentLivePcmQueue = this.currentTurnPcmChunks.slice();
    } else {
      this._commitPendingUserTranscriptToTurns();
    }

    this._pruneBlankTurns();
    const partialTutor = this.currentTurnTutorTranscript.trim();
    if (partialTutor) {
      this.interruptedTutorPartialText = partialTutor;
      this.currentTurnTutorTranscript = '';
    }

    const lastTurn = this.wordTurns.length > 0 ? this.wordTurns[this.wordTurns.length - 1] : null;
    if (
      !this.tutorTurnActive &&
      !this.interruptedTutorPartialText &&
      !this.listeningForUser &&
      (!lastTurn || lastTurn.role !== 'user') &&
      Array.isArray(this.lastCommittedPcmChunks) &&
      this.lastCommittedPcmChunks.length >= 4 &&
      this.utteranceReplayAttempts < 1
    ) {
      this.pendingCommittedReplayChunks = this.lastCommittedPcmChunks;
      this.lastCommittedPcmChunks = null;
    }
  }

  async _attemptAutoReconnect(closeCode, closeReason = '') {
    if (
      !this.isActive ||
      this.intentionalClose ||
      this.wordTerminalActionLocked ||
      this.pendingActionAfterPlayback ||
      this.isReconnecting
    ) {
      return;
    }
    if (!this.currentWord || !this.lastLiveConfig) {
      this._emitState('disconnected', `Connection closed (${closeCode})`);
      return;
    }

    // Free any background pre-warmed socket so it doesn't compete with active recovery on weak cellular
    if (this.prewarmed) {
      this.discardPrewarmedSocket('active_reconnecting');
    }
    this._capturePreDisconnectState();

    // Check if the partial tutor utterance right before disconnect ALREADY contained the terminal sign-off!
    if (this.interruptedTutorPartialText) {
      const partialCue = detectSpokenTerminalCue(this.interruptedTutorPartialText);
      if (partialCue) {
        this.wordTurns.push({ role: 'tutor', text: this.interruptedTutorPartialText });
        this.interruptedTutorPartialText = '';
        this._executeTerminalCue(partialCue, 'partial_before_disconnect');
        return;
      }
    }

    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      debugLogger.log(
        'error',
        'auto_reconnect_exhausted',
        `Exhausted ${this.maxReconnectAttempts} auto-reconnect attempts (last code=${closeCode}, reason="${closeReason}")`
      );
      this._emitState('disconnected', `Connection lost (${closeCode}) — Tap Orb to retry`);
      return;
    }

    if (this.reconnectOutageStartPerfMs === null) {
      this.reconnectOutageStartPerfMs = performance.now();
    }

    this.isReconnecting = true;
    this.reconnectAttempts += 1;
    const isStandbyPhase = this.reconnectAttempts > this.maxFastReconnectAttempts;
    const fastBackoffTable = [800, 1800, 3200, 5000, 7500];
    const delayMs = isStandbyPhase
      ? 12000
      : fastBackoffTable[Math.min(fastBackoffTable.length - 1, this.reconnectAttempts - 1)];

    if (isStandbyPhase && !this.standbyChimePlayed) {
      this.standbyChimePlayed = true;
      this.playChime('offline');
      debugLogger.log(
        'warn',
        'dead_zone_standby',
        'Weak cellular signal — entering Dead-Zone Standby (polling every 12s or waking on signal recovery)',
        {
          attempt: this.reconnectAttempts,
          closeCode,
          closeReason,
          net: getNetworkSnapshot()
        }
      );
    }

    // Rotate to the next Live model candidate if a model crashed mid-word (`1007/1008/1011`)
    // OR failed `bidi_setup` twice in a row AFTER TCP/TLS already opened!
    const shouldRotateModel =
      closeCode === 1007 ||
      closeCode === 1008 ||
      closeCode === 1011 ||
      this.consecutivePostOpenFailures >= 2;
    const modelRotationOffset = shouldRotateModel ? this.reconnectAttempts : 0;

    debugLogger.log(
      'warn',
      'auto_reconnect_scheduled',
      isStandbyPhase
        ? `Dead-zone standby retry #${this.reconnectAttempts} in ${delayMs}ms`
        : `Scheduling reconnect ${this.reconnectAttempts}/${this.maxFastReconnectAttempts} in ${delayMs}ms`,
      {
        attempt: this.reconnectAttempts,
        standby: isStandbyPhase,
        closeCode,
        closeReason,
        modelRotationOffset,
        wordTurnsCount: this.wordTurns.length,
        interruptedTutorPartialText: this.interruptedTutorPartialText || null
      }
    );

    this._emitState(
      'connecting',
      isStandbyPhase
        ? 'Weak signal — auto-retrying... (tap to pause)'
        : `Reconnecting voice (${this.reconnectAttempts}/${this.maxFastReconnectAttempts})...`
    );

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
    }

    this.pendingReconnectArgs = { closeCode, closeReason, modelRotationOffset };
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.pendingReconnectArgs = null;
      this._executeScheduledReconnect(closeCode, closeReason, modelRotationOffset);
    }, delayMs);
  }

  async _executeScheduledReconnect(closeCode, closeReason, modelRotationOffset) {
    if (
      !this.isActive ||
      this.intentionalClose ||
      this.wordTerminalActionLocked ||
      this.pendingActionAfterPlayback
    ) {
      this.isReconnecting = false;
      return;
    }
    try {
      await this._openSocketWithFallbacks(
        this.currentWord,
        this.lastLiveConfig,
        this.wordTurns.length > 0,
        modelRotationOffset
      );
      this.isReconnecting = false;
    } catch (err) {
      this.isReconnecting = false;
      if (err && !err.isTransportConnectTimeout) {
        this.consecutivePostOpenFailures += 1;
      } else {
        this.consecutivePostOpenFailures = 0;
      }
      if (!err?.loggedSetupTimeout && !err?.loggedSetupClose) {
        debugLogger.log('warn', 'auto_reconnect_failed', err?.message || String(err));
      }
      this._attemptAutoReconnect(closeCode, closeReason);
    }
  }

  _getCandidateModels(liveConfig = {}, rotationOffset = 0) {
    const preferred =
      liveConfig.preferredLiveModel && liveConfig.preferredLiveModel !== 'auto'
        ? liveConfig.preferredLiveModel
        : null;

    const rawCandidates = [
      preferred,
      'models/gemini-2.5-flash-native-audio-preview-12-2025',
      'models/gemini-4-live',
      'models/gemini-3.1-flash-live-preview',
      'models/gemini-3.8-live',
      'models/gemini-2.5-flash-native-audio-latest',
      liveConfig.liveModel,
      liveConfig.fallbackLiveModel
    ].filter((m, idx, arr) => m && arr.indexOf(m) === idx);

    return rotationOffset > 0 && rawCandidates.length > 1
      ? [
          ...rawCandidates.slice(rotationOffset % rawCandidates.length),
          ...rawCandidates.slice(0, rotationOffset % rawCandidates.length)
        ]
      : rawCandidates;
  }

  _buildSetupPayload(word, modelId, voiceName, useExtendedConfig = true, priorTurns = []) {
    const effectiveVoiceName = resolveVoiceNameForModel(voiceName, modelId);
    const generationConfig = {
      responseModalities: ['AUDIO'],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: {
            voiceName: effectiveVoiceName
          }
        }
      }
    };

    if (useExtendedConfig && modelId.includes('2.5')) {
      generationConfig.thinkingConfig = {
        thinkingBudget: 0
      };
    }

    // Pure Speech-to-Speech setup: NO `tools` array!
    // Prevents 100% of Live API `1011 Internal error occurred` and `1007` tool-call crashes.
    const setupObj = {
      model: modelId,
      generationConfig,
      systemInstruction: {
        parts: [{ text: buildWordSystemInstruction(word, priorTurns) }]
      },
      inputAudioTranscription: {},
      outputAudioTranscription: {}
    };

    if (useExtendedConfig) {
      setupObj.realtimeInputConfig = {
        automaticActivityDetection: {
          prefixPaddingMs: 300,
          endOfSpeechSensitivity: 'END_SENSITIVITY_LOW',
          silenceDurationMs: 2000
        }
      };
      setupObj.contextWindowCompression = {
        slidingWindow: {}
      };
    }

    return setupObj;
  }

  /**
   * Cleanly closes and discards any standby pre-warmed WebSocket.
   */
  discardPrewarmedSocket(reason = 'discard') {
    const entry = this.prewarmed;
    if (!entry) return;
    this.prewarmed = null;
    entry.discarded = true;
    if (entry.timeoutId) {
      clearTimeout(entry.timeoutId);
      entry.timeoutId = null;
    }
    if (entry.ws) {
      try {
        entry.ws.onopen = null;
        entry.ws.onmessage = null;
        entry.ws.onerror = null;
        entry.ws.onclose = null;
        if (
          entry.ws.readyState === WebSocket.OPEN ||
          entry.ws.readyState === WebSocket.CONNECTING
        ) {
          entry.ws.close();
        }
      } catch (_) {}
      entry.ws = null;
    }
    if (entry.resolveReady) {
      entry.resolveReady(false);
      entry.resolveReady = null;
    }
    if (reason && reason !== 'replace' && reason !== 'claimed') {
      debugLogger.log('ws', 'ws_prewarm_discarded', `Discarded standby socket (${reason})`, {
        wordId: entry.wordId,
        wasReady: Boolean(entry.ready),
        reason
      });
    }
  }

  /**
   * Opens and completes `setupComplete` on a standby WebSocket for the upcoming word in the background
   * while the user is finishing Phase 2/3 of the current word. Never affects the active session on error.
   */
  prewarmNextWord(nextWord, liveConfig = {}) {
    if (
      !this.isActive ||
      !nextWord ||
      !nextWord.id ||
      this.feedbackMode ||
      this.isReconnecting ||
      this.reconnectTimer ||
      (this.currentWord && this.currentWord.id === nextWord.id)
    ) {
      return;
    }
    const cfg = liveConfig && liveConfig.apiKey ? liveConfig : this.lastLiveConfig;
    const apiKey = cfg && cfg.apiKey ? String(cfg.apiKey).trim() : '';
    if (!apiKey || typeof WebSocket === 'undefined') return;
    if (this._isDegradedCellularSnapshot(getNetworkSnapshot())) return;

    const voiceName = cfg.voiceName || 'Aoede';
    const candidates = this._getCandidateModels(cfg, 0);
    if (!candidates.length) return;
    const modelId = candidates[0].startsWith('models/') ? candidates[0] : `models/${candidates[0]}`;

    // Already pre-warming or ready for this exact word & model/voice
    if (
      this.prewarmed &&
      this.prewarmed.wordId === nextWord.id &&
      this.prewarmed.modelId === modelId &&
      this.prewarmed.voiceName === voiceName &&
      this.prewarmed.ws &&
      (this.prewarmed.ws.readyState === WebSocket.OPEN ||
        this.prewarmed.ws.readyState === WebSocket.CONNECTING) &&
      Date.now() - this.prewarmed.createdAt < 40000
    ) {
      return;
    }

    this.discardPrewarmedSocket('replace');

    const connectStartMs = performance.now();
    let wsOpenMs = null;
    let resolveReady = null;
    const readyPromise = new Promise((res) => {
      resolveReady = res;
    });

    const entry = {
      wordId: nextWord.id,
      word: nextWord,
      modelId,
      voiceName,
      ws: null,
      ready: false,
      discarded: false,
      setupMs: null,
      openMs: null,
      createdAt: Date.now(),
      timeoutId: null,
      readyPromise,
      resolveReady
    };

    try {
      const ws = new WebSocket(`${LIVE_WS_ENDPOINT}?key=${encodeURIComponent(apiKey)}`);
      entry.ws = ws;
      this.prewarmed = entry;

      const finishFail = () => {
        if (entry.discarded) return;
        entry.discarded = true;
        if (entry.timeoutId) {
          clearTimeout(entry.timeoutId);
          entry.timeoutId = null;
        }
        if (this.prewarmed === entry) {
          this.prewarmed = null;
        }
        try {
          ws.onopen = null;
          ws.onmessage = null;
          ws.onerror = null;
          ws.onclose = null;
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.close();
          }
        } catch (_) {}
        if (entry.resolveReady) {
          entry.resolveReady(false);
          entry.resolveReady = null;
        }
      };

      entry.timeoutId = setTimeout(finishFail, 7500);

      ws.onopen = () => {
        if (entry.discarded) return;
        wsOpenMs = Math.round(performance.now() - connectStartMs);
        entry.openMs = wsOpenMs;
        try {
          const setupObj = this._buildSetupPayload(nextWord, modelId, voiceName, true, []);
          ws.send(JSON.stringify({ setup: setupObj }));
        } catch (_) {
          finishFail();
        }
      };

      ws.onmessage = async (event) => {
        if (entry.discarded) return;
        try {
          let rawText = event.data;
          if (rawText instanceof Blob) {
            rawText = await rawText.text();
          }
          const msg = JSON.parse(rawText);
          if (msg.setupComplete !== undefined) {
            if (entry.timeoutId) {
              clearTimeout(entry.timeoutId);
              entry.timeoutId = null;
            }
            entry.ready = true;
            entry.setupMs = Math.round(performance.now() - connectStartMs);
            debugLogger.log(
              'ws',
              'ws_prewarm_ready',
              `Pre-warmed next word "${nextWord.traditional}" in ${entry.setupMs}ms (open=${wsOpenMs ?? '?'}ms)`,
              {
                nextWord: nextWord.traditional,
                model: modelId.replace(/^models\//, ''),
                openMs: wsOpenMs,
                setupMs: entry.setupMs
              }
            );
            if (entry.resolveReady) {
              entry.resolveReady(true);
              entry.resolveReady = null;
            }
          }
        } catch (_) {}
      };

      ws.onerror = () => finishFail();
      ws.onclose = () => finishFail();
    } catch (_) {
      this.discardPrewarmedSocket('init_error');
    }
  }

  _takeMatchingPrewarmedEntry(word, liveConfig = {}) {
    const entry = this.prewarmed;
    if (!entry) return null;
    const voiceName = (liveConfig && liveConfig.voiceName) || 'Aoede';
    const candidates = this._getCandidateModels(liveConfig, 0);
    const expectedModel = candidates.length
      ? candidates[0].startsWith('models/')
        ? candidates[0]
        : `models/${candidates[0]}`
      : null;

    const isUsable =
      word &&
      !entry.discarded &&
      entry.wordId === word.id &&
      (!expectedModel || entry.modelId === expectedModel) &&
      entry.voiceName === voiceName &&
      entry.ws &&
      (entry.ws.readyState === WebSocket.OPEN || entry.ws.readyState === WebSocket.CONNECTING) &&
      Date.now() - entry.createdAt < 45000;

    if (!isUsable) {
      this.discardPrewarmedSocket('mismatch_or_stale');
      return null;
    }

    // Detach from `this.prewarmed` so `closeCurrentWordSocket()` does not tear it down
    this.prewarmed = null;
    return entry;
  }

  async _activatePrewarmedEntry(entry, word) {
    if (!entry || !entry.ws) return false;
    const claimStartMs = performance.now();

    if (!entry.ready) {
      this._emitState('connecting', `Connecting (${entry.modelId.replace('models/', '')})...`);
      const becameReady = await entry.readyPromise;
      if (!becameReady || !this.isActive || this.currentWord?.id !== word.id) {
        try {
          if (entry.ws) entry.ws.close();
        } catch (_) {}
        return false;
      }
    }

    const ws = entry.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN || !this.isActive || this.currentWord?.id !== word.id) {
      try {
        if (ws) ws.close();
      } catch (_) {}
      return false;
    }

    if (entry.timeoutId) {
      clearTimeout(entry.timeoutId);
      entry.timeoutId = null;
    }

    const modelId = entry.modelId;
    this.ws = ws;
    this.activeModelId = modelId;
    this.wsSetupCompleted = true;
    this.hasUnflushedAudio = false;
    this.hasSentRealtimeAudioOnSocket = false;
    this.turnFirstAudioTtfaMs = null;
    this.turnAudioChunks = 0;
    this.turnAudioSec = 0;
    this.turnAudibleChunks = 0;
    this.turnAudibleSec = 0;
    debugLogger.setContext({ model: modelId.replace(/^models\//, '') });

    ws.onmessage = async (event) => {
      try {
        let rawText = event.data;
        if (rawText instanceof Blob) {
          rawText = await rawText.text();
        }
        const msg = JSON.parse(rawText);
        this._handleServerMessage(msg);
      } catch (parseErr) {
        debugLogger.log('error', 'ws_frame_parse_error', parseErr.message || String(parseErr));
        console.error('Error parsing Live WebSocket frame:', parseErr);
      }
    };

    ws.onerror = () => {
      debugLogger.log('warn', 'ws_error_event', `WebSocket error event fired on ${modelId}`, {
        setupCompleted: true,
        openMs: entry.openMs,
        net: getNetworkSnapshot()
      });
    };

    ws.onclose = (ev) => {
      debugLogger.finalizeStreamingEntries();
      if (this.ws === ws) {
        this.ws = null;
      }
      if (this.wordTerminalActionLocked || this.intentionalClose || !this.isActive) {
        return;
      }
      const code = ev.code;
      const reason = ev.reason || '';
      const wasClean = Boolean(ev.wasClean);
      debugLogger.log(
        'error',
        'ws_close_unexpected',
        `Unexpected WebSocket close: code=${code}${reason ? `, reason="${reason}"` : ''}`,
        {
          code,
          reason,
          wasClean,
          tutorTurnActive: this.tutorTurnActive,
          listeningForUser: this.listeningForUser,
          ttfaMs: this.turnFirstAudioTtfaMs,
          turnAudioChunks: this.turnAudioChunks,
          wsBufferedBytes: ws.bufferedAmount || 0,
          partialTutorText: this.currentTurnTutorTranscript.trim() || null,
          net: getNetworkSnapshot()
        }
      );
      this._attemptAutoReconnect(code, reason);
    };

    const waitMs = Math.round(performance.now() - claimStartMs);
    debugLogger.log(
      'ws',
      'ws_prewarm_claimed',
      `Claimed pre-warmed socket in ${waitMs}ms (saved ~${entry.setupMs ?? '?'}ms setup)`,
      {
        waitMs,
        prewarmSetupMs: entry.setupMs,
        prewarmAgeMs: Date.now() - entry.createdAt
      }
    );

    this._kickoffPhase1OnReadySocket(ws, word, modelId, false);
    return true;
  }

  _kickoffPhase1OnReadySocket(ws, word, modelId, isReconnect = false) {
    // Avoid double-chiming if the `'complete'` or `'skip'` chime just played < 450ms ago
    const recentlyChimed = performance.now() - (this.lastChimePerfMs || 0) < 450;
    if (!isReconnect && this.phase1KickoffRetries === 0 && !recentlyChimed) {
      this.playChime('start');
    }
    this.isPhase1InitialTurn = true;
    this.tutorTurnActive = true;
    this.listeningForUser = false;
    this.turnAudioChunks = 0;
    this.turnAudibleSec = 0;
    this.currentTurnTutorTranscript = '';
    this.turnCommitPerfMs = performance.now();
    this._emitState('speaking', 'Tutor reading English prompt...');

    const kickoffText = `Please read ONLY this English sentence aloud clearly at a natural pace, and nothing else (do not add any Chinese instruction or translation):\n"${word.english_prompt}"`;
    this._sendPromptTurn(ws, modelId, kickoffText, 'phase1_kickoff');
    this._armPhase1KickoffWatchdog(ws, modelId);
  }

  async _openSocketWithFallbacks(word, liveConfig, isReconnect = false, rotationOffset = 0) {
    const apiKey = liveConfig.apiKey;
    if (!apiKey) {
      throw new Error('Missing Gemini API key.');
    }

    const candidateModels = this._getCandidateModels(liveConfig, rotationOffset);
    const voiceName = liveConfig.voiceName || 'Aoede';

    let lastErr = null;
    for (let i = 0; i < candidateModels.length; i++) {
      const modelId = candidateModels[i].startsWith('models/')
        ? candidateModels[i]
        : `models/${candidateModels[i]}`;
      try {
        await this._connectSingleModelSocket(word, apiKey, modelId, voiceName, true, isReconnect);
        return;
      } catch (errExt) {
        lastErr = errExt;
        // Only retry the same model with `useExtendedConfig = false` if the server explicitly rejected
        // the setup schema (`1007` / `1008`) — NOT when cellular timed out or dropped with `1006`!
        if (errExt && errExt.isSetupSchemaRejection) {
          try {
            await this._connectSingleModelSocket(word, apiKey, modelId, voiceName, false, isReconnect);
            return;
          } catch (errMin) {
            lastErr = errMin;
          }
        }
        // If TCP/TLS never even opened (`openMs === null`), the cellular link itself is in a dead zone
        // or tower handoff — do NOT waste 15+ seconds cycling through 3 more model names on the same host!
        if (
          (errExt && errExt.isTransportConnectTimeout) ||
          (typeof navigator !== 'undefined' && navigator.onLine === false)
        ) {
          if (!lastErr?.loggedSetupTimeout) {
            debugLogger.log(
              'warn',
              'transport_connect_abort_fallback',
              `TCP/TLS unreachable on ${modelId}; skipping other model candidates until network recovers`,
              { error: lastErr ? lastErr.message || String(lastErr) : 'unknown', net: getNetworkSnapshot() }
            );
          }
          break;
        }
        if (i + 1 < candidateModels.length) {
          debugLogger.log(
            'warn',
            'model_setup_fallback',
            `Model ${modelId} failed setup; trying next candidate`,
            { error: lastErr ? lastErr.message || String(lastErr) : 'unknown' }
          );
        }
      }
    }
    throw lastErr || new Error('Unable to establish Gemini Live WebSocket connection.');
  }

  /**
   * Model-aware text prompt sender:
   * - On Gemini 2.5 Native Audio BEFORE mic audio chunks have streamed on this socket, uses
   *   `clientContent` with `turnComplete: true` (giving 2.5 an explicit turn boundary under
   *   `TURN_INCLUDES_ONLY_ACTIVITY` and preventing cold-start 0-audio / cut-off turns).
   * - On Gemini 3.1 / 3.8 Live (or after realtimeInput audio has begun), uses `realtimeInput.text`.
   */
  _sendPromptTurn(ws, modelId, text, tag = 'prompt', extraLog = {}) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const targetModel = String(modelId || this.activeModelId || '');
    this.lastTutorPromptRequestText = text;
    const useClientContent = targetModel.includes('2.5') && !this.hasSentRealtimeAudioOnSocket;

    if (useClientContent) {
      if (tag !== 'phase1_kickoff') {
        debugLogger.log('ws', 'client_content_sent', `Sent clientContent (${tag})`, {
          tag,
          ...extraLog
        });
      }
      ws.send(
        JSON.stringify({
          clientContent: {
            turns: [{ role: 'user', parts: [{ text }] }],
            turnComplete: true
          }
        })
      );
    } else {
      if (tag !== 'phase1_kickoff') {
        debugLogger.log('ws', 'realtime_text_sent', `Sent realtimeInput.text (${tag})`, {
          tag,
          ...extraLog
        });
      }
      ws.send(
        JSON.stringify({
          realtimeInput: {
            text
          }
        })
      );
    }
  }

  _connectSingleModelSocket(word, apiKey, modelId, voiceName, useExtendedConfig = true, isReconnect = false) {
    return new Promise((resolve, reject) => {
      this._closeRawSocketOnly();
      let settled = false;
      let setupCompleted = false;
      this.wsSetupCompleted = false;
      let wsOpenMs = null;
      const connectStartMs = performance.now();
      this.hasUnflushedAudio = false;
      this.hasSentRealtimeAudioOnSocket = false;
      this.turnFirstAudioTtfaMs = null;
      this.turnAudioChunks = 0;
      this.turnAudioSec = 0;
      this.turnAudibleChunks = 0;
      this.turnAudibleSec = 0;
      this.turnPlaybackUnderruns = 0;
      this.turnInitBufferMs = null;
      this.turnMaxChunkGapMs = 0;
      this.lastAudioChunkPerfMs = 0;

      const wsUrl = `${LIVE_WS_ENDPOINT}?key=${encodeURIComponent(apiKey)}`;
      const ws = new WebSocket(wsUrl);
      this.ws = ws;
      this.activeModelId = modelId;
      debugLogger.setContext({ model: modelId.replace(/^models\//, '') });

      if (!isReconnect) {
        this._emitState('connecting', `Connecting (${modelId.replace('models/', '')})...`);
      }

      let localTimer = null;
      const clearSetupTimer = () => {
        if (localTimer) {
          clearTimeout(localTimer);
          if (this.wsSetupTimeout === localTimer) {
            this.wsSetupTimeout = null;
          }
          localTimer = null;
        }
      };

      const settleResolve = () => {
        if (settled) return;
        settled = true;
        clearSetupTimer();
        resolve();
      };

      const settleReject = (err) => {
        if (settled) return;
        settled = true;
        clearSetupTimer();
        reject(err);
      };

      const armSetupTimer = (budgetMs) => {
        clearSetupTimer();
        localTimer = setTimeout(() => {
          if (settled || setupCompleted) return;
          const stage = wsOpenMs === null ? 'tcp_tls' : 'bidi_setup';
          const elapsedMs = Math.round(performance.now() - connectStartMs);
          // Detach listeners BEFORE closing so self-aborted sockets never emit bogus ws_error_event / ws_close_during_setup
          try {
            ws.onopen = null;
            ws.onmessage = null;
            ws.onerror = null;
            ws.onclose = null;
            if (this.ws === ws) {
              this.ws = null;
            }
            ws.close();
          } catch (_) {}

          debugLogger.log(
            'warn',
            'ws_setup_timeout',
            `Timeout during ${stage} on ${modelId} (${elapsedMs}ms)`,
            {
              stage,
              elapsedMs,
              budgetMs,
              openMs: wsOpenMs,
              isReconnect,
              ...(this.reconnectAttempts > 0 ? { attempt: this.reconnectAttempts } : {}),
              net: getNetworkSnapshot()
            }
          );
          const timeoutErr = new Error(`Timeout waiting for ${stage} on ${modelId}`);
          timeoutErr.isTransportConnectTimeout = wsOpenMs === null;
          timeoutErr.loggedSetupTimeout = true;
          settleReject(timeoutErr);
        }, budgetMs);
        this.wsSetupTimeout = localTimer;
      };

      // Two-Stage Adaptive Timeout:
      // Stage A (`tcp_tls` before `ws.onopen`): snappy 3.8s on fast Wi-Fi, 5.5s on 4G, 9.0s on 3G / RTT>=450ms / retry>=2
      // Stage B (`bidi_setup` after `ws.onopen`): re-armed for 4.2–8.0s once TCP/TLS is established!
      const netSnapInit = getNetworkSnapshot();
      const rttInit = typeof netSnapInit?.rttMs === 'number' ? netSnapInit.rttMs : 0;
      const isSevereCell =
        netSnapInit?.online === false ||
        netSnapInit?.eff === '3g' ||
        netSnapInit?.eff === '2g' ||
        netSnapInit?.eff === 'slow-2g' ||
        rttInit >= 450 ||
        this.reconnectAttempts >= 2;
      const isModerateCell =
        rttInit >= 200 || netSnapInit?.type === 'cellular' || this.reconnectAttempts === 1;
      const tcpOpenBudgetMs = isSevereCell ? 9000 : isModerateCell ? 5500 : 3800;
      armSetupTimer(tcpOpenBudgetMs);

      ws.onopen = () => {
        if (settled || this.ws !== ws) return;
        wsOpenMs = Math.round(performance.now() - connectStartMs);
        const liveNet = getNetworkSnapshot();
        const liveRtt = typeof liveNet?.rttMs === 'number' ? liveNet.rttMs : rttInit;
        const bidiSetupBudgetMs = Math.max(4200, Math.min(8000, 3200 + Math.round(liveRtt * 5)));
        armSetupTimer(bidiSetupBudgetMs);

        this._pruneBlankTurns();
        const setupObj = this._buildSetupPayload(
          word,
          modelId,
          voiceName,
          useExtendedConfig,
          isReconnect ? this.wordTurns : []
        );
        try {
          ws.send(JSON.stringify({ setup: setupObj }));
        } catch (sendErr) {
          settleReject(sendErr);
        }
      };

      ws.onmessage = async (event) => {
        try {
          let rawText = event.data;
          if (rawText instanceof Blob) {
            rawText = await rawText.text();
          }
          const msg = JSON.parse(rawText);

          if (msg.setupComplete !== undefined) {
            if (settled) return;
            setupCompleted = true;
            this.wsSetupCompleted = true;
            clearSetupTimer();
            const setupLatencyMs = Math.round(performance.now() - connectStartMs);
            const prevReconnectAttempts = this.reconnectAttempts;
            const outageMs =
              this.reconnectOutageStartPerfMs !== null
                ? Math.round(performance.now() - this.reconnectOutageStartPerfMs)
                : null;
            this.reconnectAttempts = 0;
            this.reconnectOutageStartPerfMs = null;
            this.consecutivePostOpenFailures = 0;
            this.standbyChimePlayed = false;

            debugLogger.log(
              'ws',
              'ws_ready',
              `Socket ready in ${setupLatencyMs}ms (open=${wsOpenMs ?? '?'}ms)`,
              {
                openMs: wsOpenMs,
                setupMs: setupLatencyMs,
                isReconnect,
                ...(isReconnect ? { seededTurns: this.wordTurns.length } : {}),
                ...(!useExtendedConfig ? { minimalCfg: true } : {})
              }
            );

            if (prevReconnectAttempts > 0) {
              debugLogger.log(
                'info',
                'reconnect_succeeded',
                `Recovered voice connection after ${prevReconnectAttempts} attempt(s)${
                  outageMs !== null ? ` (${(outageMs / 1000).toFixed(1)}s outage)` : ''
                }`,
                {
                  attempts: prevReconnectAttempts,
                  ...(outageMs !== null ? { outageMs } : {}),
                  openMs: wsOpenMs,
                  setupMs: setupLatencyMs,
                  net: getNetworkSnapshot()
                }
              );
            }

            this._pruneBlankTurns();
            const lastTurn = this.wordTurns.length > 0 ? this.wordTurns[this.wordTurns.length - 1] : null;

            // Case 0: Explicit button action queued on a clean socket (Repeat Last Prompt / Hint)
            if (this.pendingCustomPromptOnConnect) {
              const custom = this.pendingCustomPromptOnConnect;
              this.pendingCustomPromptOnConnect = null;
              this.isPhase1InitialTurn = false;
              this.tutorTurnActive = true;
              this.listeningForUser = false;
              this.commandAwaitingReply = true;
              this.turnCommitPerfMs = performance.now();
              this._emitState('speaking', custom.statusText || 'Tutor speaking...');
              this._sendPromptTurn(ws, modelId, custom.text, custom.tag || 'custom_prompt', custom.extra || {});
              this._armCommandWatchdog(custom);
              settleResolve();
              return;
            }

            // Case 1: Reconnecting after the tutor crashed MID-SENTENCE before `turnComplete`!
            if (isReconnect && this.interruptedTutorPartialText) {
              const partial = this.interruptedTutorPartialText;
              this.interruptedTutorPartialText = '';
              this.isPhase1InitialTurn = false;
              this.tutorTurnActive = true;
              this.listeningForUser = false;
              this.turnCommitPerfMs = performance.now();
              this._emitState('speaking', 'Tutor finishing response...');
              const finishPrompt = `剛才語音連線在你講到「${partial}」時短暫重連。請不要重複前面講過的話，直接把最後一句簡短講完！（如果本題練習已經完成，請直接說出：「好，我們看下一題！」）`;
              this._sendPromptTurn(ws, modelId, finishPrompt, 'mid_sentence_recovery', {
                interruptedPartial: partial
              });
              settleResolve();
              return;
            }

            // Case 2A: Reconnecting after the user's Mandarin speech WAS already transcribed
            if (isReconnect && lastTurn && lastTurn.role === 'user' && lastTurn.text.trim()) {
              this.pendingCommittedReplayChunks = null;
              this.lastCommittedPcmChunks = null;
              this.isPhase1InitialTurn = false;
              this.tutorTurnActive = true;
              this.listeningForUser = false;
              this.turnCommitPerfMs = performance.now();
              this._emitState('speaking', 'Tutor responding...');
              const resumePrompt = `剛才語音連線短暫重連。我最後說的是：「${lastTurn.text}」。請不要重新唸英文題目，直接根據系統提示中的對話紀錄接續回應我！`;
              this._sendPromptTurn(ws, modelId, resumePrompt, 'reconnect_continuation', {
                lastUserText: lastTurn.text
              });
              settleResolve();
              return;
            }

            // Case 2B: Automatic Utterance Audio Replay — user spoke during a cellular drop / zombie socket
            // where server ASR received 0 text, so we replay their locally buffered 16kHz PCM automatically!
            if (
              Array.isArray(this.pendingCommittedReplayChunks) &&
              this.pendingCommittedReplayChunks.length > 0
            ) {
              const replayChunks = this.pendingCommittedReplayChunks;
              this.pendingCommittedReplayChunks = null;
              this._startPacedPcmReplayOnSocket(ws, replayChunks, {
                isInPlace: false,
                micStats: this.lastCommittedMicStats
              });
              settleResolve();
              return;
            }

            // Case 3: Reconnecting after a COMPLETED tutor turn (user's turn to speak)
            if (isReconnect && lastTurn && lastTurn.role === 'tutor') {
              this.isPhase1InitialTurn = false;
              this.turnExpectation = deriveTurnExpectationFromHistory(this.wordTurns);
              const forceCommitAfterFlush = this.pendingManualForceOnConnect;
              this.pendingManualForceOnConnect = false;

              // If the driver ALREADY started speaking while the socket was mid-reconnect,
              // flush their queued live PCM chunks without resetting their in-progress utterance!
              if (
                this.listeningForUser &&
                (this.userSpokeInTurn || this.unsentLivePcmQueue.length > 0)
              ) {
                const queuedCount = this.unsentLivePcmQueue.length;
                const queued = this.unsentLivePcmQueue.splice(0, queuedCount);
                for (let z = 0; z < 8; z++) {
                  this._sendRawAudioChunkOnSocket(ws, ZERO_PCM16_FRAME_BASE64);
                }
                for (const qChunk of queued) {
                  this._sendRawAudioChunkOnSocket(ws, qChunk);
                }
                debugLogger.log(
                  'info',
                  'reconnect_flushed_live_speech',
                  `Flushed ${queuedCount} live speech chunks captured during reconnect`,
                  { queuedCount, turnExpectation: this.turnExpectation }
                );
                if (forceCommitAfterFlush) {
                  this.commitUserSpeechTurn('manual_done_queued');
                } else {
                  this._emitState('listening', 'Hearing your Mandarin...');
                }
                settleResolve();
                return;
              }

              debugLogger.log('info', 'reconnect_resume_listening', 'Tutor turn was already complete; resuming user listening', {
                turnExpectation: this.turnExpectation
              });
              this._beginListeningTurn(null, true, false);
              settleResolve();
              return;
            }

            // Case 4: Fresh word start (or Phase 1 retry reconnect) -> kick off Phase 1
            this._kickoffPhase1OnReadySocket(ws, word, modelId, isReconnect);
            settleResolve();
            return;
          }

          this._handleServerMessage(msg);
        } catch (parseErr) {
          debugLogger.log('error', 'ws_frame_parse_error', parseErr.message || String(parseErr));
          console.error('Error parsing Live WebSocket frame:', parseErr);
        }
      };

      ws.onerror = () => {
        if (!setupCompleted) {
          if (settled) return;
          // `ws.onclose` normally fires immediately after `onerror` with the close code;
          // arm a 30ms fallback in case an environment fires `onerror` alone without `onclose`.
          setTimeout(() => {
            if (settled || setupCompleted) return;
            debugLogger.log('warn', 'ws_error_event', `WebSocket error during setup on ${modelId}`, {
              setupCompleted: false,
              openMs: wsOpenMs,
              net: getNetworkSnapshot()
            });
            const wsErr = new Error(`WebSocket error on ${modelId}`);
            wsErr.isTransportConnectTimeout = wsOpenMs === null;
            wsErr.loggedSetupClose = true;
            settleReject(wsErr);
          }, 30);
          return;
        }
        debugLogger.log('warn', 'ws_error_event', `WebSocket error event fired on ${modelId}`, {
          setupCompleted: true,
          openMs: wsOpenMs,
          net: getNetworkSnapshot()
        });
      };

      ws.onclose = (ev) => {
        clearSetupTimer();
        debugLogger.finalizeStreamingEntries();
        if (this.ws === ws) {
          this.ws = null;
        }

        const code = ev.code;
        const reason = ev.reason || '';
        const wasClean = Boolean(ev.wasClean);

        if (!setupCompleted) {
          if (settled) return;
          debugLogger.log(
            'warn',
            'ws_close_during_setup',
            `WebSocket closed during setup (${code}: ${reason || 'setup rejected'}) on ${modelId}`,
            { code, reason, wasClean, openMs: wsOpenMs, useExtendedConfig, net: getNetworkSnapshot() }
          );
          const setupErr = new Error(
            `WebSocket closed (${code}: ${reason || 'setup rejected'}) on ${modelId}`
          );
          setupErr.isSetupSchemaRejection = code === 1007 || code === 1008;
          setupErr.isTransportConnectTimeout = wsOpenMs === null;
          setupErr.loggedSetupClose = true;
          settleReject(setupErr);
          return;
        }

        if (this.wordTerminalActionLocked || this.intentionalClose || !this.isActive) {
          return;
        }

        debugLogger.log(
          'error',
          'ws_close_unexpected',
          `Unexpected WebSocket close: code=${code}${reason ? `, reason="${reason}"` : ''}`,
          {
            code,
            reason,
            wasClean,
            tutorTurnActive: this.tutorTurnActive,
            listeningForUser: this.listeningForUser,
            ttfaMs: this.turnFirstAudioTtfaMs,
            turnAudioChunks: this.turnAudioChunks,
            wsBufferedBytes: ws.bufferedAmount || 0,
            partialTutorText: this.currentTurnTutorTranscript.trim() || null,
            net: getNetworkSnapshot()
          }
        );

        this._attemptAutoReconnect(code, reason);
      };
    });
  }

  _defaultListeningLabel() {
    if (this.turnExpectation === 'answer_followup') {
      return 'Your turn — answer in Mandarin';
    }
    if (this.turnExpectation === 'reply_and_ask_back') {
      return 'Your turn — answer & ask a question back';
    }
    if (this.turnExpectation === 'ask_question_only') {
      return 'Your turn — ask the tutor a question in Mandarin';
    }
    return 'Your turn — speak in Mandarin';
  }

  _beginListeningTurn(customLabel = null, skipCooldown = false, playListenChime = true) {
    if (!this.isActive || this.wordTerminalActionLocked) return;
    this.tutorTurnActive = false;
    this.listeningForUser = true;
    this.userSpokeInTurn = false;
    this.serverAckedCurrentUserTurn = false;
    this.replayInFlight = false;
    this.commandAwaitingReply = false;
    this.activeUserTurnIndex = -1;
    this.consecutiveSpeechFrames = 0;
    this.resumeSpeechFrames = 0;
    this.speechSegmentsInTurn = 0;
    this.turnVoicedMs = 0;
    this.turnPeakSpeechRms = 0.04;
    this.turnFramesCount = 0;
    this.turnZeroFramesCount = 0;
    this.turnRawMaxRms = 0;
    this.turnRawSumRms = 0;
    this.silenceFramesSentInPause = 0;
    this.turnInterimCount = 0;
    this.turnFirstAudioTtfaMs = null;
    this.idlePreRollBuffer = [];
    this.pausePreRollBuffer = [];
    this.currentTurnPcmChunks = [];
    this.unsentLivePcmQueue = [];
    this.sentAudioChunksInTurn = 0;
    this.currentTurnUserTranscript = '';
    this.currentTurnInterimUserTranscript = '';
    this.lastCountdownText = '';
    // Bluetooth A2DP to car head units has ~450–800ms of wireless codec + DSP playback latency
    // AFTER WebAudio's local buffer ends. Holding the mic gated for ~900ms (+ outputLatency, max 1100ms)
    // in `car_a2dp` (`AEC=false`) eliminates self-echo; in HFP (`AEC=true`), 150ms keeps turn-taking crisp!
    const reportedOutputMs =
      this.audioCtx && Number.isFinite(this.audioCtx.outputLatency) && this.audioCtx.outputLatency > 0
        ? Math.min(200, Math.round(this.audioCtx.outputLatency * 1000))
        : 0;
    const usingEchoCancellation = Boolean(this.activeMicInfo?.echoCancellation);
    const recentlyChimed =
      this.lastChimePerfMs > 0 && performance.now() - this.lastChimePerfMs < 350;
    const shouldPlayListenChime = Boolean(playListenChime) && !this.feedbackMode && !recentlyChimed;
    if (shouldPlayListenChime) {
      this.playChime('listen');
    }
    const baseCooldownMs =
      this.audioRoutingMode === 'car_a2dp'
        ? Math.min(1100, 900 + reportedOutputMs)
        : usingEchoCancellation
        ? 150
        : 280;
    const minChimeCooldownMs = shouldPlayListenChime ? (usingEchoCancellation ? 230 : 300) : 0;
    const effectiveCooldownMs = skipCooldown ? minChimeCooldownMs : Math.max(baseCooldownMs, minChimeCooldownMs);
    this.postPlaybackCooldownUntil = effectiveCooldownMs > 0 ? performance.now() + effectiveCooldownMs : 0;

    this._emitState('listening', customLabel || this._defaultListeningLabel());
  }

  _executeTerminalCue(cue, triggerSource = 'turn_complete') {
    if (this.wordTerminalActionLocked) return;

    // Hands-free Voice Feedback cue (`「好，開始錄製意見回饋。」`):
    // Do NOT lock/skip/score the current word! Strip the trigger turn cleanly and enter voice feedback mode.
    if (cue && cue.action === 'voice_feedback') {
      debugLogger.log(
        'tool',
        'spoken_cue_detected',
        `Detected voice feedback spoken cue via ${triggerSource}; entering hands-free feedback mode`,
        { cue, turnsCount: this.wordTurns.length }
      );
      this._pruneBlankTurns();
      if (this.wordTurns.length > 0 && this.wordTurns[this.wordTurns.length - 1].role === 'tutor') {
        this.wordTurns.pop();
        this.onTranscript('discard_last_tutor', '');
      }
      if (this.wordTurns.length > 0 && this.wordTurns[this.wordTurns.length - 1].role === 'user') {
        this.wordTurns.pop();
        this.onTranscript('discard_last_user', '');
      }
      this.startVoiceFeedbackFlow('', 'tutor_spoken_cue');
      return;
    }

    this.wordTerminalActionLocked = true;
    this.intentionalClose = true;
    this.listeningForUser = false;
    this.tutorTurnActive = true;

    const remainSec = Number(this._getRemainingPlaybackSec().toFixed(2));
    debugLogger.log(
      'tool',
      'spoken_cue_detected',
      `Detected spoken sign-off cue (${cue.type}${cue.action ? ':' + cue.action : ''}) via ${triggerSource}; playing ${remainSec}s remaining audio`,
      { cue, remainingAudioSec: remainSec, turnsCount: this.wordTurns.length }
    );

    // Close WebSocket cleanly right away while WebAudio plays out the remaining farewell speech!
    this._closeRawSocketOnly();

    this._pruneBlankTurns();
    const turnsSnapshot = this.wordTurns.map((t) => ({ role: t.role, text: t.text }));
    const usedHint = this.usedHintInWord;

    this._schedulePostPlaybackCallback(() => {
      if (cue.type === 'complete_word') {
        this.playChime('complete');
        this.onCompleteWord({
          wordTurns: turnsSnapshot,
          usedHintButton: usedHint
        });
      } else {
        this.playChime('skip');
        this.onSessionControl({
          action: cue.action || 'skip',
          reason: 'Voice spoken command'
        });
      }
    });
  }

  _markTutorTurnStartedFromServer() {
    this.serverAckedCurrentUserTurn = true;
    this.replayInFlight = false;
    this.commandAwaitingReply = false;
    this._cancelInFlightRestAsr('live_reply_won_race');
    this._clearTurnTimers();
    this.lastCommittedPcmChunks = null;
    this.pendingCommittedReplayChunks = null;
    this.utteranceReplayAttempts = 0;
    this.consecutiveWedgedRefreshes = 0;

    if (!this.tutorTurnActive) {
      if (this.listeningForUser) {
        const liveUserText = this._getCombinedLiveUserTranscript();
        // Server-side automatic VAD committed the user's turn — check for `"send feedback"` FIRST
        // so we jump straight into voice feedback without waiting for a tutor reply!
        if (!this.feedbackMode && !this.wordTerminalActionLocked) {
          const svFbTrigger = detectVoiceFeedbackTrigger(liveUserText);
          if (svFbTrigger.matched) {
            if (this.currentTurnUserTranscript.trim()) {
              this.onTranscript('discard_last_user', '');
            }
            this.currentTurnUserTranscript = '';
            this.currentTurnInterimUserTranscript = '';
            this.listeningForUser = false;
            this.userSpokeInTurn = false;
            this.hasUnflushedAudio = false;
            debugLogger.finalizeStreamingEntries('input_transcript');
            this.startVoiceFeedbackFlow(svFbTrigger.inlineFeedback, 'server_vad_commit');
            return true;
          }
        }
        this.isPhase1InitialTurn = false;
        this.silentTurnRetries = 0;
        debugLogger.finalizeStreamingEntries('input_transcript');
        this.turnCommitPerfMs = performance.now();
        debugLogger.log('info', 'server_vad_turn_committed', 'Server VAD detected end of user speech', {
          userTranscript: liveUserText
        });
      }
      this._commitPendingUserTranscriptToTurns();
      this.tutorTurnActive = true;
      this.listeningForUser = false;
      this.hasUnflushedAudio = false;
    }
    return false;
  }

  _speakBrowserFallbackIfAvailable(text, onDone, options = {}) {
    let finished = false;
    let safetyTimer = null;
    const finish = () => {
      if (finished) return;
      finished = true;
      if (safetyTimer) {
        clearTimeout(safetyTimer);
        safetyTimer = null;
      }
      onDone();
    };

    if (typeof window !== 'undefined' && 'speechSynthesis' in window && text) {
      try {
        const synth = window.speechSynthesis;
        const wasBusy = Boolean(synth.speaking || synth.pending);
        if (wasBusy) {
          synth.cancel();
        }
        const utter = new SpeechSynthesisUtterance(text);
        utter.lang = options.lang || (/[A-Za-z]{3,}/.test(text) ? 'en-US' : 'zh-TW');
        utter.rate = typeof options.rate === 'number' ? options.rate : 0.94;
        utter.onend = finish;
        utter.onerror = finish;
        const maxMs = Math.max(4500, Math.min(28000, text.length * 105 + 3400));
        safetyTimer = setTimeout(finish, maxMs);
        const invokeSpeak = () => {
          if (finished) return;
          try {
            synth.speak(utter);
          } catch (_) {
            finish();
          }
        };
        if (wasBusy) {
          setTimeout(invokeSpeak, 65);
        } else {
          invokeSpeak();
        }
        return;
      } catch (_) {}
    }
    finish();
  }

  _handleServerMessage(msg) {
    if (
      msg.goAway &&
      this.isActive &&
      !this.wordTerminalActionLocked &&
      !this.pendingActionAfterPlayback &&
      !this.intentionalClose
    ) {
      debugLogger.log('warn', 'ws_goaway', 'Received server GoAway frame', msg.goAway);
      this._schedulePostPlaybackCallback(() => {
        if (
          this.isActive &&
          !this.wordTerminalActionLocked &&
          !this.pendingActionAfterPlayback &&
          !this.intentionalClose
        ) {
          this._attemptAutoReconnect('goAway', 'server_goaway');
        }
      });
    }

    if (msg.serverContent) {
      const sc = msg.serverContent;

      if (sc.interrupted) {
        debugLogger.log('info', 'server_interrupted', 'Server reported interrupted flag', {
          userSpokeInTurn: this.userSpokeInTurn
        });
        if (this.userSpokeInTurn && !this.wordTerminalActionLocked) {
          this.stopPlaybackImmediately();
          this._beginListeningTurn();
        }
      }

      if (sc.interimInputTranscription && sc.interimInputTranscription.text) {
        if (sc.interimInputTranscription.text.trim()) {
          this.turnInterimCount += 1;
        }
        if (
          sc.interimInputTranscription.text.trim() ||
          this.currentTurnInterimUserTranscript.trim()
        ) {
          this.currentTurnInterimUserTranscript = sc.interimInputTranscription.text;
        }
      }

      if (sc.inputTranscription && sc.inputTranscription.text) {
        const text = sc.inputTranscription.text;
        const hasNonSpace = Boolean(text.trim());
        this.currentTurnInterimUserTranscript = '';
        if (hasNonSpace) {
          this.replayInFlight = false;
          const lateExtra =
            !this.listeningForUser && this.turnCommitPerfMs
              ? { lateMs: Math.round(performance.now() - this.turnCommitPerfMs) }
              : null;
          debugLogger.appendStream('info', 'input_transcript', text, lateExtra);
        }

        if (this.listeningForUser) {
          // Ignore standalone whitespace-only tokens (`" "`) when no words have been transcribed yet
          // so ambient noise never creates fake `"U: "` turns or hijacks `userSpokeInTurn`!
          if (hasNonSpace || this.currentTurnUserTranscript.trim()) {
            this.currentTurnUserTranscript += text;
            this.onTranscript('user', text);
          }
          if (hasNonSpace && !this.userSpokeInTurn) {
            this.userSpokeInTurn = true;
            this.speechSegmentsInTurn = Math.max(1, this.speechSegmentsInTurn);
            this.lastVoiceActivityTime = performance.now();
          }
        } else {
          // Late `inputTranscription` arriving AFTER `commitUserSpeechTurn` / during tutor reply:
          // Append directly onto the active user turn in `this.wordTurns` (ignoring standalone spaces).
          this._appendLateUserTranscriptToTurns(text);
          if (hasNonSpace) {
            this.onTranscript('late_user_append', text);
          }
          if (!this.feedbackMode && !this.wordTerminalActionLocked) {
            const latestUserTurn =
              this.activeUserTurnIndex >= 0 && this.wordTurns[this.activeUserTurnIndex]?.role === 'user'
                ? this.wordTurns[this.activeUserTurnIndex]
                : this.wordTurns.length > 0 && this.wordTurns[this.wordTurns.length - 1]?.role === 'user'
                ? this.wordTurns[this.wordTurns.length - 1]
                : null;
            const lateTrigger = latestUserTurn
              ? detectVoiceFeedbackTrigger(latestUserTurn.text)
              : { matched: false, inlineFeedback: '' };
            if (lateTrigger.matched) {
              const removeIdx = this.wordTurns.lastIndexOf(latestUserTurn);
              if (removeIdx >= 0) {
                this.wordTurns.splice(removeIdx, 1);
                if (this.activeUserTurnIndex === removeIdx) {
                  this.activeUserTurnIndex = -1;
                }
              }
              if (this.currentTurnTutorTranscript.trim()) {
                this.currentTurnTutorTranscript = '';
                this.onTranscript('discard_last_tutor', '');
              }
              this.onTranscript('discard_last_user', '');
              this.startVoiceFeedbackFlow(lateTrigger.inlineFeedback, 'late_input_transcript');
              return;
            }
          }
        }
      }

      if (sc.outputTranscription && sc.outputTranscription.text) {
        if (this._markTutorTurnStartedFromServer()) return;
        const spokenText = sc.outputTranscription.text;
        this.currentTurnTutorTranscript += spokenText;
        debugLogger.appendStream('info', 'output_transcript', spokenText);
        this.onTranscript('tutor', spokenText);
        if (!sc.turnComplete) {
          this._armTutorSpeechStallWatchdog();
        }
      }

      if (sc.modelTurn && Array.isArray(sc.modelTurn.parts)) {
        if (this._markTutorTurnStartedFromServer()) return;

        for (const part of sc.modelTurn.parts) {
          if (part.thought || (typeof part.text === 'string' && part.text.trim())) {
            debugLogger.appendStream('thought', 'model_thought', part.text || '[thought part]');
          }

          if (part.inlineData && part.inlineData.data) {
            if (this.turnAudioChunks === 0) {
              this.turnFirstAudioTtfaMs = this.turnCommitPerfMs
                ? Math.round(performance.now() - this.turnCommitPerfMs)
                : null;
            }
            this._emitState('speaking', 'Tutor speaking...');
            const chunkStats = this._enqueuePcm24kAudio(part.inlineData.data);
            this.turnAudioChunks += 1;
            this.turnAudioSec += chunkStats.duration;
            if (chunkStats.isAudible) {
              this.turnAudibleChunks += 1;
              this.turnAudibleSec += chunkStats.duration;
            }
          }
        }
        if (!sc.turnComplete) {
          this._armTutorSpeechStallWatchdog();
        }
      }

      if (sc.turnComplete) {
        if (this.tutorSpeechStallTimer) {
          clearTimeout(this.tutorSpeechStallTimer);
          this.tutorSpeechStallTimer = null;
        }
        // Ignore a stray late `turnComplete` if the mid-turn stall watchdog already committed & unlocked listening
        if (
          !this.tutorTurnActive &&
          this.turnAudioChunks === 0 &&
          !this.currentTurnTutorTranscript.trim()
        ) {
          return;
        }
        debugLogger.finalizeStreamingEntries();
        const completedTutorText = this.currentTurnTutorTranscript.trim();
        const totalAudioChunks = this.turnAudioChunks;
        const totalAudioSec = Number(this.turnAudioSec.toFixed(2));
        const audibleSec = Number(this.turnAudibleSec.toFixed(2));
        const ttfaMs = this.turnFirstAudioTtfaMs;

        debugLogger.log('info', 'tutor_turn_complete', 'Server signaled turnComplete', {
          ttfaMs,
          audioSec: totalAudioSec,
          audibleSec,
          spokenChars: completedTutorText.length,
          underruns: this.turnPlaybackUnderruns,
          ...(this.turnInitBufferMs !== null ? { initBufMs: this.turnInitBufferMs } : {}),
          ...(this.turnMaxChunkGapMs > 0 ? { maxGapMs: this.turnMaxChunkGapMs } : {})
        });

        this.turnFirstAudioTtfaMs = null;
        this.turnAudioChunks = 0;
        this.turnAudioSec = 0;
        this.turnAudibleChunks = 0;
        this.turnAudibleSec = 0;
        this.turnPlaybackUnderruns = 0;
        this.turnInitBufferMs = null;
        this.turnMaxChunkGapMs = 0;
        this.lastAudioChunkPerfMs = 0;

        const pendingCue = detectSpokenTerminalCue(completedTutorText);

        // Guard 1: Detect completely silent tutor turn (0 audio chunks or all-zero `AAA=` chunks)
        if (
          this.isActive &&
          !this.wordTerminalActionLocked &&
          audibleSec < 0.45 &&
          !(pendingCue && this.silentTurnRetries >= 1)
        ) {
          this.currentTurnTutorTranscript = '';
          this.onTranscript('discard_last_tutor', '');

          const canRetryOnSameSocket = !(
            String(this.activeModelId || '').includes('2.5') && this.hasSentRealtimeAudioOnSocket
          );

          if (
            this.silentTurnRetries === 0 &&
            canRetryOnSameSocket &&
            this.ws &&
            this.ws.readyState === WebSocket.OPEN
          ) {
            this.silentTurnRetries = 1;
            debugLogger.log(
              'warn',
              'silent_tutor_turn_retry',
              'Tutor turn had <0.45s audible speech; regenerating spoken audio immediately',
              {
                audioChunks: totalAudioChunks,
                audioSec: totalAudioSec,
                audibleSec,
                spokenChars: completedTutorText.length,
                retry: 1
              }
            );
            this.tutorTurnActive = true;
            this.listeningForUser = false;
            this.turnCommitPerfMs = performance.now();
            this._emitState('speaking', 'Tutor speaking...');

            const regenPrompt =
              this.isPhase1InitialTurn && this.currentWord
                ? `No audio was heard! Please read ONLY this English sentence aloud clearly at a natural pace, and nothing else:\n"${this.currentWord.english_prompt}"`
                : completedTutorText
                ? `剛才你的回覆沒有發出聲音，學生沒聽到！請現在直接開口把這句話清楚說出來：「${completedTutorText}」`
                : this.lastTutorPromptRequestText ||
                  '請用自然慢速的台灣華語簡短回應學生剛才說的話。';

            this._sendPromptTurn(this.ws, this.activeModelId, regenPrompt, 'silent_turn_retry_1');
            return;
          }

          if (this.silentTurnRetries <= 1 && this.currentWord && this.lastLiveConfig) {
            this.silentTurnRetries = 2;
            const hadRealtimeAudioOnThisSocket = this.hasSentRealtimeAudioOnSocket;
            const nextRotationOffset = hadRealtimeAudioOnThisSocket ? 0 : 1;
            debugLogger.log(
              'warn',
              'silent_tutor_turn_rotate_model',
              hadRealtimeAudioOnThisSocket
                ? 'Second silent turn after realtime audio; refreshing clean socket on primary Live model'
                : 'Second consecutive silent turn on cold socket; rotating to fallback Live model',
              { failedModel: this.activeModelId, rotationOffset: nextRotationOffset }
            );
            this._closeRawSocketOnly();
            this._openSocketWithFallbacks(
              this.currentWord,
              this.lastLiveConfig,
              this.wordTurns.length > 0,
              nextRotationOffset
            ).catch((err) => {
              debugLogger.log('error', 'silent_rotate_failed', err.message || String(err));
              this._beginListeningTurn();
            });
            return;
          }

          // Ultimate safety net if multiple sockets returned silent audio
          const fallbackLine =
            completedTutorText ||
            (this.currentWord ? `${this.currentWord.english_prompt}` : '');
          if (fallbackLine) {
            this.onTranscript('tutor', fallbackLine);
            this.onTranscript('turn_end', '');
          }
          this.isPhase1InitialTurn = false;
          this.silentTurnRetries = 0;
          this._speakBrowserFallbackIfAvailable(fallbackLine, () => {
            if (this.isActive && !this.wordTerminalActionLocked) {
              this._beginListeningTurn();
            }
          });
          return;
        }

        // Guard 2: Detect Phase 1 greeting where the English sentence was skipped or severely truncated
        if (
          this.isActive &&
          !this.wordTerminalActionLocked &&
          this.isPhase1InitialTurn &&
          this.silentTurnRetries === 0 &&
          this.currentWord &&
          !pendingCue
        ) {
          const engPrompt = String(this.currentWord.english_prompt || '').trim();
          const engWords = engPrompt.match(/[A-Za-z0-9']+/g) || [];
          const minEnglishSec = Math.min(2.4, Math.max(1.0, 0.55 + engWords.length * 0.14));
          const lowerTranscript = completedTutorText.toLowerCase();
          const matchedEngWords = engWords.filter((w) =>
            lowerTranscript.includes(w.toLowerCase())
          ).length;
          const hasEnglishInTranscript =
            engWords.length === 0 || matchedEngWords >= Math.ceil(engWords.length * 0.5);

          if (audibleSec < minEnglishSec || !hasEnglishInTranscript) {
            this.isPhase1InitialTurn = false;
            this.silentTurnRetries = 1;
            this._commitCompletedTutorTranscriptToTurns();
            this.onTranscript('turn_end', '');

            debugLogger.log(
              'warn',
              'partial_phase1_audio_autorepeat',
              'Phase 1 English audio was partial or truncated; auto-speaking English prompt clearly',
              {
                audibleSec,
                minEnglishSec: Number(minEnglishSec.toFixed(2)),
                hasEnglishInTranscript,
                spokenText: completedTutorText
              }
            );

            this._schedulePostPlaybackCallback(() => {
              if (
                !this.isActive ||
                this.wordTerminalActionLocked ||
                !this.ws ||
                this.ws.readyState !== WebSocket.OPEN
              ) {
                return;
              }
              this.tutorTurnActive = true;
              this.listeningForUser = false;
              this.turnCommitPerfMs = performance.now();
              this._emitState('speaking', 'Reading English sentence...');
              const repeatEngPrompt = `Please read ONLY this English sentence aloud clearly at a natural pace, and nothing else:\n"${engPrompt}"`;
              this._sendPromptTurn(
                this.ws,
                this.activeModelId,
                repeatEngPrompt,
                'phase1_missing_english_autofix'
              );
            });
            return;
          }
        }

        this.isPhase1InitialTurn = false;
        this.silentTurnRetries = 0;
        this._commitCompletedTutorTranscriptToTurns();
        this.reconnectAttempts = 0;
        this.onTranscript('turn_end', '');

        // Check if the tutor spoke a deterministic terminal sign-off phrase (`「好，我們看下一題！」`, etc.)
        if (pendingCue) {
          this._executeTerminalCue(pendingCue, 'turn_complete');
          return;
        }

        // Guard 3: Phase 2/3 dead-end praise auto-advance — if the user already answered the Phase 2
        // follow-up and the tutor gave pure praise/closing (e.g. `「這樣說就對了！」`) with NO question
        // and NO retry instruction, the model forgot `"好，我們看下一題！"`. Advance cleanly instead of
        // sitting in silent deadlock until the 2-minute `1008` inactivity timeout!
        const userTurnsCount = this.wordTurns.filter((t) => t && t.role === 'user').length;
        const isPhase2OrLater = (debugLogger.context.phase || 1) >= 2 && userTurnsCount >= 2;
        if (
          !ENABLE_USER_ASK_BACK_FLOW &&
          this.isActive &&
          !this.wordTerminalActionLocked &&
          isPhase2OrLater &&
          completedTutorText
        ) {
          const hasQuestion = /[？?]/.test(completedTutorText);
          const hasRetryOrCorrectionAsk =
            /再說|再唸|再試|試試看|跟我唸|跟我說|整句|換成|請你|練習|可以說|應該說|不太自然|不太對|聲調|發音|換你問/.test(
              completedTutorText
            );
          if (!hasQuestion && !hasRetryOrCorrectionAsk) {
            this._executeTerminalCue({ type: 'complete_word' }, 'phase2_deadend_praise_autofinish');
            return;
          }
        }

        this.turnExpectation = deriveTurnExpectationFromHistory(this.wordTurns);
        if (
          this.turnExpectation === 'answer_followup' ||
          this.turnExpectation === 'reply_and_ask_back'
        ) {
          if ((debugLogger.context.phase || 1) < 2) {
            debugLogger.setContext({ phase: 2 });
            this.onPhaseHint(2);
          }
        } else if (this.turnExpectation === 'ask_question_only') {
          if ((debugLogger.context.phase || 1) < 3) {
            debugLogger.setContext({ phase: 3 });
            this.onPhaseHint(3);
          }
        }

        this._schedulePostPlaybackCallback(() => {
          if (this.isActive && !this.wordTerminalActionLocked) {
            this._beginListeningTurn();
          }
        });
      }
    }
  }

  /**
   * Cancels any active hands-free voice feedback dictation/confirmation flow cleanly.
   */
  _cancelVoiceFeedbackFlow() {
    this.feedbackFlowToken += 1;
    this.feedbackMode = null;
    this.feedbackDraftText = '';
    this.feedbackSpeaking = false;
    this.feedbackEmptyRetries = 0;
    this.feedbackConfirmRetries = 0;
    if (this.feedbackIdleTimer) {
      clearTimeout(this.feedbackIdleTimer);
      this.feedbackIdleTimer = null;
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        if (window.speechSynthesis.speaking || window.speechSynthesis.pending) {
          window.speechSynthesis.cancel();
        }
      } catch (_) {}
    }
  }

  /**
   * Speaks a short English prompt during hands-free voice feedback mode using `speechSynthesis`
   * while keeping the mic strictly gated (`feedbackSpeaking = true`) so cabin audio never self-triggers.
   */
  _speakVoiceFeedbackPrompt(text, token) {
    return new Promise((resolve) => {
      if (!this.isActive || this.feedbackFlowToken !== token) {
        resolve(false);
        return;
      }
      this.feedbackSpeaking = true;
      this.listeningForUser = false;
      this.stopPlaybackImmediately();
      this._speakBrowserFallbackIfAvailable(
        text,
        () => {
          if (this.feedbackFlowToken !== token || !this.isActive) {
            this.feedbackSpeaking = false;
            resolve(false);
            return;
          }
          this.feedbackSpeaking = false;
          resolve(true);
        },
        { lang: 'en-US', rate: 0.96 }
      );
    });
  }

  /**
   * Transcribes locally buffered 16kHz PCM audio during voice feedback dictation or confirmation
   * via Gemini REST `generateContent` (`audio/wav`) without disturbing the `car_a2dp` mic stream.
   */
  async _transcribeVoiceFeedbackPcm(pcmChunks = [], mode = 'dictating') {
    const apiKey = (this.lastLiveConfig && this.lastLiveConfig.apiKey ? this.lastLiveConfig.apiKey : '').trim();
    if (!apiKey || typeof fetch !== 'function' || !Array.isArray(pcmChunks) || pcmChunks.length < 6) {
      return { ok: false, error: 'rest_asr_unavailable' };
    }

    const trimmedChunks = trimTrailingSilencePcmChunks(pcmChunks, {
      minFloorRms: this.audioRoutingMode === 'car_a2dp' ? 0.022 : 0.014,
      peakRatio: 0.18,
      keepTailChunks: 6,
      maxChunks: mode === 'confirming' ? 130 : 1160
    });
    const wavBase64 = encodePcm16ChunksToWavBase64(trimmedChunks, 16000);
    if (!wavBase64) {
      return { ok: false, error: 'empty_wav' };
    }

    const startMs = performance.now();
    // Use `gemini-flash-lite-latest` first (proven fast & accurate over cellular) with `gemini-2.5-flash` fallback
    const models = ['models/gemini-flash-lite-latest', 'models/gemini-2.5-flash'];
    const promptText =
      mode === 'confirming'
        ? "Transcribe the speaker's short confirmation reply verbatim (for example: yes, confirm, send it, redo, try again, cancel, no, don't send, or Mandarin equivalents like 確定, 取消, 重錄). Return ONLY what they said. If the audio is only road noise or silence with no intelligible speech, return exactly NONE."
        : "Transcribe the driver's spoken app feedback verbatim. It is primarily English and may mention Taiwanese Mandarin words or technical terms like Antigravity, FSRS, Bluetooth, A2DP, or Gboard. Return ONLY the clean spoken feedback text with natural punctuation. If the audio is only road noise, breathing, or silence with no intelligible speech, return exactly NONE.";

    const net = getNetworkSnapshot();
    const isSlowNet =
      (typeof net?.rttMs === 'number' && net.rttMs >= 150) ||
      net?.eff === '3g' ||
      net?.eff === '2g' ||
      net?.eff === 'slow-2g';
    const timeoutMs =
      mode === 'confirming' ? (isSlowNet ? 12000 : 9000) : isSlowNet ? 18000 : 14000;
    let lastErr = 'voice_feedback_asr_failed';
    for (const modelName of models) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(new Error(`feedback_asr_timeout (${modelName})`)), timeoutMs);
      try {
        const generationConfig = { temperature: 0 };
        if (modelName.includes('2.5')) {
          generationConfig.thinkingConfig = { thinkingBudget: 0 };
        }
        const resp = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/${modelName}:generateContent?key=${encodeURIComponent(apiKey)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [
                {
                  role: 'user',
                  parts: [
                    { inlineData: { mimeType: 'audio/wav', data: wavBase64 } },
                    { text: promptText }
                  ]
                }
              ],
              generationConfig
            }),
            signal: ctrl.signal
          }
        );
        if (!resp.ok) {
          lastErr = `HTTP ${resp.status} on ${modelName}`;
          if (resp.status === 401 || resp.status === 403) break;
          continue;
        }
        const data = await resp.json();
        const rawText = (
          data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || ''
        )
          .replace(/^["'「『\s]+|["'」』\s]+$/g, '')
          .trim();

        const elapsedMs = Math.round(performance.now() - startMs);
        const wavKB = Number(((wavBase64.length * 0.75) / 1024).toFixed(1));
        if (
          !rawText ||
          /^NONE\.?$/i.test(rawText) ||
          (!/[\u4e00-\u9fff]/.test(rawText) && !/[a-zA-Z]{2,}/.test(rawText))
        ) {
          return {
            ok: true,
            transcript: '',
            model: modelName.replace(/^models\//, ''),
            elapsedMs,
            wavKB,
            trimmedChunks: trimmedChunks.length,
            rawChunks: pcmChunks.length
          };
        }
        return {
          ok: true,
          transcript: rawText,
          model: modelName.replace(/^models\//, ''),
          elapsedMs,
          wavKB,
          trimmedChunks: trimmedChunks.length,
          rawChunks: pcmChunks.length
        };
      } catch (err) {
        lastErr = err?.message || String(err);
      } finally {
        clearTimeout(timer);
      }
    }

    return {
      ok: false,
      error: lastErr,
      elapsedMs: Math.round(performance.now() - startMs),
      wavKB: Number(((wavBase64.length * 0.75) / 1024).toFixed(1)),
      trimmedChunks: trimmedChunks.length,
      rawChunks: pcmChunks.length
    };
  }

  _armFeedbackIdleTimer(token, mode) {
    if (this.feedbackIdleTimer) {
      clearTimeout(this.feedbackIdleTimer);
      this.feedbackIdleTimer = null;
    }
    const waitMs = mode === 'confirming' ? 10500 : 14000;
    this.feedbackIdleTimer = setTimeout(() => {
      this.feedbackIdleTimer = null;
      if (!this.isActive || this.feedbackFlowToken !== token || this.feedbackMode !== mode) {
        return;
      }
      if (this.userSpokeInTurn || this.feedbackSpeaking) return;

      this.listeningForUser = false;
      if (mode === 'dictating') {
        this.feedbackEmptyRetries += 1;
        if (this.feedbackEmptyRetries <= 1) {
          this._promptVoiceFeedbackDictation(
            token,
            "I didn't hear anything. Please speak your feedback after the tone, or say cancel."
          );
        } else {
          this._finishAndResumeLessonAfterVoiceFeedback(
            token,
            'No feedback heard. Returning to your lesson.',
            'skip'
          );
        }
      } else if (mode === 'confirming') {
        this.feedbackConfirmRetries += 1;
        if (this.feedbackConfirmRetries <= 1) {
          this._promptVoiceFeedbackConfirmation(
            token,
            this.feedbackDraftText,
            'Still waiting to confirm. Say yes or confirm to send your feedback, redo to record again, or cancel to discard.'
          );
        } else {
          this._finishAndResumeLessonAfterVoiceFeedback(
            token,
            "Didn't hear a confirmation, so I didn't send it. Returning to your lesson.",
            'skip'
          );
        }
      }
    }, waitMs);
  }

  /**
   * Starts the hands-free two-step Voice Feedback flow from inside an active tutoring session
   * WITHOUT ending, skipping, or penalizing the current vocabulary word.
   */
  startVoiceFeedbackFlow(initialDraft = '', triggerSource = 'voice') {
    if (!this.isActive || this.wordTerminalActionLocked) return;

    this._cancelVoiceFeedbackFlow();
    const token = this.feedbackFlowToken;

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.isReconnecting = false;
    this.pendingManualForceOnConnect = false;
    this.pendingCustomPromptOnConnect = null;
    this.commandAwaitingReply = false;
    this.replayInFlight = false;
    this.tutorTurnActive = false;
    this.listeningForUser = false;
    this._closeRawSocketOnly();
    this.stopPlaybackImmediately();

    const cleanedDraft = String(initialDraft || '').trim();
    this.feedbackDraftText = cleanedDraft;
    this.feedbackEmptyRetries = 0;
    this.feedbackConfirmRetries = 0;

    debugLogger.log(
      'info',
      'voice_feedback_started',
      `Entered hands-free voice feedback mode (${triggerSource})${cleanedDraft ? ' with inline draft' : ''}`,
      {
        triggerSource,
        hasInlineDraft: Boolean(cleanedDraft),
        draftPreview: cleanedDraft ? cleanedDraft.slice(0, 80) : null,
        preservedTurns: this.wordTurns.length
      }
    );

    this.playChime('start');

    if (cleanedDraft) {
      this._promptVoiceFeedbackConfirmation(token, cleanedDraft);
    } else {
      this._promptVoiceFeedbackDictation(
        token,
        'Feedback mode. Go ahead and speak your feedback after the tone, or say cancel.'
      );
    }
  }

  async _promptVoiceFeedbackDictation(token, promptText) {
    if (!this.isActive || this.feedbackFlowToken !== token) return;
    this.feedbackMode = 'dictating';
    this._emitState('speaking', 'Feedback mode — listen for tone...');

    const ok = await this._speakVoiceFeedbackPrompt(promptText, token);
    if (!ok || !this.isActive || this.feedbackFlowToken !== token) return;

    this.playChime('ack');
    this._beginListeningTurn('Speak your feedback (or say Cancel)...', false);
    this.postPlaybackCooldownUntil =
      performance.now() + (this.audioRoutingMode === 'car_a2dp' ? 950 : 420);
    this._armFeedbackIdleTimer(token, 'dictating');
  }

  async _promptVoiceFeedbackConfirmation(token, draftText, customPromptText = null) {
    if (!this.isActive || this.feedbackFlowToken !== token) return;
    this.feedbackMode = 'confirming';
    this.feedbackDraftText = String(draftText || '').trim();
    if (this.feedbackDraftText) {
      this.onVoiceFeedbackDraft(this.feedbackDraftText);
    }

    this._emitState('speaking', 'Confirming feedback — listen...');
    if (!customPromptText) {
      this.onTranscript('tutor', `[Feedback Draft] "${this.feedbackDraftText}" — Say Confirm, Redo, or Cancel.`);
      this.onTranscript('turn_end', '');
    }

    const spokenPrompt =
      customPromptText ||
      `Got it. Here is your feedback: ${this.feedbackDraftText}. Say confirm or yes to send it, redo to record again, or cancel to discard.`;

    debugLogger.log(
      'info',
      'voice_feedback_confirm_prompt',
      `Asking second confirmation before sending feedback (${this.feedbackDraftText.length} chars)`,
      { draftPreview: this.feedbackDraftText.slice(0, 100), retry: this.feedbackConfirmRetries }
    );

    const ok = await this._speakVoiceFeedbackPrompt(spokenPrompt, token);
    if (!ok || !this.isActive || this.feedbackFlowToken !== token) return;

    this.playChime('ack');
    this._beginListeningTurn('Confirm feedback: Say Yes, Redo, or Cancel', false);
    this.postPlaybackCooldownUntil =
      performance.now() + (this.audioRoutingMode === 'car_a2dp' ? 950 : 420);
    this._armFeedbackIdleTimer(token, 'confirming');
  }

  async _handleVoiceFeedbackTurnCommitted(recordedChunks = [], hadUserSpeech = false, reason = '') {
    const token = this.feedbackFlowToken;
    const mode = this.feedbackMode;
    if (!this.isActive || !mode) return;

    if (!hadUserSpeech && (!Array.isArray(recordedChunks) || recordedChunks.length < 3)) {
      if (mode === 'dictating') {
        this.feedbackEmptyRetries += 1;
        if (this.feedbackEmptyRetries <= 1) {
          this._promptVoiceFeedbackDictation(
            token,
            "I didn't catch that. Please speak your feedback after the tone, or say cancel."
          );
        } else {
          this._finishAndResumeLessonAfterVoiceFeedback(
            token,
            'No feedback heard. Returning to your lesson.',
            'skip'
          );
        }
      } else if (mode === 'confirming') {
        this.feedbackConfirmRetries += 1;
        if (this.feedbackConfirmRetries <= 1) {
          this._promptVoiceFeedbackConfirmation(
            token,
            this.feedbackDraftText,
            "I didn't catch your answer. Say confirm or yes to send, redo to record again, or cancel to discard."
          );
        } else {
          this._finishAndResumeLessonAfterVoiceFeedback(
            token,
            "Didn't hear a clear confirmation, so I didn't send it. Returning to your lesson.",
            'skip'
          );
        }
      }
      return;
    }

    this.playChime('ack');
    this._emitState(
      'connecting',
      mode === 'confirming' ? 'Checking your confirmation...' : 'Transcribing your feedback...'
    );

    const asr = await this._transcribeVoiceFeedbackPcm(recordedChunks, mode);
    if (!this.isActive || this.feedbackFlowToken !== token) return;

    if (!asr.ok) {
      debugLogger.log('warn', 'voice_feedback_asr_error', `Voice feedback transcription failed: ${asr.error}`, {
        mode,
        reason,
        elapsedMs: asr.elapsedMs,
        wavKB: asr.wavKB,
        trimmedChunks: asr.trimmedChunks,
        rawChunks: asr.rawChunks
      });
      if (mode === 'confirming' && this.feedbackDraftText) {
        this.onVoiceFeedbackDraft(this.feedbackDraftText);
        this.feedbackConfirmRetries += 1;
        if (this.feedbackConfirmRetries <= 1) {
          this._promptVoiceFeedbackConfirmation(
            token,
            this.feedbackDraftText,
            'Network hiccup checking your reply. Say confirm or yes to send your feedback, or cancel to discard.'
          );
          return;
        }
        this._finishAndResumeLessonAfterVoiceFeedback(
          token,
          'Network is still busy, so I saved your draft in the Feedback drawer. Returning to your lesson.',
          'skip'
        );
        return;
      }
      this._finishAndResumeLessonAfterVoiceFeedback(
        token,
        'Could not transcribe right now due to network. Returning to your lesson.',
        'skip'
      );
      return;
    }

    const spoken = String(asr.transcript || '').trim();
    debugLogger.log(
      'info',
      mode === 'confirming' ? 'voice_feedback_confirm_heard' : 'voice_feedback_dictation_heard',
      `Voice feedback (${mode}) transcribed in ${asr.elapsedMs}ms: ${spoken || '[empty]'}`,
      {
        mode,
        model: asr.model,
        elapsedMs: asr.elapsedMs,
        wavKB: asr.wavKB,
        trimmedChunks: asr.trimmedChunks,
        rawChunks: asr.rawChunks,
        chars: spoken.length
      }
    );

    if (mode === 'dictating') {
      if (!spoken) {
        this.feedbackEmptyRetries += 1;
        if (this.feedbackEmptyRetries <= 1) {
          this._promptVoiceFeedbackDictation(
            token,
            "I didn't catch that. Please speak your feedback after the tone, or say cancel."
          );
        } else {
          this._finishAndResumeLessonAfterVoiceFeedback(
            token,
            'No feedback heard. Returning to your lesson.',
            'skip'
          );
        }
        return;
      }

      // Check if user said "cancel" / "never mind" during dictation
      if (
        spoken.length <= 28 &&
        /^(?:cancel|never\s?mind|stop|discard|abort|forget\s+it|no\s+thanks|取消|算了|不要)[\s.!?。！？]*$/i.test(
          spoken
        )
      ) {
        debugLogger.log('info', 'voice_feedback_cancelled', 'User cancelled voice feedback during dictation');
        this._finishAndResumeLessonAfterVoiceFeedback(
          token,
          'Feedback cancelled. Returning to your lesson.',
          'skip'
        );
        return;
      }

      this.feedbackEmptyRetries = 0;
      this.feedbackConfirmRetries = 0;
      this._promptVoiceFeedbackConfirmation(token, spoken);
      return;
    }

    // mode === 'confirming'
    const decision = classifyVoiceFeedbackConfirmation(spoken);
    debugLogger.log(
      'info',
      'voice_feedback_confirm_decision',
      `Confirmation reply "${spoken}" classified as "${decision}"`,
      { decision, spoken }
    );

    if (decision === 'confirm') {
      this.feedbackMode = 'submitting';
      this._emitState('connecting', 'Sending feedback to Antigravity...');
      try {
        const res = await this.onSubmitVoiceFeedback({
          feedback: this.feedbackDraftText,
          source: 'voice_command'
        });
        if (!this.isActive || this.feedbackFlowToken !== token) return;
        if (res && res.ok) {
          this.onVoiceFeedbackDraft('');
          this.onTranscript(
            'tutor',
            res.queuedOffline
              ? `[Feedback Queued Offline] "${this.feedbackDraftText}"`
              : `[Feedback Sent] "${this.feedbackDraftText}"`
          );
          this.onTranscript('turn_end', '');
          this._finishAndResumeLessonAfterVoiceFeedback(
            token,
            res.queuedOffline
              ? 'Saved your feedback offline. It will send automatically when signal returns. Returning to your lesson.'
              : 'Feedback sent to Antigravity. Returning to your lesson.',
            'complete'
          );
        } else {
          this._finishAndResumeLessonAfterVoiceFeedback(
            token,
            'Could not send feedback right now, saved your draft in the Feedback drawer. Returning to your lesson.',
            'skip'
          );
        }
      } catch (err) {
        debugLogger.log('error', 'voice_feedback_submit_error', err.message || String(err));
        this._finishAndResumeLessonAfterVoiceFeedback(
          token,
          'Could not send feedback right now, saved your draft in the Feedback drawer. Returning to your lesson.',
          'skip'
        );
      }
      return;
    }

    if (decision === 'redo') {
      this.feedbackDraftText = '';
      this.feedbackEmptyRetries = 0;
      this.feedbackConfirmRetries = 0;
      this._promptVoiceFeedbackDictation(
        token,
        "Okay, let's redo it. Speak your feedback after the tone, or say cancel."
      );
      return;
    }

    if (decision === 'cancel') {
      this.onVoiceFeedbackDraft('');
      debugLogger.log('info', 'voice_feedback_cancelled', 'User discarded voice feedback at confirmation step');
      this._finishAndResumeLessonAfterVoiceFeedback(
        token,
        'Feedback discarded. Returning to your lesson.',
        'skip'
      );
      return;
    }

    // Unclear reply -> safely re-prompt once, never send accidentally!
    this.feedbackConfirmRetries += 1;
    if (this.feedbackConfirmRetries <= 1) {
      const heardSnippet = spoken ? `I heard ${spoken}. ` : "I didn't catch that. ";
      this._promptVoiceFeedbackConfirmation(
        token,
        this.feedbackDraftText,
        `${heardSnippet}Please say confirm or yes to send your feedback, redo to record again, or cancel to discard.`
      );
    } else {
      debugLogger.log(
        'warn',
        'voice_feedback_cancelled_unclear',
        'Cancelled feedback safely after 2 unclear confirmation attempts'
      );
      this._finishAndResumeLessonAfterVoiceFeedback(
        token,
        "Didn't hear a clear confirmation, so I didn't send it. Returning to your lesson.",
        'skip'
      );
    }
  }

  async _finishAndResumeLessonAfterVoiceFeedback(token, closingSpeech, chimeType = 'complete') {
    if (!this.isActive || this.feedbackFlowToken !== token) return;
    if (this.feedbackIdleTimer) {
      clearTimeout(this.feedbackIdleTimer);
      this.feedbackIdleTimer = null;
    }
    this.playChime(chimeType);
    this._emitState('speaking', closingSpeech);
    await this._speakVoiceFeedbackPrompt(closingSpeech, token);
    if (!this.isActive || this.feedbackFlowToken !== token) return;

    this.feedbackMode = null;
    this.feedbackDraftText = '';
    this.feedbackEmptyRetries = 0;
    this.feedbackConfirmRetries = 0;
    this.feedbackSpeaking = false;

    if (this.wordTerminalActionLocked || this.intentionalClose || !this.currentWord || !this.lastLiveConfig) {
      return;
    }

    // Wait for Bluetooth A2DP speakers to finish playing `"Returning to your lesson."` before reopening
    // listening so the trailing word (`"lesson"`) never echoes back into the mic!
    if (this.audioRoutingMode === 'car_a2dp') {
      await new Promise((r) => setTimeout(r, 850));
      if (!this.isActive || this.feedbackFlowToken !== token || this.wordTerminalActionLocked || this.intentionalClose) {
        return;
      }
    }

    this._emitState('connecting', 'Resuming your lesson...');
    try {
      await this._openSocketWithFallbacks(
        this.currentWord,
        this.lastLiveConfig,
        this.wordTurns.length > 0,
        0
      );
    } catch (err) {
      debugLogger.log('error', 'voice_feedback_resume_failed', err.message || String(err));
      this._attemptAutoReconnect(1006, 'voice_feedback_resume');
    }
  }

  /**
   * Repeats ONLY the tutor's most recent completed prompt/question/correction and continues
   * from the current conversation phase — NEVER resetting back to Phase 1 unless the session
   * is currently at the initial Phase 1 English prompt!
   */
  repeatLastTutorPrompt(source = 'button') {
    if (!this.isActive || this.wordTerminalActionLocked || !this.currentWord) {
      return false;
    }
    if (this.feedbackMode === 'confirming' && this.feedbackDraftText) {
      this.playChime('ack');
      this._promptVoiceFeedbackConfirmation(this.feedbackFlowToken, this.feedbackDraftText);
      return true;
    }
    if (this.feedbackMode === 'dictating') {
      this.playChime('ack');
      this._promptVoiceFeedbackDictation(
        this.feedbackFlowToken,
        'Feedback mode. Speak your feedback after the tone, or say cancel.'
      );
      return true;
    }
    if (source === 'button' || String(source).startsWith('steering')) {
      this.playChime('ack');
    }

    this._pruneBlankTurns();
    let lastTutorText = '';
    let tutorTurnsCount = 0;
    for (const t of this.wordTurns) {
      if (t && t.role === 'tutor' && String(t.text || '').trim()) {
        tutorTurnsCount += 1;
        lastTutorText = String(t.text).trim();
      }
    }

    debugLogger.log(
      'info',
      'repeat_last_prompt',
      `Repeating last tutor prompt (${source}, tutorTurns=${tutorTurnsCount})`,
      {
        source,
        tutorTurnsCount,
        phase: debugLogger.context.phase || 1,
        turnExpectation: this.turnExpectation,
        lastTutorPreview: lastTutorText ? lastTutorText.slice(0, 80) : null
      }
    );

    const isBeyondInitialPrompt =
      Boolean(lastTutorText) &&
      (tutorTurnsCount > 1 ||
        this.turnExpectation !== 'translate' ||
        (debugLogger.context.phase || 1) >= 2);

    const repeatInstruction = isBeyondInitialPrompt
      ? `請直接用自然慢速的台灣華語，清楚重複你剛才最後對我說的那句話或問題：「${lastTutorText}」。絕對不要退回第一階段重新唸英文題目，重複完後請維持目前的練習進度繼續等待我回答！`
      : `Please read ONLY this English sentence aloud clearly at a natural pace, and nothing else:\n"${this.currentWord.english_prompt}"`;

    const fallbackSpeechText = isBeyondInitialPrompt
      ? lastTutorText
      : `${this.currentWord.english_prompt}`;

    this.sendTextCommand(repeatInstruction, {
      tag: 'repeat_last_prompt',
      statusText: 'Repeating last prompt...',
      discardPendingUser: true,
      fallbackSpeechText
    });
    return true;
  }

  _armCommandWatchdog(cmdSpec) {
    if (this.commandWatchdogTimer) {
      clearTimeout(this.commandWatchdogTimer);
    }
    const net = getNetworkSnapshot();
    const isSlowNet =
      (typeof net?.rttMs === 'number' && net.rttMs >= 150) ||
      net?.eff === '3g' ||
      net?.eff === '2g' ||
      net?.eff === 'slow-2g';
    // Match 2.5 Native Audio's real cellular TTFA (~2.0–5.5s) so Repeat Prompt doesn't
    // prematurely kill a healthy socket and rotate to 3.1-flash-live (different voice timbre)!
    const waitMs = isSlowNet ? 7800 : 6200;

    this.commandWatchdogTimer = setTimeout(() => {
      this.commandWatchdogTimer = null;
      if (
        !this.isActive ||
        this.wordTerminalActionLocked ||
        !this.commandAwaitingReply ||
        this.serverAckedCurrentUserTurn ||
        this.isTutorPlayingAudio()
      ) {
        return;
      }

      const attempt = (cmdSpec.retryCount || 0) + 1;
      if (attempt === 1 && this.currentWord && this.lastLiveConfig) {
        // Retry once on a clean primary (`2.5-native-1225`) socket first to preserve consistent voice!
        const nextOffset = 0;
        debugLogger.log(
          'warn',
          'button_command_timeout_retry',
          `No tutor audio ${waitMs}ms after ${cmdSpec.tag}; retrying on clean primary socket`,
          { tag: cmdSpec.tag, waitMs, nextOffset, net: getNetworkSnapshot() }
        );
        this.sendTextCommand(cmdSpec.text, {
          tag: cmdSpec.tag,
          statusText: cmdSpec.statusText,
          discardPendingUser: true,
          fallbackSpeechText: cmdSpec.fallbackSpeechText || null,
          _retryCount: 1,
          _retryOffset: nextOffset,
          _isAutoRetry: true
        });
        return;
      }

      this.commandAwaitingReply = false;
      this.tutorTurnActive = false;
      if (cmdSpec.fallbackSpeechText) {
        debugLogger.log(
          'warn',
          'repeat_fallback_tts',
          `Live socket unresponsive for ${cmdSpec.tag}; speaking cached prompt via browser TTS`,
          { tag: cmdSpec.tag, net: getNetworkSnapshot() }
        );
        this._emitState('speaking', 'Repeating last prompt...');
        this._speakBrowserFallbackIfAvailable(cmdSpec.fallbackSpeechText, () => {
          if (this.isActive && !this.wordTerminalActionLocked) {
            this._beginListeningTurn(null, false);
          }
        });
      } else {
        debugLogger.log(
          'warn',
          'button_command_gave_up',
          `Live socket unresponsive after retry for ${cmdSpec.tag}; resuming listening`,
          { tag: cmdSpec.tag, net: getNetworkSnapshot() }
        );
        this._beginListeningTurn('Ready — please speak in Mandarin', true);
      }
    }, waitMs);
  }

  /**
   * Sends a text command into the active Live session (e.g., if the user taps "Repeat" or "Hint").
   * Always opens a clean socket whenever ANY `realtimeInput.audio` has already streamed on the
   * current socket (on BOTH Gemini 2.5 and 3.1) or when a previous command is awaiting reply,
   * and arms a 3.8s watchdog timer with automatic clean-socket retry + TTS fallback.
   */
  sendTextCommand(text, options = {}) {
    if (!this.isActive || this.wordTerminalActionLocked) return;
    if (options.isHint) {
      this.usedHintInWord = true;
      if (!options._isAutoRetry) {
        this.playChime('ack');
      }
    }
    this._clearTurnTimers();
    this.replayInFlight = false;
    this.pendingManualForceOnConnect = false;

    if (options.discardPendingUser) {
      this.currentTurnUserTranscript = '';
      this.currentTurnInterimUserTranscript = '';
      this.idlePreRollBuffer = [];
      this.pausePreRollBuffer = [];
      this.currentTurnPcmChunks = [];
      this.unsentLivePcmQueue = [];
      this.lastCommittedPcmChunks = null;
      this.pendingCommittedReplayChunks = null;
      this._pruneBlankTurns();
    } else {
      this._commitPendingUserTranscriptToTurns();
    }

    this.stopPlaybackImmediately();
    this.isPhase1InitialTurn = false;
    this.silentTurnRetries = 0;
    this.listeningForUser = false;
    this.userSpokeInTurn = false;
    this.serverAckedCurrentUserTurn = false;
    this.tutorTurnActive = true;
    this.turnCommitPerfMs = performance.now();

    const tag = options.tag || 'user_button_command';
    const statusText = options.statusText || 'Requesting from tutor...';
    const cmdSpec = {
      text,
      tag,
      statusText,
      fallbackSpeechText: options.fallbackSpeechText || null,
      retryCount: options._retryCount || 0
    };

    const socketHealthyForDirectPrompt =
      !options._isAutoRetry &&
      Boolean(this.ws && this.ws.readyState === WebSocket.OPEN) &&
      (this.ws.bufferedAmount || 0) === 0 &&
      !this.hasSentRealtimeAudioOnSocket &&
      !this.hasUnflushedAudio &&
      !this.commandAwaitingReply &&
      !this.isReconnecting;

    if (socketHealthyForDirectPrompt) {
      this.commandAwaitingReply = true;
      this._emitState('connecting', statusText);
      this._sendPromptTurn(this.ws, this.activeModelId, text, tag);
      this._armCommandWatchdog(cmdSpec);
      return;
    }

    if (this.currentWord && this.lastLiveConfig) {
      this.commandAwaitingReply = false;
      this.pendingCustomPromptOnConnect = cmdSpec;
      this.isReconnecting = true;
      this._closeRawSocketOnly();
      this._emitState('connecting', statusText);
      this._openSocketWithFallbacks(
        this.currentWord,
        this.lastLiveConfig,
        this.wordTurns.length > 0,
        options._retryOffset || 0
      )
        .then(() => {
          this.isReconnecting = false;
        })
        .catch((err) => {
          this.isReconnecting = false;
          debugLogger.log('error', 'button_command_socket_failed', err.message || String(err));
          if (cmdSpec.fallbackSpeechText) {
            this._speakBrowserFallbackIfAvailable(cmdSpec.fallbackSpeechText, () => {
              if (this.isActive && !this.wordTerminalActionLocked) {
                this._beginListeningTurn(null, true);
              }
            });
          } else {
            this._attemptAutoReconnect(1006, tag);
          }
        });
    }
  }

  _enqueuePcm24kAudio(base64Data) {
    if (!base64Data) return { duration: 0, isAudible: false, rms: 0 };
    const binary = atob(base64Data);
    const byteLen = binary.length;
    const samples = byteLen >> 1;
    if (samples === 0) return { duration: 0, isAudible: false, rms: 0 };

    const float32 = new Float32Array(samples);
    let sumSq = 0;
    for (let i = 0; i < samples; i++) {
      const lo = binary.charCodeAt(i * 2);
      const hi = binary.charCodeAt(i * 2 + 1);
      let int16 = (hi << 8) | lo;
      if (int16 >= 0x8000) int16 -= 0x10000;
      const s = int16 / 32768.0;
      float32[i] = s;
      sumSq += s * s;
    }

    const rms = Math.sqrt(sumSq / samples);
    const duration = samples / 24000;
    const isAudible = rms >= 0.0015;

    if (!this.audioCtx) {
      return { duration, isAudible, rms };
    }

    if (this.audioCtx.state === 'suspended') {
      this.audioCtx.resume().catch(() => {});
    }

    // Skip scheduling leading pure-zero (`AAA=`) digital-silence chunks before real speech begins
    if (this.turnAudibleChunks === 0 && rms < 0.0004) {
      return { duration, isAudible: false, rms };
    }

    const audioBuffer = this.audioCtx.createBuffer(1, float32.length, 24000);
    audioBuffer.copyToChannel(float32, 0);

    const src = this.audioCtx.createBufferSource();
    src.buffer = audioBuffer;
    src.connect(this.audioCtx.destination);

    const nowPerf = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (this.lastAudioChunkPerfMs > 0) {
      const gapMs = Math.round(nowPerf - this.lastAudioChunkPerfMs);
      if (gapMs > this.turnMaxChunkGapMs) {
        this.turnMaxChunkGapMs = gapMs;
      }
    }
    this.lastAudioChunkPerfMs = nowPerf;

    const now = this.audioCtx.currentTime;
    if (this.nextPlayTime < now) {
      const net = getNetworkSnapshot();
      const rttMs = typeof net?.rttMs === 'number' ? net.rttMs : 0;
      const isDegradedCell =
        rttMs >= 250 || net?.eff === '3g' || net?.eff === '2g' || net?.eff === 'slow-2g';
      const isCellular = net?.type === 'cellular' || rttMs >= 100;
      const isMidTurnUnderrun = this.turnAudibleChunks > 0 || this.turnInitBufferMs !== null;
      // Adaptive jitter buffer: prevents Gemini 4 Live's ultra-fast streaming chunks from
      // stutter-stepping syllable-by-syllable during cellular packet jitter (rtt=150-450ms).
      let cushionSec = isMidTurnUnderrun
        ? isDegradedCell
          ? 0.36
          : isCellular
          ? 0.28
          : 0.18
        : isDegradedCell
        ? 0.32
        : isCellular
        ? 0.22
        : 0.10;
      if (!isMidTurnUnderrun && this.lastSentChimePerfMs > 0) {
        const sinceSentMs = nowPerf - this.lastSentChimePerfMs;
        if (sinceSentMs >= 0 && sinceSentMs < 150) {
          const chimeTailSec = (165 - sinceSentMs) / 1000;
          if (chimeTailSec > cushionSec) {
            cushionSec = chimeTailSec;
          }
        }
      }
      if (isMidTurnUnderrun) {
        this.turnPlaybackUnderruns += 1;
      } else {
        this.turnInitBufferMs = Math.round(cushionSec * 1000);
      }
      this.nextPlayTime = now + cushionSec;
    }

    src.start(this.nextPlayTime);
    this.nextPlayTime += audioBuffer.duration;
    this.activeSources.add(src);

    src.onended = () => {
      this.activeSources.delete(src);
    };

    return { duration: audioBuffer.duration, isAudible, rms };
  }

  _schedulePostPlaybackCallback(cb, padMs = 25) {
    if (!this.audioCtx) {
      cb();
      return;
    }
    const remainingSec = Math.max(0, this.nextPlayTime - this.audioCtx.currentTime);
    setTimeout(cb, Math.ceil(remainingSec * 1000) + padMs);
  }

  stopPlaybackImmediately() {
    for (const src of this.activeSources) {
      try {
        src.stop();
      } catch (_) {}
    }
    this.activeSources.clear();
    if (this.audioCtx) {
      this.nextPlayTime = this.audioCtx.currentTime;
    }
  }

  _closeRawSocketOnly() {
    this._clearTurnTimers();
    if (this.wsSetupTimeout) {
      clearTimeout(this.wsSetupTimeout);
      this.wsSetupTimeout = null;
    }
    this.hasUnflushedAudio = false;
    this.wsSetupCompleted = false;
    if (this.ws) {
      try {
        this.ws.onopen = null;
        this.ws.onclose = null;
        this.ws.onerror = null;
        this.ws.onmessage = null;
        this.ws.close();
      } catch (_) {}
      this.ws = null;
    }
  }

  closeCurrentWordSocket() {
    this._cancelInFlightRestAsr('word_socket_closed');
    this._cancelVoiceFeedbackFlow();
    this.intentionalClose = true;
    this.isActive = false;
    this.isReconnecting = false;
    this.listeningForUser = false;
    this.tutorTurnActive = false;
    this.userSpokeInTurn = false;
    this.replayInFlight = false;
    this.pendingManualForceOnConnect = false;
    this.commandAwaitingReply = false;
    this.pendingActionAfterPlayback = null;
    this.interruptedTutorPartialText = '';
    this.idlePreRollBuffer = [];
    this.pausePreRollBuffer = [];
    this.currentTurnPcmChunks = [];
    this.unsentLivePcmQueue = [];
    this.lastCommittedPcmChunks = null;
    this.pendingCommittedReplayChunks = null;
    this.pendingCustomPromptOnConnect = null;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this._closeRawSocketOnly();
    this.stopPlaybackImmediately();
  }

  /**
   * Starts a persistent, inaudible (`-90.3 dBFS` ±1 LSB) 12-second looping `<audio>` element.
   * On Chrome for Android, `WebAudio` (`AudioContext`) alone NEVER registers an Android OS
   * `MediaSessionCompat` or Bluetooth AVRCP listener — Chromium requires an active `HTMLMediaElement`
   * of duration >= 5 seconds (`MediaContentType::Persistent`) to route car steering-wheel & earbud
   * `previoustrack` / `nexttrack` / `play` / `pause` buttons to `navigator.mediaSession`.
   */
  async startMediaSessionAnchor() {
    if (
      typeof document === 'undefined' ||
      typeof Blob === 'undefined' ||
      typeof URL === 'undefined' ||
      typeof URL.createObjectURL !== 'function'
    ) {
      return false;
    }
    try {
      this.mediaAnchorIntentionallyPaused = false;
      if (!this.mediaAnchorBlobUrl) {
        const wavBytes = buildSilentWavBytes(12, 8000);
        const blob = new Blob([wavBytes], { type: 'audio/wav' });
        this.mediaAnchorBlobUrl = URL.createObjectURL(blob);
      }
      let created = false;
      if (!this.mediaAnchorAudio) {
        const el = document.createElement('audio');
        el.loop = true;
        el.preload = 'auto';
        el.volume = 1.0;
        el.muted = false;
        el.setAttribute('playsinline', '');
        el.setAttribute('aria-hidden', 'true');
        el.style.display = 'none';
        el.src = this.mediaAnchorBlobUrl;

        // Auto-recover if Android transiently pauses the anchor during a Bluetooth route/focus glitch,
        // while never fighting an intentional Pause triggered by the user or car Play/Pause button.
        el.addEventListener('pause', () => {
          setTimeout(() => {
            if (
              this.mediaAnchorAudio !== el ||
              this.mediaAnchorIntentionallyPaused ||
              !this.isActive ||
              !el.paused
            ) {
              return;
            }
            debugLogger.log(
              'warn',
              'media_anchor_unexpected_pause',
              'MediaSession anchor was unexpectedly paused by OS/Bluetooth; auto-resuming',
              { hidden: this._isDocumentHidden(), routingMode: this.audioRoutingMode }
            );
            el.play().catch(() => {});
          }, 250);
        });

        // Background-safe heartbeat driven by Chromium's media pipeline (continues even with screen off!):
        // keeps car AVRCP playback timer alive and immediately resumes AudioContext if suspended.
        el.addEventListener('timeupdate', () => {
          if (this.mediaAnchorAudio !== el || el.paused || this.mediaAnchorIntentionallyPaused) {
            return;
          }
          const now =
            typeof performance !== 'undefined' && typeof performance.now === 'function'
              ? performance.now()
              : Date.now();
          if (now - (this._lastAnchorPosSyncPerfMs || 0) < 2500) {
            return;
          }
          this._lastAnchorPosSyncPerfMs = now;
          if (
            this.isActive &&
            this.audioCtx &&
            this.audioCtx.state === 'suspended' &&
            typeof this.audioCtx.resume === 'function'
          ) {
            this.audioCtx.resume().catch(() => {});
          }
          if (
            typeof navigator !== 'undefined' &&
            'mediaSession' in navigator &&
            typeof navigator.mediaSession.setPositionState === 'function'
          ) {
            try {
              const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : 12;
              const pos = Math.max(0, Math.min(dur - 0.05, Number(el.currentTime) || 0));
              navigator.mediaSession.setPositionState({
                duration: dur,
                playbackRate: 1,
                position: pos
              });
            } catch (_) {}
          }
        });

        if (document.body) {
          document.body.appendChild(el);
        }
        this.mediaAnchorAudio = el;
        created = true;
      }
      if (this.mediaAnchorAudio.paused) {
        await this.mediaAnchorAudio.play();
      }
      if (created) {
        debugLogger.log(
          'info',
          'media_session_anchor_started',
          'Started 12s persistent MediaSession audio anchor for car/Bluetooth controls'
        );
      }
      return true;
    } catch (err) {
      debugLogger.log(
        'warn',
        'media_session_anchor_warn',
        `MediaSession anchor play deferred: ${err.message || err}`
      );
      return false;
    }
  }

  pauseMediaSessionAnchor() {
    this.mediaAnchorIntentionallyPaused = true;
    if (this.mediaAnchorAudio && !this.mediaAnchorAudio.paused) {
      try {
        this.mediaAnchorAudio.pause();
      } catch (_) {}
    }
  }

  stopMediaSessionAnchor() {
    this.mediaAnchorIntentionallyPaused = true;
    if (this.mediaAnchorAudio) {
      try {
        this.mediaAnchorAudio.pause();
        this.mediaAnchorAudio.removeAttribute('src');
        this.mediaAnchorAudio.load();
        if (this.mediaAnchorAudio.parentNode) {
          this.mediaAnchorAudio.parentNode.removeChild(this.mediaAnchorAudio);
        }
      } catch (_) {}
      this.mediaAnchorAudio = null;
    }
    if (this.mediaAnchorBlobUrl) {
      try {
        URL.revokeObjectURL(this.mediaAnchorBlobUrl);
      } catch (_) {}
      this.mediaAnchorBlobUrl = null;
    }
  }

  async destroyAll() {
    this.discardPrewarmedSocket('destroy_all');
    this.closeCurrentWordSocket();
    this.stopMediaSessionAnchor();
    this.releaseMicrophone('destroy_all');
    this.workletNode = null;
    this.workletLoaded = false;
    if (this.audioCtx) {
      try {
        await this.audioCtx.close();
      } catch (_) {}
      this.audioCtx = null;
    }
  }

  _computeRawRms(float32Samples) {
    let sum = 0;
    const step = 2;
    let count = 0;
    for (let i = 0; i < float32Samples.length; i += step) {
      const s = float32Samples[i];
      sum += s * s;
      count += 1;
    }
    return count > 0 ? Math.sqrt(sum / count) : 0;
  }

  _computeMicLevel(float32Samples) {
    const rms = this._computeRawRms(float32Samples);
    this.onAudioLevel(Math.min(1, rms * 5));
    return rms;
  }

  _downsampleAndEncodePcm16(buffer, inputRate, outputRate) {
    let samples = buffer;
    if (inputRate !== outputRate) {
      const ratio = inputRate / outputRate;
      const newLength = Math.round(buffer.length / ratio);
      samples = new Float32Array(newLength);
      for (let i = 0; i < newLength; i++) {
        const start = i * ratio;
        const end = start + ratio;
        const iStart = Math.floor(start);
        const iEnd = Math.min(buffer.length - 1, Math.ceil(end) - 1);
        let acc = 0;
        let count = 0;
        for (let j = iStart; j <= iEnd; j++) {
          acc += buffer[j];
          count += 1;
        }
        samples[i] = count > 0 ? acc / count : buffer[Math.min(buffer.length - 1, iStart)];
      }
    }

    const bytes = new Uint8Array(samples.length * 2);
    for (let i = 0; i < samples.length; i++) {
      const raw = samples[i];
      const abs = Math.abs(raw);
      // Transparent below 0.85; smooth C1 tanh soft-knee above 0.85 prevents harsh digital clipping on loud syllables
      const s =
        abs <= 0.85
          ? raw
          : (raw < 0 ? -1 : 1) * (0.85 + 0.14 * Math.tanh((abs - 0.85) / 0.14));
      const int16 = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
      bytes[i * 2] = int16 & 0xff;
      bytes[i * 2 + 1] = (int16 >> 8) & 0xff;
    }

    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }
}
