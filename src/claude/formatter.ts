const MAX_CARD_LENGTH = 5000;
const MAX_CODE_BLOCK_LENGTH = 3000;

/**
 * Format Claude output for Feishu card display.
 * Feishu cards support a subset of Markdown.
 */
export function formatForFeishu(text: string): string {
  if (!text) return "";

  let result = text;

  // Truncate overly long code blocks
  result = result.replace(
    /```[\s\S]*?```/g,
    (match) => {
      if (match.length > MAX_CODE_BLOCK_LENGTH) {
        const lang = match.match(/^```(\w*)/)?.[1] ?? "";
        const truncated = match.slice(0, MAX_CODE_BLOCK_LENGTH - 50);
        return `${truncated}\n... (truncated)\n\`\`\``;
      }
      return match;
    }
  );

  // Overall length limit
  if (result.length > MAX_CARD_LENGTH) {
    result = result.slice(0, MAX_CARD_LENGTH) + "\n\n... (output truncated)";
  }

  return result;
}

/**
 * Build a simple Feishu interactive card JSON.
 */
export function buildCard(opts: {
  title?: string;
  content: string;
  footer?: string;
  color?: "blue" | "green" | "red" | "orange" | "grey";
}): string {
  const header: any = opts.title
    ? {
        template: opts.color ?? "blue",
        title: { tag: "plain_text", content: opts.title },
      }
    : undefined;

  const elements: any[] = [
    {
      tag: "div",
      text: {
        tag: "lark_md",
        content: opts.content,
      },
    },
  ];

  if (opts.footer) {
    elements.push({
      tag: "hr",
    });
    elements.push({
      tag: "note",
      elements: [
        {
          tag: "lark_md",
          content: opts.footer,
        },
      ],
    });
  }

  return JSON.stringify({
    config: { wide_screen_mode: true },
    ...(header ? { header } : {}),
    elements,
  });
}

/**
 * Build a streaming-state card (shown while Claude is working).
 */
export function buildStreamingCard(opts: {
  content: string;
  toolName?: string;
  cwd: string;
  elapsed?: number;
}): string {
  const statusParts: string[] = [];
  if (opts.toolName) {
    statusParts.push(`⚡ Running: ${opts.toolName}`);
  }
  statusParts.push(`📂 ${opts.cwd}`);
  if (opts.elapsed != null) {
    statusParts.push(`⏱ ${Math.round(opts.elapsed / 1000)}s`);
  }

  return buildCard({
    title: "Claude Code",
    content: opts.content || "🤔 Thinking...",
    footer: statusParts.join(" | "),
    color: "blue",
  });
}

/**
 * Build the final result card.
 */
export function buildResultCard(opts: {
  content: string;
  cwd: string;
  elapsed: number;
  sessionId?: string;
  cost?: number;
  error?: boolean;
}): string {
  const footerParts = [`📂 ${cwdShort(opts.cwd)}`, `⏱ ${Math.round(opts.elapsed / 1000)}s`];
  if (opts.cost != null && opts.cost > 0) {
    footerParts.push(`💰 $${opts.cost.toFixed(3)}`);
  }
  if (opts.sessionId) {
    footerParts.push(`🔗 ${opts.sessionId.slice(0, 8)}`);
  }
  return buildCard({
    title: "Claude Code",
    content: formatForFeishu(opts.content),
    footer: footerParts.join(" | "),
    color: opts.error ? "red" : "green",
  });
}

/** Shorten cwd for display */
function cwdShort(cwd: string): string {
  const home = process.env.HOME ?? "";
  if (home && cwd.startsWith(home)) {
    return "~" + cwd.slice(home.length);
  }
  return cwd;
}
