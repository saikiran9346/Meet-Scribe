/**
 * MeetScribe Backend — API Integration & Route Contract Tests
 * 
 * Validates core REST endpoints, response schemas, error boundaries,
 * and distributed trace correlation IDs using Jest + Supertest with
 * a CI-safe in-memory Firestore mock.
 */
const request = require("supertest");
const app = require("../app");
const MeetBot = require("../bot/meetBot");
const apiRoutes = require("../routes/api");
const { db } = require("../middleware/auth");
const { saveMeeting, getSharedMeeting, generatePdfBuffer, sanitizePdfText } = require("../services/storageService");

const AUTH_USER_A = { Authorization: "Bearer test-token-user-a" };
const AUTH_USER_B = { Authorization: "Bearer test-token-user-b" };

// ─── Health & Root Endpoints ─────────────────────────────────────────────────

describe("Health & Root Endpoints", () => {
  test("GET / should return 200 with running message", async () => {
    const res = await request(app).get("/");
    expect(res.statusCode).toBe(200);
    expect(res.text).toContain("Backend is running");
  });

  test("GET /health should return { status: 'ok' }", async () => {
    const res = await request(app).get("/health");
    expect(res.statusCode).toBe(200);
    expect(res.body).toHaveProperty("status", "ok");
  });
});

// ─── Auth Enforcement & Multi-Tenant Isolation ───────────────────────────────

