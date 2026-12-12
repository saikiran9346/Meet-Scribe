/**
 * MeetScribe Backend — Audio Pipeline 2.0 Unit Tests
 *
 * Tests 44-byte RIFF/WAVE encoding, RMS+ZCR Adaptive VAD,
 * silence-triggered endpointing, overlap splitting, and hallucination filtering.
 */
const {
  SAMPLE_RATE,
  DEFAULT_CHUNK_BYTES,
  pcm16ToWav,
  computeAudioMetrics,
  AdaptiveVad,
  hasAudioActivity,
  AudioSegmenter,
  isWhisperHallucination,
} = require("../bot/audioPipeline");

function makeSilenceChunk(bytes = DEFAULT_CHUNK_BYTES) {
  return Buffer.alloc(bytes, 0);
}

function makeSineChunk(freqHz = 440, amplitude = 4000, numSamples = 4096) {
  const buf = Buffer.alloc(numSamples * 2);
  for (let i = 0; i < numSamples; i++) {
    const val = Math.round(amplitude * Math.sin((2 * Math.PI * freqHz * i) / SAMPLE_RATE));
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, val)), i * 2);
  }
  return buf;
}

describe("WAV Header & PCM Metrics", () => {
  test("pcm16ToWav prepends valid 44-byte RIFF/WAVE PCM16 16kHz mono header", () => {
    const pcm = makeSineChunk(440, 2000, 1600); // 100ms
    const wav = pcm16ToWav(pcm, 16000, 1);

    expect(wav.length).toBe(44 + pcm.length);
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wav.readUInt32LE(4)).toBe(36 + pcm.length);
    expect(wav.toString("ascii", 8, 12)).toBe("WAVE");
    expect(wav.readUInt16LE(20)).toBe(1);      // PCM format
    expect(wav.readUInt16LE(22)).toBe(1);      // mono
    expect(wav.readUInt32LE(24)).toBe(16000);  // sampleRate
    expect(wav.readUInt32LE(28)).toBe(32000);  // byteRate = 16000 * 1 * 2
    expect(wav.readUInt16LE(34)).toBe(16);     // bitsPerSample
    expect(wav.toString("ascii", 36, 40)).toBe("data");
    expect(wav.readUInt32LE(40)).toBe(pcm.length);
  });

  test("computeAudioMetrics rejects pure silence and detects speech-band sine wave", () => {
    const silence = computeAudioMetrics(makeSilenceChunk());
    expect(silence.rms).toBe(0);
    expect(silence.zcr).toBe(0);

    const speech = computeAudioMetrics(makeSineChunk(300, 3500));
    expect(speech.rms).toBeGreaterThan(2000);
    expect(speech.zcr).toBeGreaterThan(0.02);
    expect(speech.durationMs).toBeCloseTo(256, 1);
  });
});

describe("Adaptive VAD & Hallucination Filtering", () => {
  test("AdaptiveVad rejects silence and constant DC offset while detecting speech", () => {
    const vad = new AdaptiveVad();
    expect(vad.evaluate(makeSilenceChunk()).isSpeech).toBe(false);

    // Constant DC offset (loud but ZCR = 0, not speech)
    const dc = Buffer.alloc(DEFAULT_CHUNK_BYTES);
    for (let i = 0; i < dc.length; i += 2) dc.writeInt16LE(2000, i);
    expect(vad.evaluate(dc).isSpeech).toBe(false);

    // Speech-frequency tone
    expect(vad.evaluate(makeSineChunk(350, 3000)).isSpeech).toBe(true);
    expect(hasAudioActivity(makeSineChunk(350, 3000))).toBe(true);
  });

  test("AdaptiveVad raises dynamic noise floor during moderate steady background noise", () => {
    const vad = new AdaptiveVad({ initialNoiseFloor: 80, minRms: 150, noiseMultiplier: 2.2 });
    const bgHum = makeSineChunk(200, 300); // RMS ~212 -> initial frame might trigger if threshold < 212
    const initialFloor = vad.noiseFloorRms;

    // Feed quiet ambient noise (RMS ~120) several times to adapt floor smoothly
    const quiet = makeSineChunk(200, 170);
    for (let i = 0; i < 10; i++) {
      vad.evaluate(quiet);
    }
    expect(vad.noiseFloorRms).toBeGreaterThan(initialFloor);
    expect(vad.evaluate(makeSineChunk(400, 3000)).isSpeech).toBe(true);
    expect(bgHum.length).toBe(DEFAULT_CHUNK_BYTES);
  });

  test("isWhisperHallucination catches common Whisper phantom phrases and repetition loops", () => {
    expect(isWhisperHallucination("")).toBe(true);
    expect(isWhisperHallucination("Thank you.")).toBe(true);
    expect(isWhisperHallucination("Thanks for watching!")).toBe(true);
    expect(isWhisperHallucination("you you you you")).toBe(true);
    expect(isWhisperHallucination("Let's deploy the API tonight.")).toBe(false);
  });
});

describe("Silence-Triggered AudioSegmenter", () => {
  test("Flushes utterance on trailing silence instead of fixed 3s boundary", () => {
    const seg = new AudioSegmenter({
      minSpeechMs: 500,
      silenceFlushMs: 500,
      maxSegmentMs: 6000,
      preRollCount: 1,
    });

    const silence = makeSilenceChunk();
    const speech = makeSineChunk(350, 3500);

    // Pre-roll silence
    expect(seg.pushChunk(silence)).toEqual([]);
    // 3 speech chunks = 768ms (>= 500ms minSpeechMs)
    expect(seg.pushChunk(speech)).toEqual([]);
    expect(seg.pushChunk(speech)).toEqual([]);
    expect(seg.pushChunk(speech)).toEqual([]);

    // 1st silent chunk (256ms < 500ms) -> keep buffering
    expect(seg.pushChunk(silence)).toEqual([]);

    // 2nd silent chunk (512ms >= 500ms) -> flushes complete utterance (1 pre-roll + 3 speech + 2 silence = 6 chunks)
    const flushed = seg.pushChunk(silence);
    expect(flushed.length).toBe(1);
    expect(flushed[0].length).toBe(6 * DEFAULT_CHUNK_BYTES);
  });

  test("Force-flushes long continuous speech at maxSegmentMs and keeps overlap tail", () => {
    const seg = new AudioSegmenter({
      minSpeechMs: 500,
      silenceFlushMs: 500,
      maxSegmentMs: 1000, // 4 chunks = 1024ms
      overlapCount: 1,
    });

    const speech = makeSineChunk(350, 3500);
    expect(seg.pushChunk(speech)).toEqual([]);
    expect(seg.pushChunk(speech)).toEqual([]);
    expect(seg.pushChunk(speech)).toEqual([]);
    const flushed = seg.pushChunk(speech);

    expect(flushed.length).toBe(1);
    expect(flushed[0].length).toBe(4 * DEFAULT_CHUNK_BYTES);
    // Overlap tail preserved in preRollBuffer for next phrase
    expect(seg.preRollBuffer.length).toBe(1);
  });

  test("flushPending drains trailing speech when meeting stops", () => {
    const seg = new AudioSegmenter({ minSpeechMs: 600 });
    const speech = makeSineChunk(350, 3500);
    seg.pushChunk(speech);
    seg.pushChunk(speech); // 512ms >= minSpeechMs/2

    const finalBuf = seg.flushPending();
    expect(finalBuf).not.toBeNull();
    expect(finalBuf.length).toBe(2 * DEFAULT_CHUNK_BYTES);
  });
});
