const express = require("express");
const router = express.Router();
const { verifyToken } = require("../middleware/auth");
const { v4: uuidv4 } = require("uuid");
const { logger, createTraceLogger } = require("../utils/logger");
const MeetBot = require("../bot/meetBot");
const {
  summarizeTranscript,
  chatWithMeeting,
  chatAcrossAllMeetings,
  getChatHistory,
  clearChatSession,
  initChatSession,
} = require("../services/langchainService");
const {
  saveMeeting,
  getMeeting,
  listMeetings,
  getFullMeetingsForUser,
  deleteMeeting,
  markMeetingShared,
  getShareLink,
  getPdfLink,
  getPdfBuffer,
  generatePdf,
  saveChatHistory,
} = require("../services/storageService");

// Enforce verified Firebase authentication on all /api routes
router.use(verifyToken);

// In-memory active bot sessions { sessionId: MeetBot }
const activeBots = new Map();

// Helper used by Socket.IO to verify whether a user owns a session
async function canAccessSession(userId, sessionId) {
  if (!userId || !sessionId) return false;
  const bot = activeBots.get(sessionId);
  if (bot) return bot.userId === userId;

  const temp = global.tempMeetingData?.[sessionId];
  if (temp) return temp.userId === userId;

  const saved = await getMeeting(userId, sessionId);
  return Boolean(saved);
}

// ─── BOT CONTROL ─────────────────────────────────────────────────────────────

// Start bot
router.post("/bot/start", async (req, res) => {
  const { meetUrl } = req.body;
  const userId = req.user.uid;

  if (!meetUrl?.includes("meet.google.com")) {
    return res.status(400).json({ error: "Invalid Google Meet URL" });
  }

  const sessionId = uuidv4();
  const io = req.app.get("io");

  const bot = new MeetBot(sessionId, meetUrl, io, userId);
  activeBots.set(sessionId, bot);

  // Launch async, errors emitted via socket and resources cleaned up automatically
  bot.launch().catch((err) => {
    io.to(sessionId).emit("bot-error", { message: err.message });
    activeBots.delete(sessionId);
  });

  res.json({ sessionId });
});

// Stop bot + generate summary (saved immediately as Firestore draft)
router.post("/bot/stop", async (req, res) => {
  const { sessionId } = req.body;
  const userId = req.user.uid;
  const bot = activeBots.get(sessionId);

  if (!bot) return res.status(404).json({ error: "Session not found" });
  if (bot.userId && bot.userId !== userId) {
    return res.status(403).json({ error: "Forbidden: session belongs to another user" });
  }

  const io = req.app.get("io");
  io.to(sessionId).emit("bot-status", { status: "summarizing", message: "Generating AI summary..." });

  try {
    const transcript = await bot.stop();
    activeBots.delete(sessionId);

    if (!transcript.length) {
      return res.status(400).json({ error: "No transcript was captured" });
    }

    const log = createTraceLogger(sessionId, { action: "bot_stop", userId });
    log.info("Stopping bot session", { transcriptCount: transcript.length });

    // AI summarize
    log.info("Generating AI summary");
    const summary = await summarizeTranscript(transcript);
    log.info("Summary generated", { title: summary.title });

    const createdAt = new Date().toISOString();

    // Persist immediately as a Firestore draft so restarts do not lose unsaved data
    try {
      await saveMeeting(userId, sessionId, summary, transcript, { status: "draft" });
    } catch (draftErr) {
      log.warn("Draft Firestore save failed; keeping in temp cache", { error: draftErr.message });
    }

    // Keep fast in-memory copy for immediate preview
    global.tempMeetingData = global.tempMeetingData || {};
    global.tempMeetingData[sessionId] = {
      userId,
      sessionId,
      status: "draft",
      summary,
      transcript,
      createdAt,
    };
    
    log.info("Meeting data stored as draft", { action: "temp_storage" });

    // Init chatbot session
    initChatSession(sessionId, transcript, summary);
    log.info("Chat session initialized", { action: "chat_init" });

    // Respond immediately
    res.json({ 
      success: true, 
      sessionId, 
      message: "Summary generated" 
    });

    // Emit socket event after short delay
    setTimeout(() => {
      io.to(sessionId).emit("summary-ready", { sessionId });
      log.info("Summary ready event emitted", { action: "socket_emit" });
    }, 300);

  } catch (err) {
    logger.error("Stop error", { action: "bot_stop_error", sessionId, error: err.message, stack: err.stack });
    res.status(500).json({ error: err.message });
  }
});