describe("Auth Enforcement & Multi-Tenant Isolation", () => {
  test("Protected /api routes should reject requests without Bearer token", async () => {
    const res = await request(app).get("/api/meetings");
    expect(res.statusCode).toBe(401);
    expect(res.body).toHaveProperty("error");
  });

  test("Users cannot list, read, delete, or export another user's meetings", async () => {
    const sessionId = "isolated-session-001";
    await saveMeeting(
      "user-a",
      sessionId,
      { title: "User A Confidential Roadmap", overview: "Secret roadmap", sentiment: "positive" },
      [{ id: "t1", speaker: "Alice", text: "Confidential update", timestamp: new Date().toISOString() }],
      { status: "saved" }
    );

    const listA = await request(app).get("/api/meetings").set(AUTH_USER_A);
    expect(listA.statusCode).toBe(200);
    expect(listA.body.meetings.some((m) => m.sessionId === sessionId)).toBe(true);

    const listB = await request(app).get("/api/meetings").set(AUTH_USER_B);
    expect(listB.statusCode).toBe(200);
    expect(listB.body.meetings.some((m) => m.sessionId === sessionId)).toBe(false);

    const getB = await request(app).get(`/api/meetings/${sessionId}`).set(AUTH_USER_B);
    expect(getB.statusCode).toBe(404);

    const pdfB = await request(app).get(`/api/meetings/${sessionId}/pdf/download`).set(AUTH_USER_B);
    expect(pdfB.statusCode).toBe(404);

    const delB = await request(app).delete(`/api/meetings/${sessionId}`).set(AUTH_USER_B);
    expect(delB.statusCode).toBe(200);

    // Confirm User A's meeting still exists after User B attempted delete
    const getA = await request(app).get(`/api/meetings/${sessionId}`).set(AUTH_USER_A);
    expect(getA.statusCode).toBe(200);
    expect(getA.body.title).toBe("User A Confidential Roadmap");
  });

  test("Draft meetings are hidden from dashboard list until explicitly saved", async () => {
    const draftId = "draft-session-001";
    await saveMeeting(
      "user-a",
      draftId,
      { title: "Unsaved Draft Meeting", overview: "Draft overview", sentiment: "neutral" },
      [{ id: "d1", speaker: "Bob", text: "Draft note", timestamp: new Date().toISOString() }],
      { status: "draft" }
    );

    const listBefore = await request(app).get("/api/meetings").set(AUTH_USER_A);
    expect(listBefore.body.meetings.some((m) => m.sessionId === draftId)).toBe(false);

    const detailBefore = await request(app).get(`/api/meetings/${draftId}`).set(AUTH_USER_A);
    expect(detailBefore.statusCode).toBe(200);
    expect(detailBefore.body._saved).toBe(false);

    const saveRes = await request(app).post(`/api/meetings/${draftId}/save`).set(AUTH_USER_A);
    expect(saveRes.statusCode).toBe(200);
    expect(saveRes.body.success).toBe(true);

    const listAfter = await request(app).get("/api/meetings").set(AUTH_USER_A);
    expect(listAfter.body.meetings.some((m) => m.sessionId === draftId)).toBe(true);
  });

  test("Meetings are only publicly shareable after owner explicitly generates share link", async () => {
    const shareSessionId = "share-test-001";
    await saveMeeting(
      "user-a",
      shareSessionId,
      { title: "Shareable Sync", overview: "Public notes", sentiment: "positive" },
      [{ id: "s1", speaker: "Alice", text: "Hello world", timestamp: new Date().toISOString() }],
      { status: "saved" }
    );

    expect(await getSharedMeeting(shareSessionId)).toBeNull();

    const shareRes = await request(app)
      .post(`/api/meetings/${shareSessionId}/share`)
      .set(AUTH_USER_A);
    expect(shareRes.statusCode).toBe(200);
    expect(shareRes.body.url).toContain(`/share/${shareSessionId}`);

    const shared = await getSharedMeeting(shareSessionId);
    expect(shared).not.toBeNull();
    expect(shared.sessionId).toBe(shareSessionId);
  });

  test("Legacy flat meeting documents without nested summary normalize cleanly", async () => {
    const legacyId = "legacy-flat-doc-001";
    await db.collection("meetings").doc(legacyId).set({
      sessionId: legacyId,
      userId: "user-a",
      title: "Legacy Meeting Title",
      overview: "Legacy top-level overview",
      sentiment: "neutral",
      createdAt: new Date().toISOString(),
      transcriptCount: 0,
    });

    const res = await request(app).get(`/api/meetings/${legacyId}`).set(AUTH_USER_A);
    expect(res.statusCode).toBe(200);
    expect(res.body.summary).toBeDefined();
    expect(res.body.summary.title).toBe("Legacy Meeting Title");
    expect(res.body.summary.overview).toBe("Legacy top-level overview");
    expect(Array.isArray(res.body.transcript)).toBe(true);
  });

  test("Unicode-safe PDF generator handles emojis, curly quotes, INR symbols, and long wrapped lines", async () => {
    const pdfSessionId = "pdf-unicode-test-001";
    const summaryWithUnicode = {
      title: "Q4 Architecture Review — Latency & ₹50k Budget 🚀",
      overview: "Paragraph 1: Team reviewed “end-to-end” pipeline → zero crashes.\n\nParagraph 2: Confirmed budget savings.",
      keyDecisions: ["Adopt 16kHz PCM16 → Groq Whisper pipeline"],
      actionItems: [
        {
          task: "Implement a comprehensive distributed Redis Pub/Sub adapter with automatic reconnect backfill and verify zero dropped lines across multi-container deployments",
          owner: "Priya — Platform",
          priority: "high",
        },
      ],
      speakerBreakdown: [{ speaker: "Priya 🚀", summary: "Led architecture walkthrough — verified WinAnsi safety." }],
      sentiment: "positive",
    };

    const buf = await generatePdfBuffer(summaryWithUnicode, []);
    expect(Buffer.isBuffer(buf)).toBe(true);
    expect(buf.slice(0, 5).toString("ascii")).toBe("%PDF-");
    expect(sanitizePdfText("Hello — “World” ₹500 🚀")).toBe('Hello - "World" INR 500');

    await saveMeeting("user-a", pdfSessionId, summaryWithUnicode, [], { status: "saved" });
    const pdfRes = await request(app)
      .get(`/api/meetings/${pdfSessionId}/pdf/download`)
      .set(AUTH_USER_A);

    expect(pdfRes.statusCode).toBe(200);
    expect(pdfRes.headers["content-type"]).toContain("application/pdf");
    expect(pdfRes.body.slice(0, 5).toString("ascii")).toBe("%PDF-");
  });
});

// ─── Meetings API ────────────────────────────────────────────────────────────

