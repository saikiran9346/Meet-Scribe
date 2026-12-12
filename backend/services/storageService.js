const { db } = require("../middleware/auth");
const { PDFDocument, StandardFonts, rgb } = require("pdf-lib");
const { logger, createTraceLogger } = require("../utils/logger");

// Save meeting to Firestore (supports "draft" or "saved" status)
async function saveMeeting(userId, sessionId, summary, transcript, options = {}) {
  const log = createTraceLogger(sessionId, { action: "storage_save", userId });
  const status = options.status || "saved";
  try {
    const docRef = db.collection("meetings").doc(sessionId);
    const existing = await docRef.get();
    if (existing.exists && existing.data().userId !== userId) {
      throw new Error("Forbidden: meeting belongs to another user");
    }

    const prev = existing.exists ? existing.data() : {};
    await docRef.set({
      sessionId,
      userId,
      status,
      isShared:        options.isShared ?? prev.isShared ?? false,
      title:           summary.title || "Untitled Meeting",
      overview:        summary.overview || "",
      sentiment:       summary.sentiment || "neutral",
      transcriptCount: transcript.length,
      transcript,
      summary,
      chatHistory:     options.chatHistory ?? prev.chatHistory ?? [],
      createdAt:       prev.createdAt || new Date().toISOString(),
      updatedAt:       new Date().toISOString(),
    });
    log.info("Meeting saved to Firestore", { status });
  } catch (err) {
    log.error("Error saving meeting to Firestore", { error: err.message });
    throw err;
  }
}

// Normalize legacy or partial Firestore meeting documents into full schema
function normalizeMeetingRecord(data) {
  if (!data) return null;
  const normalized = { ...data };
  if (!normalized.summary && (normalized.title || normalized.overview)) {
    normalized.summary = {
      title: normalized.title || "Meeting Summary",
      overview: normalized.overview || "No overview recorded.",
      keyDecisions: Array.isArray(normalized.keyDecisions) ? normalized.keyDecisions : [],
      actionItems: Array.isArray(normalized.actionItems) ? normalized.actionItems : [],
      speakerBreakdown: Array.isArray(normalized.speakerBreakdown) ? normalized.speakerBreakdown : [],
      sentiment: normalized.sentiment || "neutral",
      sentimentReason: normalized.sentimentReason || "",
      duration: normalized.duration || "",
    };
  }
  if (!Array.isArray(normalized.transcript)) {
    normalized.transcript = [];
  }
  return normalized;
}

// Get one full meeting (strictly scoped to owner)
async function getMeeting(userId, sessionId) {
  const log = createTraceLogger(sessionId, { action: "storage_get", userId });
  try {
    if (!userId) return null;
    const doc = await db.collection("meetings").doc(sessionId).get();
    if (!doc.exists) return null;
    const data = doc.data();
    if (data.userId !== userId) return null;
    return normalizeMeetingRecord(data);
  } catch (err) {
    log.error("Error getting meeting", { error: err.message });
    return null;
  }
}

// List saved meetings strictly for the authenticated user (excludes unsaved drafts)
async function listMeetings(userId) {
  try {
    if (!userId) return [];
    const snapUser = await db.collection("meetings").where("userId", "==", userId).get();

    const meetings = snapUser.docs
      .map((d) => d.data())
      .filter((d) => d && d.status !== "draft")
      .map((d) => ({
        sessionId:       d.sessionId,
        title:           d.title || "Meeting Summary",
        overview:        d.overview || (d.summary?.overview) || "",
        sentiment:       d.sentiment || (d.summary?.sentiment) || "neutral",
        createdAt:       d.createdAt || new Date().toISOString(),
        transcriptCount: d.transcriptCount || (d.transcript?.length) || 0,
      }));

    // Sort by date newest first
    meetings.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    return meetings;
  } catch (err) {
    console.error("❌ Error listing meetings:", err.message);
    return [];
  }
}

// Get all saved meetings for the authenticated user for Cross-Meeting AI analysis
async function getFullMeetingsForUser(userId) {
  try {
    if (!userId) return [];
    const snapUser = await db.collection("meetings").where("userId", "==", userId).get();

    const meetings = snapUser.docs
      .map((d) => normalizeMeetingRecord(d.data()))
      .filter((d) => d && d.status !== "draft");
    meetings.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    return meetings;
  } catch (err) {
    console.error("❌ Error fetching full meetings for user:", err.message);
    return [];
  }
}

// Delete meeting
async function deleteMeeting(userId, sessionId) {
  try {
    if (!userId) return false;
    const doc = await db.collection("meetings").doc(sessionId).get();
    if (!doc.exists) return false;
    if (doc.data().userId !== userId) return false;
    await db.collection("meetings").doc(sessionId).delete();
    console.log("🗑️ Meeting deleted:", sessionId);
    return true;
  } catch (err) {
    console.error("❌ Error deleting meeting:", err.message);
    return false;
  }
}

