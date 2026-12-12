const { retrieveRelevantChunks } = require("./ragService");

const chatSessions = new Map();

let cachedGroqModels = null;
let workingModelName = null;

const SINGLE_PASS_CHAR_LIMIT = 14000;
const MAP_CHUNK_CHAR_LIMIT = 10000;
const CHAT_TRANSCRIPT_DIRECT_LIMIT = 18000;
const MAX_CHAT_HISTORY_WINDOW = 10;

// Dynamically discover all active models available on this Groq API Key
async function getAvailableModels() {
  if (cachedGroqModels && cachedGroqModels.length > 0) {
    return cachedGroqModels;
  }

  try {
    const res = await fetch("https://api.groq.com/openai/v1/models", {
      headers: {
        Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
      },
    });

    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data.data)) {
        const textModels = data.data
          .map((m) => m.id)
          .filter((id) => !id.includes("whisper") && !id.includes("guard") && !id.includes("vision"));

        if (textModels.length > 0) {
          console.log("✅ Discovered active Groq LLM models:", textModels);
          cachedGroqModels = textModels;
          workingModelName = textModels[0];
          return textModels;
        }
      }
    } else {
      console.warn("⚠️ Failed to query Groq models list:", res.status);
    }
  } catch (err) {
    console.warn("⚠️ Model discovery error:", err.message);
  }

  return [
    "llama-3.3-70b-versatile",
    "llama-3.1-8b-instant",
    "llama-3.1-70b-versatile",
    "mixtral-8x7b-32768",
  ];
}

async function callGroqAPI(messages, jsonMode = false, maxRetriesPerModel = 2) {
  if (!process.env.GROQ_API_KEY) {
    throw new Error("GROQ_API_KEY is not set in environment variables");
  }

  const availableModels = await getAvailableModels();
  const modelsToTry = [
    workingModelName || availableModels[0],
    ...availableModels.filter((m) => m !== workingModelName),
  ];

  let lastError = null;

  for (const model of modelsToTry) {
    for (let attempt = 0; attempt <= maxRetriesPerModel; attempt++) {
      try {
        const payload = {
          model,
          messages,
          temperature: 0.2,
        };
        if (jsonMode) {
          payload.response_format = { type: "json_object" };
        }

        const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
          },
          body: JSON.stringify(payload),
        });

        if (res.ok) {
          const data = await res.json();
          const content = data.choices?.[0]?.message?.content;
          if (content) {
            workingModelName = model;
            return content;
          }
        }

        const errText = await res.text();
        if ((res.status === 429 || res.status >= 500) && attempt < maxRetriesPerModel) {
          const delayMs = 350 * Math.pow(2, attempt);
          await new Promise((r) => setTimeout(r, delayMs));
          continue;
        }

        console.warn(`⚠️ Groq model '${model}' rejected (${res.status}):`, errText.substring(0, 150));
        lastError = new Error(`Groq ${model} error: ${errText}`);
        break;
      } catch (err) {
        lastError = err;
        if (attempt < maxRetriesPerModel) {
          await new Promise((r) => setTimeout(r, 300 * Math.pow(2, attempt)));
        }
      }
    }
  }

  throw lastError || new Error("Failed to communicate with Groq API");
}

function formatTranscript(entries) {
  return (entries || []).map((e) => `[${e.speaker || "Speaker"}]: ${e.text || ""}`).join("\n");
}

/**
 * Validates and normalizes LLM summary JSON output so missing/malformed fields
 * never break downstream UI or PDF generation.
 */
