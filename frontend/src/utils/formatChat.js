import React from "react";

function renderInlineBold(text) {
  const parts = String(text || "").split(/(\*\*[^*]+\*\*)/g);
  return parts.map((part, idx) => {
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      return <strong key={idx}>{part.slice(2, -2)}</strong>;
    }
    return <React.Fragment key={idx}>{part}</React.Fragment>;
  });
}

/**
 * Safely converts simple markdown-like LLM output (headings, bullets, bold, quotes)
 * into clean React elements without using dangerouslySetInnerHTML.
 */
export function renderChatMessage(text) {
  const lines = String(text || "").split(/\r?\n/);

  return lines.map((rawLine, idx) => {
    const line = rawLine.trim();

    if (!line) {
      return <div key={idx} style={{ height: 6 }} />;
    }

    // Ignore markdown table separator rows like | :--- | :--- |
    if (/^\|?[\s:-]+\|[\s|:-]*$/.test(line)) {
      return null;
    }

    // Headings (### Title)
    const headingMatch = line.match(/^#{1,4}\s+(.+)$/);
    if (headingMatch) {
      return (
        <div key={idx} style={{ fontWeight: 700, marginTop: idx > 0 ? 8 : 0, marginBottom: 4 }}>
          {renderInlineBold(headingMatch[1])}
        </div>
      );
    }

    // Blockquotes (> quote)
    if (line.startsWith(">")) {
      const quoteText = line.replace(/^>\s*/, "");
      return (
        <div
          key={idx}
          style={{
            borderLeft: "2px solid rgba(139, 92, 246, 0.55)",
            paddingLeft: 10,
            margin: "4px 0",
            opacity: 0.9,
          }}
        >
          {renderInlineBold(quoteText)}
        </div>
      );
    }

    // Bullets (* item or - item)
    const bulletMatch = line.match(/^[-*•]\s+(.+)$/);
    if (bulletMatch) {
      return (
        <div key={idx} style={{ display: "flex", gap: 8, paddingLeft: 4, marginBottom: 3 }}>
          <span>•</span>
          <span>{renderInlineBold(bulletMatch[1])}</span>
        </div>
      );
    }

    // Pipe-delimited table row fallback -> readable inline line
    if (line.startsWith("|") && line.endsWith("|")) {
      const cells = line
        .slice(1, -1)
        .split("|")
        .map((c) => c.trim())
        .filter(Boolean);
      return (
        <div key={idx} style={{ paddingLeft: 4, marginBottom: 3 }}>
          {renderInlineBold(cells.join(" — "))}
        </div>
      );
    }

    return (
      <div key={idx} style={{ marginBottom: 3 }}>
        {renderInlineBold(line)}
      </div>
    );
  });
}