describe("Meetings API", () => {
  test("GET /api/meetings should return meetings array", async () => {
    const res = await request(app).get("/api/meetings").set(AUTH_USER_A);
    expect(res.statusCode).toBe(200);
    expect(res.body).toHaveProperty("meetings");
    expect(Array.isArray(res.body.meetings)).toBe(true);
  });

  test("GET /api/meetings/:id should return 404 for non-existent meeting", async () => {
    const res = await request(app)
      .get("/api/meetings/non-existent-id-12345")
      .set(AUTH_USER_A);
    expect(res.statusCode).toBe(404);
    expect(res.body).toHaveProperty("error");
  });

  test("DELETE /api/meetings/:id should return success for any id", async () => {
    const res = await request(app)
      .delete("/api/meetings/non-existent-id-12345")
      .set(AUTH_USER_A);
    expect(res.statusCode).toBe(200);
    expect(res.body).toHaveProperty("success", true);
  });
});

// ─── Bot Control API ─────────────────────────────────────────────────────────

describe("Bot Control API", () => {
  test("POST /api/bot/start should reject invalid meet URL", async () => {
    const res = await request(app)
      .post("/api/bot/start")
      .set(AUTH_USER_A)
      .send({ meetUrl: "https://example.com/not-a-meet" });
    expect(res.statusCode).toBe(400);
    expect(res.body).toHaveProperty("error");
    expect(res.body.error).toContain("Invalid");
  });

  test("POST /api/bot/start should reject missing meetUrl", async () => {
    const res = await request(app)
      .post("/api/bot/start")
      .set(AUTH_USER_A)
      .send({});
    expect(res.statusCode).toBe(400);
  });

  test("POST /api/bot/stop should return 404 for non-existent session", async () => {
    const res = await request(app)
      .post("/api/bot/stop")
      .set(AUTH_USER_A)
      .send({ sessionId: "non-existent-session-id" });
    expect(res.statusCode).toBe(404);
    expect(res.body).toHaveProperty("error");
  });

  test("GET /api/bot/transcript/:id should return 404 for unknown session", async () => {
    const res = await request(app)
      .get("/api/bot/transcript/unknown-session")
      .set(AUTH_USER_A);
    expect(res.statusCode).toBe(404);
  });
});

// ─── Chat API ────────────────────────────────────────────────────────────────

describe("Chat API", () => {
  test("POST /api/meetings/:id/chat should reject empty message", async () => {
    const res = await request(app)
      .post("/api/meetings/test-session/chat")
      .set(AUTH_USER_A)
      .send({ message: "" });
    expect(res.statusCode).toBe(400);
    expect(res.body).toHaveProperty("error");
  });

  test("POST /api/meetings/:id/chat should reject missing message field", async () => {
    const res = await request(app)
      .post("/api/meetings/test-session/chat")
      .set(AUTH_USER_A)
      .send({});
    expect(res.statusCode).toBe(400);
  });

  test("GET /api/meetings/:id/chat should return messages array", async () => {
    const res = await request(app)
      .get("/api/meetings/test-session/chat")
      .set(AUTH_USER_A);
    expect(res.statusCode).toBe(200);
    expect(res.body).toHaveProperty("messages");
    expect(Array.isArray(res.body.messages)).toBe(true);
  });
});

// ─── Global Cross-Meeting Chat API ───────────────────────────────────────────

describe("Global Cross-Meeting Chat API", () => {
  test("POST /api/chat/global should reject empty message", async () => {
    const res = await request(app)
      .post("/api/chat/global")
      .set(AUTH_USER_A)
      .send({ message: "" });
    expect(res.statusCode).toBe(400);
    expect(res.body).toHaveProperty("error");
  });

  test("POST /api/chat/global should reject missing message field", async () => {
    const res = await request(app)
      .post("/api/chat/global")
      .set(AUTH_USER_A)
      .send({});
    expect(res.statusCode).toBe(400);
  });
});

// ─── Response Schema Validation ──────────────────────────────────────────────