function normalizeSummarySchema(raw) {
  const obj = raw && typeof raw === "object" ? raw : {};
  const validSentiments = new Set(["positive", "neutral", "mixed", "negative"]);
  const validPriorities = new Set(["high", "medium", "low"]);

  const sentiment = String(obj.sentiment || "neutral").toLowerCase();

  return {
    title: typeof obj.title === "string" && obj.title.trim() ? obj.title.trim() : "Meeting Summary",
    overview:
      typeof obj.overview === "string" && obj.overview.trim()
        ? obj.overview.trim()
        : "Summary generated from transcript.",
    keyDecisions: Array.isArray(obj.keyDecisions)
      ? obj.keyDecisions.map((d) => String(d || "").trim()).filter(Boolean)
      : [],
    actionItems: Array.isArray(obj.actionItems)
      ? obj.actionItems
          .filter((a) => a && typeof a === "object" && String(a.task || "").trim())
          .map((a) => ({
            task: String(a.task).trim(),
            owner: String(a.owner || "Team").trim() || "Team",
            priority: validPriorities.has(String(a.priority || "").toLowerCase())
              ? String(a.priority).toLowerCase()
              : "medium",
          }))
      : [],
    speakerBreakdown: Array.isArray(obj.speakerBreakdown)
      ? obj.speakerBreakdown
          .filter((s) => s && typeof s === "object" && String(s.speaker || "").trim())
          .map((s) => ({
            speaker: String(s.speaker).trim(),
            summary: String(s.summary || "").trim(),
          }))
      : [],
    sentiment: validSentiments.has(sentiment) ? sentiment : "neutral",
    sentimentReason:
      typeof obj.sentimentReason === "string" && obj.sentimentReason.trim()
        ? obj.sentimentReason.trim()
        : "Meeting concluded.",
    duration:
      typeof obj.duration === "string" && obj.duration.trim()
        ? obj.duration.trim()
        : "approx 5 mins",
  };
}

/**
 * Splits long transcript entry lists into overlapping character-bounded chunks
 * for Map-Reduce summarization.
 */
function chunkTranscriptEntries(entries = [], maxChars = MAP_CHUNK_CHAR_LIMIT, overlapEntries = 2) {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const chunks = [];
  let i = 0;

  while (i < entries.length) {
    const slice = [];
    let chars = 0;
    let j = i;

    while (j < entries.length) {
      const line = `[${entries[j].speaker || "Speaker"}]: ${entries[j].text || ""}\n`;
      if (slice.length > 0 && chars + line.length > maxChars) break;
      slice.push(entries[j]);
      chars += line.length;
      j++;
    }

    chunks.push(slice);
    if (j >= entries.length) break;
    i = Math.max(i + 1, j - overlapEntries);
  }

  return chunks;
}

const SUMMARY_JSON_SCHEMA_PROMPT = `You MUST return a valid JSON object matching this exact schema:
{
  "title": "Clear, Professional Meeting Title (5-8 words)",
  "overview": "Comprehensive 2-3 paragraph executive summary covering full context, detailed discussions, outcomes, and implications.",
  "keyDecisions": [
    "Detailed decision 1 with context and reasoning"
  ],
  "actionItems": [
    { "task": "Comprehensive description of task to execute", "owner": "Assigned Person or Team", "priority": "high" }
  ],
  "speakerBreakdown": [
    { "speaker": "Speaker Name", "summary": "Detailed description of everything this participant contributed, proposed, or discussed." }
  ],
  "sentiment": "positive",
  "sentimentReason": "Thorough justification of the meeting atmosphere and dynamics.",
  "duration": "Estimated meeting duration"
}`;

