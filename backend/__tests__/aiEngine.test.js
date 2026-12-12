/**
 * MeetScribe Backend — AI Engine 2.0 Tests
 *
 * Validates Hybrid BM25 + TF-IDF + RRF RAG retrieval, Map-Reduce long-transcript
 * summarization, JSON schema normalization, and Firestore-persisted sliding-window chat memory.
 */
const request = require("supertest");
const app = require("../app");
const {
  tokenize,
  buildMeetingChunks,
  retrieveRelevantChunks,
} = require("../services/ragService");
const {
  summarizeTranscript,
  normalizeSummarySchema,
  chunkTranscriptEntries,
  chatWithMeeting,
  chatAcrossAllMeetings,
  clearChatSession,
} = require("../services/langchainService");
const { saveMeeting } = require("../services/storageService");

const AUTH_USER_A = { Authorization: "Bearer test-token-user-a" };

function buildSampleMeetings() {
  return [
    {
      sessionId: "m-auth-1",
      title: "Authentication & Redis Scaling Review",
      createdAt: "2026-10-01T10:00:00.000Z",
      summary: {
        title: "Authentication & Redis Scaling Review",
        overview: "Discussed JWT verification and moving socket state to Redis.",
        keyDecisions: ["Adopt Redis adapter for Socket.IO scaling"],
        actionItems: [{ task: "Configure Redis Pub/Sub", owner: "Rahul", priority: "high" }],
        speakerBreakdown: [{ speaker: "Rahul", summary: "Proposed Redis adapter." }],
      },
      transcript: [
        { speaker: "Rahul", text: "We should add a Redis adapter for horizontal scaling.", timestamp: "2026-10-01T10:01:00.000Z" },
        { speaker: "Priya", text: "Also verify Firebase tokens on the WebSocket handshake.", timestamp: "2026-10-01T10:02:00.000Z" },
      ],
    },
    {
      sessionId: "m-ml-2",
      title: "Groq Whisper VAD Tuning",
      createdAt: "2026-10-05T10:00:00.000Z",
      summary: {
        title: "Groq Whisper VAD Tuning",
        overview: "Tuned silence endpointing and RMS energy thresholds.",
        keyDecisions: ["Use 500ms trailing silence threshold"],
        actionItems: [{ task: "Add ZCR check for hum rejection", owner: "Ananya", priority: "medium" }],
        speakerBreakdown: [{ speaker: "Ananya", summary: "Led VAD benchmarking." }],
      },
      transcript: Array.from({ length: 15 }, (_, idx) => ({
        speaker: idx % 2 === 0 ? "Ananya" : "Vikram",
        text: idx === 12
          ? "Specifically, the 44-byte RIFF header runs at 16kHz mono PCM16."
          : `Audio pipeline tuning note number ${idx + 1}.`,
        timestamp: "2026-10-05T10:05:00.000Z",
      })),
    },
  ];
}

describe("Hybrid BM25 + TF-IDF + RRF RAG Service", () => {
  test("tokenize filters stopwords and extracts unigrams + bigrams", () => {
    const tokens = tokenize("What action items did Rahul take on Redis?");
    expect(tokens).toContain("action");
    expect(tokens).toContain("items");
    expect(tokens).toContain("action_items");
    expect(tokens).not.toContain("what");
    expect(tokens).not.toContain("did");
  });

  test("buildMeetingChunks builds summary and overlapping transcript chunks", () => {
    const meetings = buildSampleMeetings();
    const chunks = buildMeetingChunks(meetings, { entriesPerChunk: 10, overlapEntries: 2 });
    const summaryChunks = chunks.filter((c) => c.type === "summary");
    const transcriptChunks = chunks.filter((c) => c.type === "transcript");

    expect(summaryChunks.length).toBe(2);
    // m-auth-1 has 2 entries (1 chunk), m-ml-2 has 15 entries (2 chunks with overlap)
    expect(transcriptChunks.length).toBe(3);
  });

  test("retrieveRelevantChunks surfaces matching verbatim transcript & summary passages", () => {
    const meetings = buildSampleMeetings();
    const results = retrieveRelevantChunks("44-byte RIFF header 16kHz PCM16", meetings, {
      topK: 4,
      maxContextChars: 12000,
    });

    expect(results.length).toBeGreaterThan(0);
    expect(results[0].sessionId).toBe("m-ml-2");
    expect(results[0].content).toContain("RIFF header");
  });

  test("retrieveRelevantChunks respects context character budget", () => {
    const meetings = buildSampleMeetings();
    const results = retrieveRelevantChunks("Redis Whisper tuning", meetings, {
      topK: 10,
      maxContextChars: 600,
    });

    expect(results.length).toBe(1);
  });
});

