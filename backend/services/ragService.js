/**
 * MeetScribe Hybrid RAG Retrieval Engine
 *
 * Chunks meeting summaries and verbatim transcripts into overlapping passages,
 * ranks them using BM25 + TF-IDF Cosine Similarity fused with Reciprocal Rank
 * Fusion (RRF), and selects diverse top-K context within a strict token budget.
 */

const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "been", "by", "did", "do", "does",
  "for", "from", "had", "has", "have", "he", "her", "his", "how", "i", "in",
  "is", "it", "its", "me", "my", "of", "on", "or", "our", "she", "that", "the",
  "their", "them", "they", "this", "to", "us", "was", "we", "were", "what",
  "when", "where", "which", "who", "why", "will", "with", "you", "your",
]);

function tokenize(text, includeBigrams = true) {
  if (!text || typeof text !== "string") return [];
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9\s_-]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 1 && !STOPWORDS.has(w));

  if (!includeBigrams || words.length < 2) return words;

  const tokens = [...words];
  for (let i = 0; i < words.length - 1; i++) {
    tokens.push(`${words[i]}_${words[i + 1]}`);
  }
  return tokens;
}

function formatMeetingDate(createdAt) {
  if (!createdAt) return "Recent Date";
  return new Date(createdAt).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * Converts meeting records into structured summary chunks and overlapping
 * verbatim transcript chunks.
 */
function buildMeetingChunks(meetings = [], options = {}) {
  const entriesPerChunk = options.entriesPerChunk ?? 10;
  const overlapEntries = options.overlapEntries ?? 2;
  const chunks = [];

  for (const m of meetings) {
    const title = m.title || m.summary?.title || "Untitled Meeting";
    const dateStr = formatMeetingDate(m.createdAt);
    const createdAtMs = m.createdAt ? new Date(m.createdAt).getTime() : 0;
    const summary = m.summary || {};

    const overview = summary.overview || m.overview || "No overview recorded.";
    const decisions = Array.isArray(summary.keyDecisions) && summary.keyDecisions.length > 0
      ? summary.keyDecisions.map((d) => `  * ${d}`).join("\n")
      : "  * None recorded";
    const actions = Array.isArray(summary.actionItems) && summary.actionItems.length > 0
      ? summary.actionItems
          .map((a) => `  * [Priority: ${a.priority || "medium"}] ${a.task} (Owner: ${a.owner || "Team"})`)
          .join("\n")
      : "  * None recorded";
    const speakers = Array.isArray(summary.speakerBreakdown) && summary.speakerBreakdown.length > 0
      ? summary.speakerBreakdown.map((s) => `  * ${s.speaker}: ${s.summary}`).join("\n")
      : "  * Not recorded";

    const summaryContent = [
      `[SUMMARY] Meeting: "${title}" (Session ID: ${m.sessionId}) | Date: ${dateStr}`,
      `Overview:\n${overview}`,
      `Key Decisions:\n${decisions}`,
      `Action Items:\n${actions}`,
      `Speaker Contributions:\n${speakers}`,
    ].join("\n\n");

    chunks.push({
      chunkId: `${m.sessionId}:summary`,
      sessionId: m.sessionId,
      title,
      createdAt: m.createdAt,
      createdAtMs,
      dateStr,
      type: "summary",
      content: summaryContent,
    });

    const transcript = Array.isArray(m.transcript) ? m.transcript : [];
    if (transcript.length > 0) {
      const step = Math.max(1, entriesPerChunk - overlapEntries);
      let chunkIdx = 0;
      for (let start = 0; start < transcript.length; start += step) {
        const slice = transcript.slice(start, start + entriesPerChunk);
        const lines = slice.map((e) => {
          const ts = e.timestamp ? new Date(e.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
          const tsPrefix = ts ? `[${ts}] ` : "";
          return `${tsPrefix}[${e.speaker || "Speaker"}]: ${e.text || ""}`;
        });

        const transcriptContent = [
          `[TRANSCRIPT EXCERPT #${chunkIdx + 1}] Meeting: "${title}" (Session ID: ${m.sessionId}) | Date: ${dateStr}`,
          lines.join("\n"),
        ].join("\n");

        chunks.push({
          chunkId: `${m.sessionId}:transcript:${chunkIdx}`,
          sessionId: m.sessionId,
          title,
          createdAt: m.createdAt,
          createdAtMs,
          dateStr,
          type: "transcript",
          content: transcriptContent,
        });

        chunkIdx++;
        if (start + entriesPerChunk >= transcript.length) break;
      }
    }
  }

  return chunks;
}

/**
 * Scores and retrieves top-K chunks via Hybrid BM25 + TF-IDF Cosine + RRF.
 */
function retrieveRelevantChunks(query, meetings = [], options = {}) {
  const topK = options.topK ?? 8;
  const maxContextChars = options.maxContextChars ?? 16000;
  const maxChunksPerMeeting = options.maxChunksPerMeeting ?? 3;

  const chunks = buildMeetingChunks(meetings, options);
  if (chunks.length === 0) return [];

  const queryTokens = tokenize(query);
  if (queryTokens.length === 0) {
    // Broad query with no meaningful terms: return newest summary chunks
    return chunks
      .filter((c) => c.type === "summary")
      .sort((a, b) => b.createdAtMs - a.createdAtMs)
      .slice(0, topK)
      .map((c, idx) => ({ ...c, score: 1 / (idx + 1), matchCount: 0 }));
  }

  const N = chunks.length;
  const docTokensList = chunks.map((c) => tokenize(c.content));
  const avgDocLen = docTokensList.reduce((acc, t) => acc + t.length, 0) / Math.max(1, N);

  // Document frequency & term frequency maps
  const df = new Map();
  const tfList = docTokensList.map((tokens) => {
    const tf = new Map();
    const seen = new Set();
    for (const tok of tokens) {
      tf.set(tok, (tf.get(tok) || 0) + 1);
      if (!seen.has(tok)) {
        seen.add(tok);
        df.set(tok, (df.get(tok) || 0) + 1);
      }
    }
    return tf;
  });

  // Query TF map
  const queryTf = new Map();
  for (const qt of queryTokens) {
    queryTf.set(qt, (queryTf.get(qt) || 0) + 1);
  }

  // BM25 + TF-IDF cosine per document
  const k1 = 1.5;
  const b = 0.75;

  const scored = chunks.map((chunk, idx) => {
    const docTokens = docTokensList[idx];
    const docLen = docTokens.length;
    const docTf = tfList[idx];

    let bm25 = 0;
    let dotProduct = 0;
    let queryNormSq = 0;
    let matchCount = 0;

    for (const [qt, qFreq] of queryTf.entries()) {
      const docFreq = df.get(qt) || 0;
      const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
      const qWeight = qFreq * idf;
      queryNormSq += qWeight * qWeight;

      const f = docTf.get(qt) || 0;
      if (f > 0) {
        matchCount++;
        const denom = f + k1 * (1 - b + b * (docLen / Math.max(1, avgDocLen)));
        bm25 += idf * ((f * (k1 + 1)) / denom);

        const dWeight = (1 + Math.log(f)) * idf;
        dotProduct += qWeight * dWeight;
      }
    }

    let docNormSq = 0;
    for (const [tok, f] of docTf.entries()) {
      const docFreq = df.get(tok) || 0;
      const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
      const dWeight = (1 + Math.log(f)) * idf;
      docNormSq += dWeight * dWeight;
    }

    const cosine =
      queryNormSq > 0 && docNormSq > 0
        ? dotProduct / (Math.sqrt(queryNormSq) * Math.sqrt(docNormSq))
        : 0;

    return {
      chunk,
      idx,
      bm25,
      cosine,
      matchCount,
    };
  });

  // Compute Reciprocal Rank Fusion (RRF) over BM25 and TF-IDF Cosine ranks
  const byBm25 = [...scored].sort((a, b) => b.bm25 - a.bm25);
  const byCosine = [...scored].sort((a, b) => b.cosine - a.cosine);

  const bm25Rank = new Map(byBm25.map((item, r) => [item.idx, r + 1]));
  const cosineRank = new Map(byCosine.map((item, r) => [item.idx, r + 1]));
  const rrfK = 60;

  // Max timestamp for mild recency tie-breaker
  const maxCreatedAt = Math.max(1, ...chunks.map((c) => c.createdAtMs || 0));

  const ranked = scored
    .map((item) => {
      const rBm25 = bm25Rank.get(item.idx);
      const rCos = cosineRank.get(item.idx);
      const rrf = item.matchCount > 0 ? 1 / (rrfK + rBm25) + 1 / (rrfK + rCos) : 0;
      const summaryBonus = item.chunk.type === "summary" && item.matchCount > 0 ? 0.002 : 0;
      const recencyScore = item.chunk.createdAtMs > 0 ? (item.chunk.createdAtMs / maxCreatedAt) * 0.001 : 0;

      return {
        ...item.chunk,
        score: Number((rrf + summaryBonus + recencyScore).toFixed(6)),
        bm25: item.bm25,
        cosine: item.cosine,
        matchCount: item.matchCount,
      };
    })
    .sort((a, b) => b.score - a.score);

  // If zero lexical matches (e.g. generic query like "Summarize everything"), pick newest summary chunks
  const hasAnyMatches = ranked.some((r) => r.matchCount > 0);
  const candidatePool = hasAnyMatches
    ? ranked.filter((r) => r.matchCount > 0 || r.type === "summary")
    : ranked.filter((r) => r.type === "summary").sort((a, b) => b.createdAtMs - a.createdAtMs);

  const selected = [];
  const perMeetingCount = new Map();
  let totalChars = 0;

  for (const item of candidatePool) {
    if (selected.length >= topK) break;
    const count = perMeetingCount.get(item.sessionId) || 0;
    if (count >= maxChunksPerMeeting) continue;
    if (selected.length > 0 && totalChars + item.content.length > maxContextChars) continue;

    selected.push(item);
    perMeetingCount.set(item.sessionId, count + 1);
    totalChars += item.content.length;
  }

  return selected;
}

module.exports = {
  tokenize,
  buildMeetingChunks,
  retrieveRelevantChunks,
};
