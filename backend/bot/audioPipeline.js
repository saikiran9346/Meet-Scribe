/**
 * MeetScribe Audio Pipeline 2.0
 *
 * Pure DSP, Adaptive VAD, Silence-Triggered Endpointing, WAV encoding,
 * and Whisper hallucination filtering helpers.
 */

const SAMPLE_RATE = 16000;
const BYTES_PER_SAMPLE = 2; // PCM16 (Int16)
const DEFAULT_CHUNK_BYTES = 4096 * BYTES_PER_SAMPLE; // 8192 bytes = 256ms at 16kHz

/**
 * Wraps raw mono PCM16 bytes in a standard 44-byte RIFF/WAVE header in memory.
 */
function pcm16ToWav(pcmBuffer, sampleRate = SAMPLE_RATE, numChannels = 1) {
  const byteRate = sampleRate * numChannels * BYTES_PER_SAMPLE;
  const blockAlign = numChannels * BYTES_PER_SAMPLE;
  const dataSize = pcmBuffer.length;
  const header = Buffer.alloc(44);

  header.write("RIFF", 0);
  header.writeUInt32LE(36 + dataSize, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16); // Subchunk1Size (PCM)
  header.writeUInt16LE(1, 20);  // AudioFormat = 1 (PCM)
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(16, 34); // BitsPerSample
  header.write("data", 36);
  header.writeUInt32LE(dataSize, 40);

  return Buffer.concat([header, pcmBuffer]);
}

/**
 * Computes RMS energy, mean absolute amplitude, and Zero-Crossing Rate (ZCR)
 * from a 16-bit little-endian PCM buffer.
 */
function computeAudioMetrics(pcmBuffer) {
  const numSamples = Math.floor((pcmBuffer?.length || 0) / BYTES_PER_SAMPLE);
  if (numSamples === 0) {
    return { rms: 0, meanAbs: 0, zcr: 0, numSamples: 0, durationMs: 0 };
  }

  let sumSq = 0;
  let sumAbs = 0;
  let zeroCrossings = 0;
  let prevSample = pcmBuffer.readInt16LE(0);

  for (let i = 0; i < numSamples * BYTES_PER_SAMPLE; i += BYTES_PER_SAMPLE) {
    const sample = pcmBuffer.readInt16LE(i);
    sumAbs += Math.abs(sample);
    sumSq += sample * sample;

    if (i > 0 && ((prevSample >= 0 && sample < 0) || (prevSample < 0 && sample >= 0))) {
      zeroCrossings++;
    }
    prevSample = sample;
  }

  const rms = Math.sqrt(sumSq / numSamples);
  const meanAbs = sumAbs / numSamples;
  const zcr = numSamples > 1 ? zeroCrossings / (numSamples - 1) : 0;
  const durationMs = (numSamples / SAMPLE_RATE) * 1000;

  return { rms, meanAbs, zcr, numSamples, durationMs };
}

/**
 * Adaptive Voice Activity Detector (RMS energy + Zero-Crossing Rate + adaptive noise floor).
 */
class AdaptiveVad {
  constructor(options = {}) {
    this.minRms = options.minRms ?? 180;
    this.noiseMultiplier = options.noiseMultiplier ?? 2.2;
    this.noiseFloorRms = options.initialNoiseFloor ?? 80;
    this.alpha = options.alpha ?? 0.15;
    this.minZcr = options.minZcr ?? 0.008;
    this.maxZcr = options.maxZcr ?? 0.55;
  }

  evaluate(pcmBuffer) {
    const metrics = computeAudioMetrics(pcmBuffer);
    if (metrics.numSamples === 0) {
      return { isSpeech: false, threshold: this.minRms, noiseFloorRms: this.noiseFloorRms, ...metrics };
    }

    const dynamicThreshold = Math.max(this.minRms, this.noiseFloorRms * this.noiseMultiplier);
    const hasSpeechEnergy = metrics.rms > dynamicThreshold;
    const hasSpeechZcr = metrics.zcr >= this.minZcr && metrics.zcr <= this.maxZcr;
    const isSpeech = hasSpeechEnergy && hasSpeechZcr;

    // Adapt ambient noise floor only during non-speech frames to avoid raising floor on loud speakers
    if (!isSpeech && metrics.rms > 0) {
      const updated = (1 - this.alpha) * this.noiseFloorRms + this.alpha * metrics.rms;
      this.noiseFloorRms = Math.max(40, Math.min(1000, updated));
    }

    return {
      isSpeech,
      threshold: dynamicThreshold,
      noiseFloorRms: this.noiseFloorRms,
      ...metrics,
    };
  }
}

/**
 * Backward-compatible helper using RMS+ZCR or simple energy threshold.
 */
function hasAudioActivity(pcmBuffer, threshold = 150) {
  const { rms, meanAbs, zcr, numSamples } = computeAudioMetrics(pcmBuffer);
  if (numSamples === 0) return false;
  return (rms > threshold || meanAbs > threshold) && zcr >= 0.005 && zcr <= 0.65;
}