// Explicitly mark a meeting as publicly shareable
async function markMeetingShared(userId, sessionId) {
  if (!userId) return false;
  const docRef = db.collection("meetings").doc(sessionId);
  const doc = await docRef.get();
  if (!doc.exists) return false;
  const data = doc.data();
  if (data.userId !== userId) return false;

  await docRef.set(
    {
      isShared: true,
      status: "saved",
      sharedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
    { merge: true }
  );
  return true;
}

// Fetch a publicly shared meeting ONLY if explicitly marked isShared
async function getSharedMeeting(sessionId) {
  try {
    const doc = await db.collection("meetings").doc(sessionId).get();
    if (!doc.exists) return null;
    const data = doc.data();
    if (!data.isShared) return null;
    const normalized = normalizeMeetingRecord(data);
    return {
      sessionId: normalized.sessionId,
      summary: normalized.summary,
      transcript: normalized.transcript,
      createdAt: normalized.createdAt,
    };
  } catch (err) {
    console.error("❌ Error getting shared meeting:", err.message);
    return null;
  }
}

// Share link (points to the public /share/:sessionId route)
async function getShareLink(userId, sessionId) {
  const frontendUrl = process.env.FRONTEND_URL || "http://localhost:3000";
  return `${frontendUrl}/share/${sessionId}`;
}

// Sanitize text for WinAnsi PDF encoding so Unicode/emojis/newlines never crash pdf-lib
function sanitizePdfText(text) {
  return String(text || "")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/\u2026/g, "...")
    .replace(/\u2022/g, "*")
    .replace(/\u2192/g, "->")
    .replace(/\u20B9/g, "INR ")
    .replace(/\u20AC/g, "EUR ")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

// Helper to build PDF document
async function generatePdfBuffer(summary, transcript = []) {
  try {
    const pdfDoc = await PDFDocument.create();
    const helveticaFont = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const helveticaBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
    const blue = rgb(0.14, 0.38, 0.87);
    const gray = rgb(0.4, 0.4, 0.4);
    const darkGray = rgb(0.1, 0.1, 0.1);

    const addText = (page, text, x, y, size, font, color) => {
      const safe = sanitizePdfText(text);
      if (safe) {
        page.drawText(safe, { x, y, size, font, color });
      }
    };

    const wrapText = (text, maxWidth, fontSize, font = helveticaFont) => {
      const paragraphs = String(text || "").split(/\r?\n/);
      const lines = [];

      for (const para of paragraphs) {
        const safePara = sanitizePdfText(para);
        if (!safePara) {
          lines.push("");
          continue;
        }
        const words = safePara.split(" ");
        let currentLine = "";

        for (const word of words) {
          const testLine = currentLine ? `${currentLine} ${word}` : word;
          if (font.widthOfTextAtSize(testLine, fontSize) > maxWidth) {
            if (currentLine) lines.push(currentLine);
            if (font.widthOfTextAtSize(word, fontSize) > maxWidth) {
              let chunk = "";
              for (const ch of word) {
                if (font.widthOfTextAtSize(chunk + ch, fontSize) > maxWidth && chunk) {
                  lines.push(chunk);
                  chunk = ch;
                } else {
                  chunk += ch;
                }
              }
              currentLine = chunk;
            } else {
              currentLine = word;
            }
          } else {
            currentLine = testLine;
          }
        }
        if (currentLine) lines.push(currentLine);
      }

      return lines.filter((line, idx, arr) => !(line === "" && (idx === 0 || arr[idx - 1] === "")));
    };

    // Page 1: Title + Overview
    let page = pdfDoc.addPage([595, 842]); // A4
    const margin = 50;
    let y = 780;
    const contentWidth = 495;

    // Wrapped Title
    const titleLines = wrapText(summary.title || "Meeting Summary", contentWidth, 20, helveticaBold);
    for (const tLine of titleLines) {
      if (y < 60) { page = pdfDoc.addPage([595, 842]); y = 780; }
      addText(page, tLine, margin, y, 20, helveticaBold, blue);
      y -= 26;
    }
    y -= 4;

    // Meta info
    addText(page, `Sentiment: ${summary.sentiment || "N/A"}`, margin, y, 10, helveticaFont, gray);
    y -= 15;
    addText(page, `Date: ${new Date().toLocaleString()}`, margin, y, 10, helveticaFont, gray);
    y -= 30;

    // Overview
    addText(page, "OVERVIEW", margin, y, 14, helveticaBold, blue);
    y -= 22;

    const overviewLines = wrapText(summary.overview || "No overview available", contentWidth, 11);
    for (const line of overviewLines) {
      if (y < 50) {
        page = pdfDoc.addPage([595, 842]);
        y = 780;
      }
      if (line) addText(page, line, margin, y, 11, helveticaFont, darkGray);
      y -= line ? 16 : 8;
    }
    y -= 10;

    // Key Decisions
    if (y < 120) { page = pdfDoc.addPage([595, 842]); y = 780; }
    addText(page, "KEY DECISIONS", margin, y, 14, helveticaBold, blue);
    y -= 22;

    const decisions = summary.keyDecisions || [];
    if (decisions.length === 0) {
      addText(page, "No decisions identified", margin, y, 11, helveticaFont, gray);
      y -= 16;
    } else {
      decisions.forEach((d, i) => {
        if (y < 60) { page = pdfDoc.addPage([595, 842]); y = 780; }
        addText(page, `${i + 1}.`, margin, y, 11, helveticaBold, blue);
        const lines = wrapText(d, contentWidth - 20, 11);
        lines.forEach((line) => {
          if (y < 50) { page = pdfDoc.addPage([595, 842]); y = 780; }
          addText(page, line, margin + 20, y, 11, helveticaFont, darkGray);
          y -= 16;
        });
        y -= 4;
      });
    }
    y -= 10;

    // Action Items (properly wrapped across lines)
    if (y < 120) { page = pdfDoc.addPage([595, 842]); y = 780; }
    addText(page, "ACTION ITEMS", margin, y, 14, helveticaBold, blue);
    y -= 22;

    const actions = summary.actionItems || [];
    if (actions.length === 0) {
      addText(page, "No action items identified", margin, y, 11, helveticaFont, gray);
      y -= 16;
    } else {
      actions.forEach((item, i) => {
        if (y < 80) { page = pdfDoc.addPage([595, 842]); y = 780; }
        const taskLines = wrapText(`${i + 1}. ${item.task || ""}`, contentWidth, 11);
        for (const line of taskLines) {
          if (y < 50) { page = pdfDoc.addPage([595, 842]); y = 780; }
          addText(page, line, margin, y, 11, helveticaFont, darkGray);
          y -= 16;
        }
        if (y < 50) { page = pdfDoc.addPage([595, 842]); y = 780; }
        addText(page, `   Owner: ${item.owner || "N/A"} | Priority: ${item.priority || "medium"}`, margin, y, 10, helveticaFont, gray);
        y -= 20;
      });
    }
    y -= 5;

    // Speaker Breakdown
    if (y < 120) { page = pdfDoc.addPage([595, 842]); y = 780; }
    addText(page, "SPEAKER BREAKDOWN", margin, y, 14, helveticaBold, blue);
    y -= 22;

    const speakers = summary.speakerBreakdown || [];
    if (speakers.length === 0) {
      addText(page, "No speaker data available", margin, y, 11, helveticaFont, gray);
      y -= 16;
    } else {
      speakers.forEach((s) => {
        if (y < 60) { page = pdfDoc.addPage([595, 842]); y = 780; }
        addText(page, s.speaker || "Speaker", margin, y, 11, helveticaBold, blue);
        y -= 16;
        const lines = wrapText(s.summary || "", contentWidth - 10, 11);
        for (const line of lines) {
          if (y < 50) { page = pdfDoc.addPage([595, 842]); y = 780; }
          if (line) addText(page, line, margin + 10, y, 11, helveticaFont, darkGray);
          y -= 16;
        }
        y -= 6;
      });
    }

    const pdfBytes = await pdfDoc.save();
    return Buffer.from(pdfBytes);
  } catch (err) {
    console.error("❌ Error generating PDF buffer:", err);
    return null;
  }
}

// PDF Link
async function getPdfLink(userId, sessionId) {
  return `/api/meetings/${sessionId}/pdf/download`;
}

// PDF Buffer from meeting (checks owner on both Firestore and temp cache)
async function getPdfBuffer(userId, sessionId) {
  try {
    let meeting = await getMeeting(userId, sessionId);
    if (!meeting && global.tempMeetingData && global.tempMeetingData[sessionId]) {
      const temp = global.tempMeetingData[sessionId];
      if (temp.userId === userId) {
        meeting = temp;
      }
    }
    if (!meeting || !meeting.summary) return null;
    return await generatePdfBuffer(meeting.summary, meeting.transcript || []);
  } catch (err) {
    console.error("❌ Error in getPdfBuffer:", err.message);
    return null;
  }
}

async function generatePdf(userId, sessionId, summary, transcript) {
  return true;
}

// Persist per-meeting chat history (capped to last 50 messages)
async function saveChatHistory(userId, sessionId, messages = []) {
  try {
    if (!userId || !sessionId) return false;
    const docRef = db.collection("meetings").doc(sessionId);
    const doc = await docRef.get();
    if (!doc.exists || doc.data().userId !== userId) return false;

    const trimmed = Array.isArray(messages) ? messages.slice(-50) : [];
    await docRef.set(
      {
        chatHistory: trimmed,
        updatedAt: new Date().toISOString(),
      },
      { merge: true }
    );
    return true;
  } catch (err) {
    console.warn("⚠️ Failed to persist chat history:", err.message);
    return false;
  }
}

module.exports = {
  saveMeeting,
  getMeeting,
  listMeetings,
  getFullMeetingsForUser,
  deleteMeeting,
  markMeetingShared,
  getSharedMeeting,
  getShareLink,
  getPdfLink,
  getPdfBuffer,
  generatePdf,
  generatePdfBuffer,
  sanitizePdfText,
  saveChatHistory,
};
