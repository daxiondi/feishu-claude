import { spawn, type ChildProcess } from "node:child_process";
import { log } from "../core/logger.js";

export interface ClaudeQueryOptions {
  prompt: string;
  cwd: string;
  resumeSessionId?: string;
  maxTurns?: number;
  /** System prompt prepended to the user prompt */
  systemContext?: string;
}

export interface ClaudeResult {
  text: string;
  sessionId: string;
  cost?: number;
}

export interface ClaudeCallbacks {
  /** Called with each step update (accumulated markdown, current tool, last file path touched) */
  onProgress: (markdown: string, toolName?: string, lastFilePath?: string) => void;
  /** Called on completion */
  onComplete: (result: ClaudeResult) => void;
  /** Called on error */
  onError: (error: Error) => void;
}

interface ActiveQuery {
  child: ChildProcess;
  /** Send a follow-up user message to the running Claude process */
  sendInput: (text: string) => void;
}

const activeQueries = new Map<string, ActiveQuery>();

/** Session IDs created by the bridge (to exclude from session watcher) */
const bridgeSessionIds = new Set<string>();

export function isBridgeSession(sessionId: string): boolean {
  return bridgeSessionIds.has(sessionId);
}

/**
 * Send a follow-up message to a running Claude process.
 * Used for: compact confirmation, plan selection, general follow-up.
 * Returns true if a message was sent.
 */
export function sendFollowUp(sessionKey: string, text: string): boolean {
  const query = activeQueries.get(sessionKey);
  if (!query) return false;
  query.sendInput(text);
  return true;
}

/**
 * Execute claude CLI with bidirectional communication.
 */