/**
 * Silence-triggered audio segmenter with pre-roll and max-duration overlap tail.
 * Flushes complete utterances on trailing silence instead of cutting words at fixed intervals.
 */
class AudioSegmenter {
  constructor(options = {}) {
    this.vad = options.vad || new AdaptiveVad(options.vadOptions);
    this.minSpeechMs = options.minSpeechMs ?? 700;
    this.silenceFlushMs = options.silenceFlushMs ?? 500;
    this.maxSegmentMs = options.maxSegmentMs ?? 6000;
    this.preRollCount = options.preRollCount ?? 1;
    this.overlapCount = options.overlapCount ?? 1;

    this.preRollBuffer = [];
    this.speechChunks = [];
    this.speechMs = 0;
    this.trailingSilenceMs = 0;
    this.totalBufferedMs = 0;
  }

  /**
   * Ingest one PCM16 chunk. Returns an array of ready PCM16 segment Buffers (0 or 1).
   */
  pushChunk(chunk) {
    if (!chunk || chunk.length === 0) return [];
    const evalResult = this.vad.evaluate(chunk);
    const chunkMs = evalResult.durationMs || (chunk.length / BYTES_PER_SAMPLE / SAMPLE_RATE) * 1000;
    const segments = [];

    if (evalResult.isSpeech) {
      if (this.speechChunks.length === 0 && this.preRollBuffer.length > 0) {
        // Prepend pre-roll chunks so initial consonants aren't clipped
        this.speechChunks.push(...this.preRollBuffer);
        for (const p of this.preRollBuffer) {
          this.totalBufferedMs += (p.length / BYTES_PER_SAMPLE / SAMPLE_RATE) * 1000;
        }
        this.preRollBuffer = [];
      }

      this.speechChunks.push(chunk);
      this.speechMs += chunkMs;
      this.totalBufferedMs += chunkMs;
      this.trailingSilenceMs = 0;

      if (this.totalBufferedMs >= this.maxSegmentMs) {
        const segment = this._flush(true);
        if (segment) segments.push(segment);
      }
      return segments;
    }

    // Silent chunk
    if (this.speechChunks.length > 0) {
      this.speechChunks.push(chunk);
      this.totalBufferedMs += chunkMs;
      this.trailingSilenceMs += chunkMs;

      if (this.trailingSilenceMs >= this.silenceFlushMs) {
        if (this.speechMs >= this.minSpeechMs) {
          const segment = this._flush(false);
          if (segment) segments.push(segment);
        } else {
          // Too short (e.g., single cough/click) — discard
          this.reset();
        }
      } else if (this.totalBufferedMs >= this.maxSegmentMs) {
        const segment = this._flush(false);
        if (segment) segments.push(segment);
      }
    } else {
      this.preRollBuffer.push(chunk);
      if (this.preRollBuffer.length > this.preRollCount) {
        this.preRollBuffer.shift();
      }
    }

    return segments;
  }

  /**
   * Flushes remaining buffered speech (e.g., when meeting stops).
   */
  flushPending() {
    if (this.speechChunks.length > 0 && this.speechMs >= this.minSpeechMs / 2) {
      return this._flush(false);
    }
    this.reset();
    return null;
  }

  _flush(keepOverlap) {
    if (this.speechChunks.length === 0) return null;
    const combined = Buffer.concat(this.speechChunks);
    const tail = keepOverlap && this.overlapCount > 0
      ? this.speechChunks.slice(-this.overlapCount)
      : [];

    this.reset();
    if (tail.length > 0) {
      this.preRollBuffer = tail;
    }
    return combined;
  }

  reset() {
    this.preRollBuffer = [];
    this.speechChunks = [];
    this.speechMs = 0;
    this.trailingSilenceMs = 0;
    this.totalBufferedMs = 0;
  }
}

const HALLUCINATION_PHRASES = [
  "thank you",
  "thanks for watching",
  "subtitles by",
  "translated by",
  "subscribe to my channel",
  "bye",
  "you",
  "the end",
  "i'm sorry",
  "thank you for watching",
  "please subscribe",
];

/**
 * Filters common Whisper silence hallucinations and degenerate word-repetition loops.
 */
function isWhisperHallucination(text) {
  if (!text || typeof text !== "string") return true;
  const cleaned = text.toLowerCase().trim().replace(/[.,!?"'…]+/g, "").trim();
  if (cleaned.length <= 1) return true;
  if (HALLUCINATION_PHRASES.includes(cleaned)) return true;

  // Catch repetitive single-word loops such as "you you you you"
  const words = cleaned.split(/\s+/);
  if (words.length >= 3 && new Set(words).size === 1) {
    return true;
  }

  return false;
}

module.exports = {
  SAMPLE_RATE,
  BYTES_PER_SAMPLE,
  DEFAULT_CHUNK_BYTES,
  pcm16ToWav,
  computeAudioMetrics,
  AdaptiveVad,
  hasAudioActivity,
  AudioSegmenter,
  isWhisperHallucination,
};