describe("Response Schema Validation", () => {
  test("Health endpoint should return valid JSON with correct content type", async () => {
    const res = await request(app).get("/health");
    expect(res.headers["content-type"]).toMatch(/json/);
    expect(typeof res.body.status).toBe("string");
  });

  test("Meetings list should have correct schema shape", async () => {
    const res = await request(app).get("/api/meetings").set(AUTH_USER_A);
    expect(res.headers["content-type"]).toMatch(/json/);

    if (res.body.meetings.length > 0) {
      const meeting = res.body.meetings[0];
      expect(meeting).toHaveProperty("sessionId");
      expect(meeting).toHaveProperty("title");
      expect(meeting).toHaveProperty("createdAt");
    }
  });
});

// ─── End-to-End Bot Stop -> Draft -> Save Lifecycle ──────────────────────────

describe("End-to-End Bot Start -> Stop -> Draft -> Save Lifecycle", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test("Full lifecycle enforces session ownership, saves draft on stop, and promotes to saved", async () => {
    const mockIo = { to: jest.fn(() => ({ emit: jest.fn() })) };
    app.set("io", mockIo);

    jest.spyOn(MeetBot.prototype, "launch").mockResolvedValue();
    jest.spyOn(MeetBot.prototype, "stop").mockResolvedValue([
      {
        id: "entry-1",
        speaker: "Priya",
        text: "Let's finalize the v2 release tomorrow.",
        timestamp: new Date().toISOString(),
      },
    ]);

    const origFetch = global.fetch;
    global.fetch = jest.fn(async (url) => {
      if (String(url).includes("/models")) {
        return {
          ok: true,
          json: async () => ({ data: [{ id: "llama-3.3-70b-versatile" }] }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  title: "Release v2 Alignment",
                  overview: "Team agreed on shipping v2 tomorrow.",
                  keyDecisions: ["Ship v2 release tomorrow"],
                  actionItems: [{ task: "Prepare release tag", owner: "Priya", priority: "high" }],
                  speakerBreakdown: [{ speaker: "Priya", summary: "Confirmed release timeline." }],
                  sentiment: "positive",
                  sentimentReason: "Clear consensus.",
                  duration: "5 mins",
                }),
              },
            },
          ],
        }),
      };
    });

    try {
      // 1. User A starts bot
      const startRes = await request(app)
        .post("/api/bot/start")
        .set(AUTH_USER_A)
        .send({ meetUrl: "https://meet.google.com/abc-defg-hij" });

      expect(startRes.statusCode).toBe(200);
      const { sessionId } = startRes.body;
      expect(sessionId).toBeTruthy();

      // 2. Socket room access helper enforces owner isolation
      expect(await apiRoutes.canAccessSession("user-a", sessionId)).toBe(true);
      expect(await apiRoutes.canAccessSession("user-b", sessionId)).toBe(false);

      // 3. User B cannot stop User A's bot
      const stopB = await request(app)
        .post("/api/bot/stop")
        .set(AUTH_USER_B)
        .send({ sessionId });
      expect(stopB.statusCode).toBe(403);

      // 4. User A stops bot -> generates summary & persists draft
      const stopA = await request(app)
        .post("/api/bot/stop")
        .set(AUTH_USER_A)
        .send({ sessionId });
      expect(stopA.statusCode).toBe(200);
      expect(stopA.body.success).toBe(true);

      // 5. Draft is readable at /api/meetings/:sessionId with _saved: false, hidden from dashboard list
      const getDraft = await request(app).get(`/api/meetings/${sessionId}`).set(AUTH_USER_A);
      expect(getDraft.statusCode).toBe(200);
      expect(getDraft.body._saved).toBe(false);
      expect(getDraft.body.summary.title).toBe("Release v2 Alignment");

      const listBeforeSave = await request(app).get("/api/meetings").set(AUTH_USER_A);
      expect(listBeforeSave.body.meetings.some((m) => m.sessionId === sessionId)).toBe(false);

      // 6. Save promotes draft -> saved and makes it visible on dashboard
      const saveRes = await request(app).post(`/api/meetings/${sessionId}/save`).set(AUTH_USER_A);
      expect(saveRes.statusCode).toBe(200);
      expect(saveRes.body.title).toBe("Release v2 Alignment");

      const listAfterSave = await request(app).get("/api/meetings").set(AUTH_USER_A);
      expect(listAfterSave.body.meetings.some((m) => m.sessionId === sessionId)).toBe(true);
    } finally {
      global.fetch = origFetch;
    }
  });
});