async function summarizeTranscript(transcriptEntries) {
  const fullText = formatTranscript(transcriptEntries);
  if (!fullText.trim()) throw new Error("Transcript is empty");

  try {
    // Single-pass summarization for standard meetings
    if (fullText.length <= SINGLE_PASS_CHAR_LIMIT) {
      const messages = [
        {
          role: "system",
          content: `You are an elite executive AI chief-of-staff and meeting intelligence specialist for MeetScribe.
Your job is to thoroughly analyze meeting transcripts and generate rich, comprehensive, deeply detailed meeting intelligence.

CRITICAL INSTRUCTIONS:
1. "overview": Write a comprehensive, detailed 2-3 paragraph executive summary.
2. "keyDecisions": Provide an exhaustive list of EVERY decision, consensus, technical architecture choice, agreement, or timeline decided.
3. "actionItems": Extract all concrete tasks, owners, and priority levels ("high", "medium", "low").
4. "speakerBreakdown": Summarize each participant's contributions, ideas, and arguments.
5. "sentiment": One of "positive", "neutral", "mixed", "negative".
6. "sentimentReason": 1-2 sentences justifying the sentiment.
7. "duration": Estimated duration based on discussion length.

${SUMMARY_JSON_SCHEMA_PROMPT}`,
        },
        {
          role: "user",
          content: `Here is the full meeting transcript:\n\n${fullText}\n\nGenerate the comprehensive, in-depth executive analysis in valid JSON now:`,
        },
      ];

      const response = await callGroqAPI(messages, true);
      return normalizeSummarySchema(JSON.parse(response));
    }

    // Map-Reduce pipeline for long meetings (> 14,000 chars)
    const entryChunks = chunkTranscriptEntries(transcriptEntries, MAP_CHUNK_CHAR_LIMIT, 2);
    const partialSummaries = [];

    for (let idx = 0; idx < entryChunks.length; idx++) {
      const chunkText = formatTranscript(entryChunks[idx]);
      const mapMessages = [
        {
          role: "system",
          content: `You are analyzing Segment ${idx + 1} of ${entryChunks.length} of a long meeting transcript.
Extract every important topic, decision, action item (with owner and priority), and speaker contribution from THIS segment only.
Return valid JSON:
{
  "segmentOverview": "Detailed summary of this segment",
  "keyDecisions": ["..."],
  "actionItems": [{ "task": "...", "owner": "...", "priority": "medium" }],
  "speakerBreakdown": [{ "speaker": "...", "summary": "..." }],
  "sentiment": "positive|neutral|mixed|negative"
}`,
        },
        {
          role: "user",
          content: `Segment ${idx + 1}/${entryChunks.length}:\n\n${chunkText}`,
        },
      ];

      const mapRes = await callGroqAPI(mapMessages, true);
      partialSummaries.push(JSON.parse(mapRes));
    }

    const reduceMessages = [
      {
        role: "system",
        content: `You are an elite executive AI chief-of-staff synthesizing ${partialSummaries.length} sequential meeting segment summaries into ONE cohesive final meeting intelligence report.
Deduplicate overlapping decisions and action items from chunk boundaries, merge each speaker's contributions across the whole meeting, and write a unified executive overview.

${SUMMARY_JSON_SCHEMA_PROMPT}`,
      },
      {
        role: "user",
        content: `Segment summaries:\n\n${JSON.stringify(partialSummaries, null, 2)}\n\nProduce the final unified JSON report now:`,
      },
    ];

    const finalRes = await callGroqAPI(reduceMessages, true);
    return normalizeSummarySchema(JSON.parse(finalRes));
  } catch (err) {
    console.error("Failed to generate summary:", err.message);
    return normalizeSummarySchema({});
  }
}

function initChatSession(sessionId, transcriptEntries = [], summaryData = null, initialMessages = []) {
  const transcript = formatTranscript(transcriptEntries);
  const summaryText = summaryData
    ? `Meeting title: ${summaryData.title}\nOverview: ${summaryData.overview}`
    : "";

  const systemPrompt = `You are an intelligent meeting assistant for MeetScribe.
You have full access to the transcript of a specific meeting and its summary.
Answer questions ONLY based on what was discussed in this meeting.
If something was not discussed, say so clearly.
Be concise, helpful, and reference specific speakers when relevant.

${summaryText}

Full Meeting Transcript:
${transcript}`;

  chatSessions.set(sessionId, {
    systemPrompt,
    messages: Array.isArray(initialMessages) ? [...initialMessages] : [],
    transcript: transcriptEntries || [],
    summary: summaryData,
  });

  return true;
}

async function chatWithMeeting(sessionId, userMessage, transcriptEntries = [], summaryData = null, initialMessages = []) {
  if (!chatSessions.has(sessionId)) {
    initChatSession(sessionId, transcriptEntries, summaryData, initialMessages);
  }

  const session = chatSessions.get(sessionId);
  const fullTranscriptText = formatTranscript(session.transcript?.length ? session.transcript : transcriptEntries);

  // If transcript exceeds safe context limit, dynamically retrieve top relevant passages via Hybrid RAG
  let systemContent = session.systemPrompt;
  if (fullTranscriptText.length > CHAT_TRANSCRIPT_DIRECT_LIMIT) {
    const singleMeeting = {
      sessionId,
      title: session.summary?.title || summaryData?.title || "Current Meeting",
      summary: session.summary || summaryData || {},
      transcript: session.transcript?.length ? session.transcript : transcriptEntries,
    };
    const retrieved = retrieveRelevantChunks(userMessage, [singleMeeting], {
      topK: 6,
      maxContextChars: 14000,
      maxChunksPerMeeting: 6,
    });
    const retrievedText = retrieved.map((c) => c.content).join("\n\n---\n\n");
    systemContent = `You are an intelligent meeting assistant for MeetScribe.
Answer questions ONLY based on the retrieved meeting summary and transcript passages below.
If something is not covered in these records, say so clearly.

${retrievedText}`;
  }

  const windowedHistory = session.messages.slice(-MAX_CHAT_HISTORY_WINDOW);
  const apiMessages = [
    { role: "system", content: systemContent },
    ...windowedHistory,
    { role: "user", content: userMessage },
  ];

  const assistantMessage = await callGroqAPI(apiMessages, false);

  session.messages.push({ role: "user", content: userMessage });
  session.messages.push({ role: "assistant", content: assistantMessage });

  return {
    answer: assistantMessage,
    messages: session.messages,
  };
}