// SAVE meeting to dashboard (promotes draft -> saved)
router.post("/meetings/:sessionId/save", async (req, res) => {
  const { sessionId } = req.params;
  const userId = req.user.uid;

  try {
    const log = createTraceLogger(sessionId, { action: "meeting_save", userId });

    let meetingData = null;

    if (global.tempMeetingData && global.tempMeetingData[sessionId]) {
      const temp = global.tempMeetingData[sessionId];
      if (temp.userId !== userId) {
        return res.status(403).json({ error: "Forbidden: meeting belongs to another user" });
      }
      meetingData = temp;
      log.info("Found meeting in temp storage");
    } else {
      meetingData = await getMeeting(userId, sessionId);
      if (meetingData && meetingData.status !== "draft") {
        log.info("Meeting already saved");
        return res.json({ success: true, message: "Meeting is already saved to dashboard", alreadySaved: true });
      }
    }

    if (!meetingData) {
      return res.status(404).json({ error: "Meeting data not found. The session may have expired." });
    }

    log.info("Saving meeting to dashboard (Firestore)");

    await saveMeeting(userId, sessionId, meetingData.summary, meetingData.transcript, { status: "saved" });
    log.info("Meeting saved to Firestore");

    if (global.tempMeetingData) {
      delete global.tempMeetingData[sessionId];
    }

    log.info("Meeting successfully saved to dashboard", { title: meetingData.summary.title });

    res.json({ 
      success: true, 
      message: "Meeting saved to dashboard",
      title: meetingData.summary.title
    });
  } catch (err) {
    logger.error("Save error", { action: "meeting_save_error", sessionId, error: err.message, stack: err.stack });
    try {
      const existingData = await getMeeting(userId, sessionId);
      if (existingData && existingData.status !== "draft") {
        logger.info("Meeting exists in Firestore despite error, returning success", { action: "meeting_save_recovery", sessionId });
        return res.json({ success: true, message: "Meeting saved (with warnings)", title: existingData.summary?.title });
      }
    } catch (_) {}
    
    res.status(500).json({ error: err.message || "Failed to save meeting" });
  }
});

// Get live transcript for active session
router.get("/bot/transcript/:sessionId", (req, res) => {
  const bot = activeBots.get(req.params.sessionId);
  if (!bot) return res.status(404).json({ error: "Session not found" });
  if (bot.userId && bot.userId !== req.user.uid) {
    return res.status(403).json({ error: "Forbidden" });
  }
  res.json({ transcript: bot.getTranscript() });
});

// ─── MEETINGS HISTORY ─────────────────────────────────────────────────────────