export async function executeClaudeQuery(
  sessionKey: string,
  options: ClaudeQueryOptions,
  callbacks: ClaudeCallbacks
): Promise<void> {
  log.info(`[Claude] Starting query for ${sessionKey}, cwd=${options.cwd}`);
  log.info(`[Claude] Prompt: ${options.prompt.slice(0, 200)}`);

  return new Promise<void>((resolve) => {
    const args = [
      "--output-format", "stream-json",
      "--input-format", "stream-json",
      "--verbose",
      "--max-turns", String(options.maxTurns ?? 50),
      "--permission-mode", "bypassPermissions",
    ];
    if (options.resumeSessionId) {
      args.push("--resume", options.resumeSessionId);
    }

    const claudeCmd = `claude ${args.join(" ")}`;
    log.info(`[Claude] Command: ${claudeCmd}`);

    const child = spawn("zsh", ["-l", "-c", claudeCmd], {
      cwd: options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, CLAUDECODE: undefined },
    });

    // Keep stdin open for follow-up messages
    const sendInput = (text: string) => {
      if (child.stdin!.destroyed) {
        log.warn(`[Claude] stdin already closed, cannot send: ${text.slice(0, 100)}`);
        return;
      }
      const msg = JSON.stringify({
        type: "user",
        message: { role: "user", content: text },
      });
      log.info(`[Claude] Sending follow-up: ${text.slice(0, 100)}`);
      child.stdin!.write(msg + "\n");
    };

    activeQueries.set(sessionKey, { child, sendInput });

    let sessionId = "";
    let resultText = "";
    let cost = 0;
    let buffer = "";

    // Step tracking
    const steps: string[] = [];
    let currentToolName: string | undefined;
    let lastFilePath: string | undefined;
    let stepCount = 0;
    let resultDelivered = false;

    function pushStep(content: string) {
      steps.push(content);
      callbacks.onProgress(steps.join("\n\n"), currentToolName, lastFilePath);
    }

    // Send initial prompt (with system context if provided)
    const fullPrompt = options.systemContext
      ? `${options.systemContext}\n\n---\n\n${options.prompt}`
      : options.prompt;
    const inputMsg = JSON.stringify({
      type: "user",
      message: { role: "user", content: fullPrompt },
    });
    child.stdin!.write(inputMsg + "\n");
    // DO NOT close stdin — keep open for follow-up

    // Idle timer — detect when Claude is waiting for input
    let lastActivity = Date.now();
    let idleWarned = false;
    const IDLE_TIMEOUT_MS = 50_000;

    const idleTimer = setInterval(() => {
      if (resultDelivered) { clearInterval(idleTimer); return; }
      const idle = Date.now() - lastActivity;
      if (idle > IDLE_TIMEOUT_MS && !idleWarned) {
        idleWarned = true;
        pushStep("⏸️ **Claude 可能在等待你的输入**\n直接回复消息即可，你的回复会转发给 Claude。");
      }
    }, 5000);

    function resetIdleTimer() {
      lastActivity = Date.now();
      idleWarned = false;
    }

    // Parse stream-json output
    child.stdout!.on("data", (data: Buffer) => {
      resetIdleTimer();
      buffer += data.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          handleMessage(JSON.parse(line));
        } catch {
          // Non-JSON stdout — could be interactive prompt
          const text = line.trim();
          if (text) {
            log.info(`[Claude:stdout:raw] ${text.slice(0, 300)}`);
            pushStep(`> ${text}`);
          }
        }
      }
    });

    child.stderr!.on("data", (data: Buffer) => {
      resetIdleTimer();
      const text = data.toString().trim();
      if (text) {
        log.warn(`[Claude:stderr] ${text.slice(0, 500)}`);
        // Show non-trivial stderr to user (skip spawn info)
        if (!text.startsWith("Spawning")) {
          pushStep(`⚠️ ${text.slice(0, 300)}`);
        }
      }
    });

    function handleMessage(msg: any) {
      log.debug(`[Claude] msg type=${msg.type}, subtype=${msg.subtype ?? "-"}`);

      switch (msg.type) {
        case "system": {
          sessionId = msg.session_id ?? sessionId;
          if (msg.subtype === "init") {
            log.info(`[Claude] Session initialized: ${sessionId}`);
            if (sessionId) bridgeSessionIds.add(sessionId);
          }
          if (msg.subtype === "compact_boundary") {
            log.info(`[Claude] Compact boundary received`);
            pushStep("♻️ *上下文已压缩*");
          }
          break;
        }

        case "assistant": {
          const content = msg.message?.content;
          if (!Array.isArray(content)) break;

          for (const block of content) {
            if (block.type === "thinking" && block.thinking) {
              const thinking = block.thinking.length > 500
                ? block.thinking.slice(0, 500) + "..."
                : block.thinking;
              pushStep(`> 💭 *思考中...*\n> ${thinking.replace(/\n/g, "\n> ")}`);
            }

            if (block.type === "text" && block.text) {
              log.info(`[Claude] Text (${block.text.length} chars)`);
              pushStep(block.text);
            }

            if (block.type === "tool_use") {
              stepCount++;
              currentToolName = block.name ?? "unknown";
              const inputStr = formatToolInput(block.name, block.input);
              log.info(`[Claude] Tool [${stepCount}]: ${block.name}`);

              // Track last file path for card display
              const filePath = block.input?.file_path ?? block.input?.path;
              if (typeof filePath === "string") {
                lastFilePath = filePath;
              }
              // Track Bash cwd if present
              if (block.name === "Bash" && block.input?.command) {
                const cdMatch = (block.input.command as string).match(/^cd\s+(.+)/);
                if (cdMatch) lastFilePath = cdMatch[1];
              }

              // Detect AskUserQuestion — this is Claude asking the user something
              if (block.name === "AskUserQuestion") {
                const questions = block.input?.questions;
                if (Array.isArray(questions)) {
                  for (const q of questions) {
                    let qText = `❓ **${q.question}**\n`;
                    if (Array.isArray(q.options)) {
                      q.options.forEach((opt: any, i: number) => {
                        qText += `\n**${i + 1}.** ${opt.label}`;
                        if (opt.description) qText += ` — ${opt.description}`;
                      });
                    }
                    qText += "\n\n*回复数字选择，或输入文字回答*";
                    pushStep(qText);
                  }
                } else {
                  pushStep(`❓ **Claude 在等待你的回答...**\n\n${inputStr}`);
                }
              } else {
                pushStep(`**[${stepCount}] ${toolEmoji(block.name)} ${block.name}**\n${inputStr}`);
              }
            }
          }
          break;
        }

        case "user": {
          // Tool results
          const content = msg.message?.content;
          if (!Array.isArray(content)) break;

          for (const block of content) {
            if (block.type === "tool_result") {
              const resultContent = extractToolResult(block.content);
              if (resultContent) {
                const truncated = resultContent.length > 800
                  ? resultContent.slice(0, 800) + "\n... (truncated)"
                  : resultContent;
                pushStep(`\`\`\`\n${truncated}\n\`\`\``);
              }
            }
          }
          break;
        }

        case "result": {
          resultText = msg.result ?? "";
          sessionId = msg.session_id ?? sessionId;
          cost = msg.total_cost_usd ?? 0;
          log.info(
            `[Claude] Result: turns=${msg.num_turns}, cost=$${cost.toFixed(3)}, error=${msg.is_error}`
          );
          // Deliver result immediately, don't wait for process exit
          resultDelivered = true;
          clearInterval(idleTimer);
          const finalText = resultText || steps.join("\n\n");
          callbacks.onComplete({ text: finalText, sessionId, cost });
          // Close stdin to let process exit gracefully
          if (!child.stdin!.destroyed) {
            child.stdin!.end();
          }
          break;
        }
      }
    }

    child.on("close", (code) => {
      clearInterval(idleTimer);
      activeQueries.delete(sessionKey);
      log.info(`[Claude] Process exited with code ${code}`);

      // If result was already delivered via handleMessage, just resolve
      if (resultDelivered) {
        resolve();
        return;
      }

      const finalText = resultText || steps.join("\n\n");
      if (finalText) {
        callbacks.onComplete({ text: finalText, sessionId, cost });
      } else if (code !== 0) {
        callbacks.onError(new Error(`Claude process exited with code ${code}`));
      } else {
        callbacks.onComplete({ text: "(no output)", sessionId, cost });
      }
      resolve();
    });

    child.on("error", (err) => {
      activeQueries.delete(sessionKey);
      log.error(`[Claude] Spawn error:`, err);
      callbacks.onError(err);
      resolve();
    });
  });
}

