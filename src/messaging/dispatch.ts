import type * as Lark from "@larksuiteoapi/node-sdk";
import { getConfig } from "../core/config-schema.js";
import { log } from "../core/logger.js";
import { sessionManager } from "../claude/session-manager.js";
import { handleCommand } from "../claude/commands.js";
import { executeClaudeQuery, sendFollowUp } from "../claude/agent.js";
import {
  buildStreamingCard,
  buildResultCard,
  formatForFeishu,
} from "../claude/formatter.js";

/** Throttle interval for card updates (ms) */
const UPDATE_INTERVAL_MS = 500;

/**
 * Main message dispatch: parse Feishu message → run Claude → stream to card.
 */
export async function dispatchMessage(
  client: Lark.Client,
  data: any
): Promise<void> {
  const message = data.message;
  if (!message) return;

  const chatId: string = message.chat_id;
  const messageId: string = message.message_id;
  const chatType: string = message.chat_type;
  const senderId: string = data.sender?.sender_id?.open_id ?? "";
  const threadId: string | undefined = message.thread_id;

  const text = extractText(message);
  log.info(`[Dispatch] sender=${senderId} chat=${chatId} type=${chatType}`);
  log.info(`[Dispatch] Parsed text: ${text?.slice(0, 100) ?? "(empty)"}`);
  if (!text) return;

  const cfg = getConfig();

  if (cfg.allowedUsers.length > 0 && !cfg.allowedUsers.includes(senderId)) {
    log.warn(`Blocked: ${senderId}`);
    return;
  }

  const sessionKey = sessionManager.buildKey(chatType, chatId, senderId, threadId);
  const session = sessionManager.getOrCreate(sessionKey, cfg.claude.defaultCwd);

  // Handle slash commands
  const cmdResult = handleCommand(text, sessionKey, senderId, chatId);
  if (cmdResult.handled) {
    if (cmdResult.reply) {
      await replyText(client, messageId, cmdResult.reply);
    }
    return;
  }

  // If session is busy, forward message to running Claude process (for interactive prompts)
  if (session.busy) {
    const sent = sendFollowUp(sessionKey, text);
    if (sent) {
      log.info(`[Dispatch] Forwarded to running Claude: ${text.slice(0, 100)}`);
      // React to message to confirm it was received
      try {
        await client.im.v1.messageReaction.create({
          path: { message_id: messageId },
          data: { reaction_type: { emoji_type: "OK" } },
        });
      } catch {
        // Ignore reaction errors
      }
    } else {
      await replyText(client, messageId, "⏳ 任务运行中但无法转发消息，发 `/cancel` 可以中止。");
    }
    return;
  }

  session.busy = true;
  const startTime = Date.now();
  log.info(`[Dispatch] Starting query, cwd=${session.cwd}`);

  // Create initial streaming card
  let cardMessageId: string | undefined;
  try {
    const initCard = buildStreamingCard({
      content: "🤔 Thinking...",
      cwd: session.cwd,
    });
    const cardResp = await client.im.v1.message.reply({
      path: { message_id: messageId },
      data: { content: initCard, msg_type: "interactive" },
    });
    cardMessageId = (cardResp as any)?.data?.message_id;
    log.info(`[Dispatch] Card created: ${cardMessageId}`);
  } catch (err) {
    log.error("Failed to create card:", err);
  }

  // Throttled card update
  let lastUpdateTime = 0;
  let pendingUpdate: NodeJS.Timeout | null = null;

  let displayCwd = session.cwd;

  const updateCard = (content: string, toolName?: string, filePath?: string) => {
    if (!cardMessageId) return;

    // Update display path from file operations
    if (filePath) {
      const dir = filePath.includes("/") ? filePath.replace(/\/[^/]+$/, "") : filePath;
      if (dir.startsWith("/")) displayCwd = dir;
    }

    const doUpdate = async () => {
      lastUpdateTime = Date.now();
      try {
        const card = buildStreamingCard({
          content: formatForFeishu(content),
          toolName,
          cwd: displayCwd,
          elapsed: Date.now() - startTime,
        });
        await client.im.v1.message.patch({
          path: { message_id: cardMessageId! },
          data: { content: card },
        });
      } catch {
        // Ignore rate limit errors
      }
    };

    const now = Date.now();
    const timeSinceLastUpdate = now - lastUpdateTime;

    if (timeSinceLastUpdate >= UPDATE_INTERVAL_MS) {
      // Update immediately
      doUpdate();
    } else {
      // Schedule update
      if (pendingUpdate) clearTimeout(pendingUpdate);
      pendingUpdate = setTimeout(doUpdate, UPDATE_INTERVAL_MS - timeSinceLastUpdate);
    }
  };

  // Build system context with project info (only for first message, not resume)
  let systemContext: string | undefined;
  if (!sessionManager.getClaudeSessionId(sessionKey) && cfg.claude.allowedProjects) {
    const projects = Object.entries(cfg.claude.allowedProjects)
      .map(([name, path]) => `- ${name}: ${path}`)
      .join("\n");
    systemContext = [
      `你正在通过飞书被远程调用。当前工作目录: ${session.cwd}`,
      `可用项目目录:`,
      projects,
      `当用户说"进入/切到/打开 某项目"时，直接在对应目录下操作文件即可。`,
      `回复请简洁，适合手机阅读。`,
    ].join("\n");
  }

  // Execute Claude query with streaming
  await executeClaudeQuery(
    sessionKey,
    {
      prompt: text,
      cwd: session.cwd,
      resumeSessionId: sessionManager.getClaudeSessionId(sessionKey),
      maxTurns: cfg.claude.maxTurns,
      systemContext,
    },
    {
      onProgress: (markdown, toolName, filePath) => {
        updateCard(markdown, toolName, filePath);
      },

      onComplete: async (result) => {
        session.busy = false;
        if (pendingUpdate) clearTimeout(pendingUpdate);

        if (result.sessionId) {
          sessionManager.setClaudeSessionId(sessionKey, result.sessionId);
        }

        const elapsed = Date.now() - startTime;

        if (cardMessageId) {
          try {
            const card = buildResultCard({
              content: result.text,
              cwd: displayCwd,
              elapsed,
              sessionId: result.sessionId,
              cost: result.cost,
            });
            await client.im.v1.message.patch({
              path: { message_id: cardMessageId },
              data: { content: card },
            });
          } catch (err) {
            log.error("Failed to update final card:", err);
            await replyText(client, messageId, formatForFeishu(result.text));
          }
        } else {
          await replyText(client, messageId, formatForFeishu(result.text));
        }

        log.info(`Query completed: ${sessionKey} (${Math.round(elapsed / 1000)}s)`);
      },

      onError: async (error) => {
        session.busy = false;
        if (pendingUpdate) clearTimeout(pendingUpdate);
        const elapsed = Date.now() - startTime;
        log.error(`Query error: ${sessionKey}`, error.message);

        const errorContent = `**Error:** ${error.message}`;
        if (cardMessageId) {
          try {
            const card = buildResultCard({
              content: errorContent,
              cwd: session.cwd,
              elapsed,
              error: true,
            });
            await client.im.v1.message.patch({
              path: { message_id: cardMessageId },
              data: { content: card },
            });
          } catch {
            await replyText(client, messageId, errorContent);
          }
        } else {
          await replyText(client, messageId, errorContent);
        }
      },
    }
  );
}

function extractText(message: any): string | null {
  const msgType: string = message.message_type;
  let content: any;
  try {
    content = JSON.parse(message.content ?? "{}");
  } catch {
    return null;
  }

  if (msgType === "text") {
    let text: string = content.text ?? "";
    text = text.replace(/@_user_\w+/g, "").trim();
    return text || null;
  }

  if (msgType === "post") {
    const parts: string[] = [];
    const locales = content as Record<string, any>;
    const post = locales.zh_cn ?? locales.en_us ?? Object.values(locales)[0];
    if (post?.content) {
      for (const line of post.content) {
        if (!Array.isArray(line)) continue;
        for (const node of line) {
          if (node.tag === "text") parts.push(node.text ?? "");
          if (node.tag === "a") parts.push(node.text ?? node.href ?? "");
        }
        parts.push("\n");
      }
    }
    return parts.join("").trim() || null;
  }

  return null;
}

async function replyText(
  client: Lark.Client,
  messageId: string,
  text: string
): Promise<void> {
  try {
    await client.im.v1.message.reply({
      path: { message_id: messageId },
      data: { content: JSON.stringify({ text }), msg_type: "text" },
    });
  } catch (err) {
    log.error("Failed to send reply:", err);
  }
}