describe("Map-Reduce Summarization & Schema Normalization", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test("normalizeSummarySchema repairs malformed or partial JSON cleanly", () => {
    const normalized = normalizeSummarySchema({
      title: "",
      sentiment: "UNKNOWN",
      actionItems: [{ task: "Fix CI", priority: "INVALID" }, { owner: "Nobody" }],
    });

    expect(normalized.title).toBe("Meeting Summary");
    expect(normalized.sentiment).toBe("neutral");
    expect(normalized.actionItems).toEqual([{ task: "Fix CI", owner: "Team", priority: "medium" }]);
    expect(Array.isArray(normalized.keyDecisions)).toBe(true);
    expect(Array.isArray(normalized.speakerBreakdown)).toBe(true);
  });

  test("summarizeTranscript triggers Map-Reduce pipeline for long (>14k char) transcripts", async () => {
    const longEntries = Array.from({ length: 160 }, (_, i) => ({
      speaker: i % 2 === 0 ? "Priya" : "Rahul",
      text: `Detailed engineering discussion point #${i + 1} covering microservice latency, database indexing, and deployment rollbacks in production.`,
      timestamp: new Date().toISOString(),
    }));

    const chunks = chunkTranscriptEntries(longEntries, 10000, 2);
    expect(chunks.length).toBeGreaterThan(1);

    const origFetch = global.fetch;
    let chatCallCount = 0;

    global.fetch = jest.fn(async (url, opts) => {
      if (String(url).includes("/models")) {
        return { ok: true, json: async () => ({ data: [{ id: "llama-3.3-70b-versatile" }] }) };
      }

      chatCallCount++;
      const body = JSON.parse(opts.body);
      const isReduce = body.messages[0].content.includes("synthesizing");

      const content = isReduce
        ? JSON.stringify({
            title: "Production Architecture Deep Dive",
            overview: "Unified executive summary across all segments.",
            keyDecisions: ["Index Postgres queries", "Enable canary rollbacks"],
            actionItems: [{ task: "Benchmark p99 latency", owner: "Rahul", priority: "high" }],
            speakerBreakdown: [{ speaker: "Priya", summary: "Drove architecture review." }],
            sentiment: "positive",
            sentimentReason: "Clear roadmap.",
            duration: "90 mins",
          })
        : JSON.stringify({
            segmentOverview: "Segment discussed indexing and rollbacks.",
            keyDecisions: ["Index Postgres queries"],
            actionItems: [{ task: "Benchmark p99 latency", owner: "Rahul", priority: "high" }],
            speakerBreakdown: [{ speaker: "Priya", summary: "Drove segment." }],
            sentiment: "positive",
          });

      return { ok: true, json: async () => ({ choices: [{ message: { content } }] }) };
    });

    try {
      const summary = await summarizeTranscript(longEntries);
      // chunks.length Map calls + 1 Reduce call
      expect(chatCallCount).toBe(chunks.length + 1);
      expect(summary.title).toBe("Production Architecture Deep Dive");
      expect(summary.keyDecisions).toContain("Enable canary rollbacks");
    } finally {
      global.fetch = origFetch;
    }
  });
});

describe("Firestore-Persisted Sliding-Window Chat & Global RAG Chat", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test("Per-meeting chat persists history to Firestore across server restarts and bounds LLM window", async () => {
    const sessionId = "chat-persist-001";
    await saveMeeting(
      "user-a",
      sessionId,
      { title: "Sprint Planning", overview: "Assigned API tasks." },
      [{ speaker: "Alice", text: "Bob will own the billing webhook fix.", timestamp: new Date().toISOString() }],
      { status: "saved" }
    );

    const origFetch = global.fetch;
    let lastSentMessagesCount = 0;

    global.fetch = jest.fn(async (url, opts) => {
      if (String(url).includes("/models")) {
        return { ok: true, json: async () => ({ data: [{ id: "llama-3.3-70b-versatile" }] }) };
      }
      const body = JSON.parse(opts.body);
      lastSentMessagesCount = body.messages.length;
      return {
        ok: true,
        json: async () => ({ choices: [{ message: { content: "Bob owns the billing webhook fix." } }] }),
      };
    });

    try {
      // Seed 7 turns (14 messages) to verify sliding window caps LLM payload to 10 history + system + new user = 12
      for (let t = 0; t < 7; t++) {
        await request(app)
          .post(`/api/meetings/${sessionId}/chat`)
          .set(AUTH_USER_A)
          .send({ message: `Question ${t + 1}` });
      }
      expect(lastSentMessagesCount).toBe(12); // 1 system + 10 windowed history + 1 current user

      // Simulate server restart by clearing RAM chatSessions Map
      clearChatSession(sessionId);

      // GET /chat should re-hydrate persisted turns from Firestore
      const histRes = await request(app)
        .get(`/api/meetings/${sessionId}/chat`)
        .set(AUTH_USER_A);

      expect(histRes.statusCode).toBe(200);
      expect(histRes.body.messages.length).toBe(14);
      expect(histRes.body.messages[0].content).toBe("Question 1");
    } finally {
      global.fetch = origFetch;
    }
  });

  test("chatAcrossAllMeetings uses RAG retrieval and returns referencedMeetings", async () => {
    const origFetch = global.fetch;
    global.fetch = jest.fn(async (url) => {
      if (String(url).includes("/models")) {
        return { ok: true, json: async () => ({ data: [{ id: "llama-3.3-70b-versatile" }] }) };
      }
      return {
        ok: true,
        json: async () => ({
          choices: [
            {
              message: {
                content: 'In **[Meeting: "Groq Whisper VAD Tuning" (Oct 5)]**, the team selected a 500ms silence threshold.',
              },
            },
          ],
        }),
      };
    });

    try {
      const result = await chatAcrossAllMeetings(
        "What silence threshold did we pick for VAD?",
        [],
        buildSampleMeetings()
      );
      expect(result.retrievedCount).toBeGreaterThan(0);
      expect(result.referencedMeetings.some((m) => m.sessionId === "m-ml-2")).toBe(true);
    } finally {
      global.fetch = origFetch;
    }
  });
});