async function chatAcrossAllMeetings(userMessage, conversationHistory = [], allMeetings = []) {
  if (!allMeetings || allMeetings.length === 0) {
    return {
      answer: "You don't have any saved meetings in your dashboard yet. Once you complete and save a meeting, you can ask me questions across all of your meetings!",
      referencedMeetings: [],
    };
  }

  // Hybrid BM25 + TF-IDF Cosine + RRF Retrieval across summaries AND transcript excerpts
  const retrievedChunks = retrieveRelevantChunks(userMessage, allMeetings, {
    topK: 8,
    maxContextChars: 16000,
    maxChunksPerMeeting: 3,
  });

  const meetingsContext = retrievedChunks
    .map((chunk, idx) => `--- RETRIEVED PASSAGE #${idx + 1} (Relevance Score: ${chunk.score}) ---\n${chunk.content}`)
    .join("\n\n");

  const systemPrompt = `You are the Global Cross-Meeting Intelligence Assistant for MeetScribe.
You have retrieved the most relevant meeting summaries and transcript passages from the user's saved meetings.

YOUR MISSION:
1. Answer the user's question directly, concisely, and clearly—just like a sharp executive assistant.
2. When relevant, summarize key decisions, action items (with owners), and speaker points across meetings.
3. Only include verbatim transcript quotes if the user specifically asks what someone said word-for-word.
4. Reference the meeting naturally in your answer (e.g., [Meeting: "Title", Date]).

CRITICAL FORMATTING RULES:
- Keep responses crisp and easy to scan (short paragraphs or simple "- " bullet points).
- Do NOT generate Markdown tables (|---|---|), horizontal rules, or unnecessary multi-section templates.
- Base your answers strictly on the retrieved records below. If something was not discussed, say so clearly.

RETRIEVED MEETINGS KNOWLEDGE BASE (${retrievedChunks.length} passages):
${meetingsContext}`;

  const apiMessages = [
    { role: "system", content: systemPrompt },
    ...conversationHistory.slice(-8).map((msg) => ({
      role: msg.role === "user" ? "user" : "assistant",
      content: msg.content,
    })),
    { role: "user", content: userMessage },
  ];

  const assistantAnswer = await callGroqAPI(apiMessages, false);

  // Extract referenced meetings from citations or retrieved matches
  const seenIds = new Set();
  const referenced = [];

  for (const m of allMeetings) {
    if (
      assistantAnswer.toLowerCase().includes((m.title || "").toLowerCase()) ||
      (m.sessionId && assistantAnswer.includes(m.sessionId))
    ) {
      if (!seenIds.has(m.sessionId)) {
        seenIds.add(m.sessionId);
        referenced.push({
          sessionId: m.sessionId,
          title: m.title || m.summary?.title || "Meeting",
          createdAt: m.createdAt,
        });
      }
    }
  }

  if (referenced.length === 0) {
    for (const chunk of retrievedChunks) {
      if (chunk.matchCount > 0 && !seenIds.has(chunk.sessionId)) {
        seenIds.add(chunk.sessionId);
        referenced.push({
          sessionId: chunk.sessionId,
          title: chunk.title || "Meeting",
          createdAt: chunk.createdAt,
        });
      }
    }
  }

  return {
    answer: assistantAnswer,
    referencedMeetings: referenced,
    retrievedCount: retrievedChunks.length,
  };
}

function getChatHistory(sessionId) {
  if (!chatSessions.has(sessionId)) return [];
  return chatSessions.get(sessionId).messages || [];
}

function clearChatSession(sessionId) {
  chatSessions.delete(sessionId);
}

module.exports = {
  summarizeTranscript,
  normalizeSummarySchema,
  chunkTranscriptEntries,
  initChatSession,
  chatWithMeeting,
  chatAcrossAllMeetings,
  getChatHistory,
  clearChatSession,
};