// List all saved meetings for user
router.get("/meetings", async (req, res) => {
  try {
    const userId = req.user.uid;
    logger.info("Listing meetings for user", { action: "meetings_list", userId });
    const meetings = await listMeetings(userId);
    res.json({ meetings });
  } catch (err) {
    logger.error("GET /meetings error", { action: "meetings_list_error", error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// Get full meeting data (summary + transcript) from temp cache OR Firestore
router.get("/meetings/:sessionId", async (req, res) => {
  try {
    const sessionId = req.params.sessionId;
    const userId = req.user.uid;
    const log = createTraceLogger(sessionId, { action: "meeting_get", userId });
    log.info("Loading meeting data");
    
    if (global.tempMeetingData && global.tempMeetingData[sessionId]) {
      const temp = global.tempMeetingData[sessionId];
      if (temp.userId !== userId) {
        return res.status(403).json({ error: "Forbidden" });
      }
      const data = { ...temp, _saved: temp.status === "saved" };
      log.info("Loaded from temp storage");
      return res.json(data);
    }
    
    log.info("Checking Firestore for meeting");
    const data = await getMeeting(userId, sessionId);
    
    if (data) {
      data._saved = data.status !== "draft";
      log.info("Loaded from Firestore");
      return res.json(data);
    }
    
    log.warn("Meeting not found");
    return res.status(404).json({ 
      error: "Meeting not found", 
      sessionId: sessionId,
      hint: "The meeting may have been cleared or belongs to another account."
    });
  } catch (err) {
    logger.error("Get meeting error", { action: "meeting_get_error", sessionId: req.params.sessionId, error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// Delete meeting
router.delete("/meetings/:sessionId", async (req, res) => {
  try {
    const userId = req.user.uid;
    const sessionId = req.params.sessionId;
    const log = createTraceLogger(sessionId, { action: "meeting_delete", userId });
    log.info("Deleting meeting");

    if (global.tempMeetingData && global.tempMeetingData[sessionId]) {
      if (global.tempMeetingData[sessionId].userId !== userId) {
        return res.status(403).json({ error: "Forbidden" });
      }
      delete global.tempMeetingData[sessionId];
    }

    await deleteMeeting(userId, sessionId);
    clearChatSession(sessionId);
    log.info("Meeting deleted successfully");
    res.json({ success: true });
  } catch (err) {
    logger.error("Delete meeting error", { action: "meeting_delete_error", sessionId: req.params.sessionId, error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// ─── MEETING CHATBOT ──────────────────────────────────────────────────────────

// Send message to meeting chatbot
router.post("/meetings/:sessionId/chat", async (req, res) => {
  const { message } = req.body;
  const { sessionId } = req.params;
  const userId = req.user.uid;

  if (!message?.trim()) return res.status(400).json({ error: "Message is required" });

  try {
    const log = createTraceLogger(sessionId, { action: "chat_meeting", userId });
    log.info("Chat message received", { messageLength: message.length });

    let data = null;
    if (global.tempMeetingData && global.tempMeetingData[sessionId]) {
      if (global.tempMeetingData[sessionId].userId !== userId) {
        return res.status(403).json({ error: "Forbidden" });
      }
      data = global.tempMeetingData[sessionId];
    } else {
      data = await getMeeting(userId, sessionId);
    }

    if (!data) return res.status(404).json({ error: "Meeting not found" });

    if (!getChatHistory(sessionId).length) {
      initChatSession(sessionId, data.transcript, data.summary, data.chatHistory || []);
    }

    const result = await chatWithMeeting(
      sessionId,
      message,
      data.transcript || [],
      data.summary || null,
      data.chatHistory || []
    );

    await saveChatHistory(userId, sessionId, result.messages);
    if (global.tempMeetingData?.[sessionId]?.userId === userId) {
      global.tempMeetingData[sessionId].chatHistory = result.messages;
    }

    res.json(result);
  } catch (err) {
    logger.error("Meeting chat error", { action: "chat_meeting_error", sessionId, error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// Get chat history for a meeting (hydrates from Firestore after server restart)
router.get("/meetings/:sessionId/chat", async (req, res) => {
  const { sessionId } = req.params;
  const userId = req.user.uid;

  const tempOwner = global.tempMeetingData?.[sessionId]?.userId;
  if (tempOwner && tempOwner !== userId) {
    return res.status(403).json({ error: "Forbidden" });
  }

  let history = getChatHistory(sessionId);
  if (!history.length) {
    const saved = tempOwner === userId ? global.tempMeetingData[sessionId] : await getMeeting(userId, sessionId);
    if (saved && Array.isArray(saved.chatHistory) && saved.chatHistory.length > 0) {
      initChatSession(sessionId, saved.transcript || [], saved.summary || null, saved.chatHistory);
      history = saved.chatHistory;
    }
  }

  res.json({ messages: history });
});

// ─── CROSS-MEETING GLOBAL AI CHAT ─────────────────────────────────────────────

// Send message across all user meetings
router.post("/chat/global", async (req, res) => {
  const { message, history } = req.body;
  const userId = req.user.uid;

  if (!message?.trim()) {
    return res.status(400).json({ error: "Message is required" });
  }

  try {
    logger.info("Global cross-meeting chat query", { action: "chat_global", userId, messageLength: message.length });
    const allMeetings = await getFullMeetingsForUser(userId);
    const result = await chatAcrossAllMeetings(message.trim(), history || [], allMeetings);
    res.json(result);
  } catch (err) {
    logger.error("Global cross-meeting chat error", { action: "chat_global_error", error: err.message });
    res.status(500).json({ error: err.message || "Failed to process cross-meeting query" });
  }
});

// ─── SHARE + PDF ──────────────────────────────────────────────────────────────

// Generate share link (explicitly marks meeting as public-shareable)
router.post("/meetings/:sessionId/share", async (req, res) => {
  try {
    const userId = req.user.uid;
    const { sessionId } = req.params;

    if (global.tempMeetingData && global.tempMeetingData[sessionId]) {
      const temp = global.tempMeetingData[sessionId];
      if (temp.userId !== userId) {
        return res.status(403).json({ error: "Forbidden" });
      }
      await saveMeeting(userId, sessionId, temp.summary, temp.transcript, { status: "saved", isShared: true });
      delete global.tempMeetingData[sessionId];
    }

    const shared = await markMeetingShared(userId, sessionId);
    if (!shared) {
      return res.status(404).json({ error: "Meeting not found" });
    }

    const url = await getShareLink(userId, sessionId);
    res.json({ url });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get PDF download link
router.get("/meetings/:sessionId/pdf", async (req, res) => {
  try {
    const userId = req.user.uid;
    const { sessionId } = req.params;
    
    const hasAccess = await canAccessSession(userId, sessionId);
    if (!hasAccess) return res.status(404).json({ error: "PDF not found" });

    let url = await getPdfLink(userId, sessionId);
    if (!url) return res.status(404).json({ error: "PDF not found" });
    res.json({ url });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Download PDF file
router.get("/meetings/:sessionId/pdf/download", async (req, res) => {
  try {
    const userId = req.user.uid;
    const pdfBuffer = await getPdfBuffer(userId, req.params.sessionId);
    if (!pdfBuffer) return res.status(404).json({ error: "PDF not found" });
    
    res.set({
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="meeting-${req.params.sessionId}.pdf"`,
    });
    res.send(pdfBuffer);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.canAccessSession = canAccessSession;
module.exports = router;