function formatToolInput(toolName: string, input: any): string {
  if (!input) return "";
  switch (toolName) {
    case "Read":
      return `📄 \`${input.file_path ?? ""}\``;
    case "Write":
      return `📝 \`${input.file_path ?? ""}\``;
    case "Edit":
      return `✏️ \`${input.file_path ?? ""}\``;
    case "Bash":
      return `\`\`\`bash\n${input.command ?? ""}\n\`\`\``;
    case "Glob":
      return `🔍 \`${input.pattern ?? ""}\``;
    case "Grep":
      return `🔍 \`${input.pattern ?? ""}\` in \`${input.path ?? "."}\``;
    case "WebSearch":
      return `🌐 "${input.query ?? ""}"`;
    case "Agent":
      return `🤖 ${input.description ?? input.prompt?.slice(0, 100) ?? ""}`;
    default: {
      const str = JSON.stringify(input);
      return str.length > 300 ? str.slice(0, 300) + "..." : str;
    }
  }
}

function toolEmoji(name: string): string {
  const map: Record<string, string> = {
    Read: "📄", Write: "📝", Edit: "✏️", Bash: "💻",
    Glob: "📁", Grep: "🔍", WebSearch: "🌐", WebFetch: "🌐",
    Agent: "🤖", AskUserQuestion: "❓",
  };
  return map[name] ?? "🔧";
}

function extractToolResult(content: any): string | null {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((b: any) => b.type === "text")
      .map((b: any) => b.text)
      .join("\n") || null;
  }
  return null;
}

export async function cancelQuery(sessionKey: string): Promise<boolean> {
  const query = activeQueries.get(sessionKey);
  if (!query) return false;
  query.child.kill("SIGTERM");
  log.info(`Query cancelled: ${sessionKey}`);
  return true;
}

export async function cancelAllQueries(): Promise<void> {
  for (const [key, query] of activeQueries) {
    query.child.kill("SIGTERM");
    log.info(`Cancelled: ${key}`);
  }
  activeQueries.clear();
}

export function activeQueryCount(): number {
  return activeQueries.size;
}
