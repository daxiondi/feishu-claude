import fs from "node:fs";
import path from "node:path";
import type * as Lark from "@larksuiteoapi/node-sdk";
import { log } from "../core/logger.js";
import { sessionManager } from "./session-manager.js";
import { executeClaudeQuery } from "./agent.js";
import { buildStreamingCard, buildResultCard, formatForFeishu } from "./formatter.js";

interface LoopTask {
  id: string;
  sessionKey: string;
  chatId: string;
  prompt: string;
  intervalMs: number;
  timer: NodeJS.Timeout;
  createdAt: number;
  lastRun?: number;
  runCount: number;
}

/** Persisted shape (no timer handle, no runCount runtime state) */
interface PersistedLoopTask {
  id: string;
  sessionKey: string;
  chatId: string;
  prompt: string;
  intervalMs: number;
  createdAt: number;
}

const LOOP_STORE_PATH = path.join(process.cwd(), "data", "loops.json");

const activeTasks = new Map<string, LoopTask>();
let larkClient: Lark.Client | null = null;

function saveLoops(): void {
  try {
    const dir = path.dirname(LOOP_STORE_PATH);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const persisted: PersistedLoopTask[] = Array.from(activeTasks.values()).map(t => ({
      id: t.id,
      sessionKey: t.sessionKey,
      chatId: t.chatId,
      prompt: t.prompt,
      intervalMs: t.intervalMs,
      createdAt: t.createdAt,
    }));
    fs.writeFileSync(LOOP_STORE_PATH, JSON.stringify(persisted, null, 2), "utf8");
  } catch (err) {
    log.error("[Loop] Failed to save loops:", err);
  }
}

function loadLoops(): void {
  try {
    if (!fs.existsSync(LOOP_STORE_PATH)) return;
    const raw = fs.readFileSync(LOOP_STORE_PATH, "utf8");
    const persisted: PersistedLoopTask[] = JSON.parse(raw);
    if (!Array.isArray(persisted) || persisted.length === 0) return;

    for (const p of persisted) {
      // Restore session bindings so runLoopTask can find the session
      sessionManager.getOrCreate(p.sessionKey, process.cwd());
      sessionManager.setCwd(p.sessionKey, process.cwd());

      const task: LoopTask = {
        ...p,
        runCount: 0,
        timer: setInterval(() => runLoopTask(p.id), p.intervalMs),
      };
      activeTasks.set(p.id, task);
      log.info(`[Loop] Restored task ${p.id}: "${p.prompt.slice(0, 50)}" every ${formatInterval(p.intervalMs)}`);
    }
    log.info(`[Loop] Loaded ${persisted.length} persisted task(s) from ${LOOP_STORE_PATH}`);
  } catch (err) {
    log.error("[Loop] Failed to load loops:", err);
  }
}

export function initLoop(client: Lark.Client): void {
  larkClient = client;
  loadLoops();
}

/**
 * Handle /loop command.
 * Usage:
 *   /loop 5m check build status
 *   /loop 1h run tests
 *   /loop list
 *   /loop stop [id]
 */
export function handleLoop(args: string, sessionKey: string, chatId: string): string {
  if (!args || args === "list") {
    return listTasks(sessionKey);
  }

  if (args === "stop" || args === "stop all") {
    return stopAllTasks(sessionKey);
  }

  if (args.startsWith("stop ")) {
    const id = args.slice(5).trim();
    return stopTask(id, sessionKey);
  }

  // Parse: /loop <interval> <prompt>
  const match = args.match(/^(\d+)(s|m|h)\s+(.+)$/s);
  if (!match) {
    return [
      "用法: `/loop <间隔> <任务>`",
      "",
      "示例:",
      "`/loop 5m 检查构建状态`",
      "`/loop 1h 跑一下测试`",
      "`/loop 30s 检查部署进度`",
      "",
      "`/loop list` — 查看定时任务",
      "`/loop stop` — 停止所有任务",
      "`/loop stop <id>` — 停止某个任务",
    ].join("\n");
  }

  const amount = parseInt(match[1]);
  const unit = match[2];
  const prompt = match[3].trim();

  const multiplier = { s: 1000, m: 60_000, h: 3_600_000 }[unit]!;
  const intervalMs = amount * multiplier;

  if (intervalMs < 30_000) {
    return "间隔不能小于 30 秒。";
  }
  if (intervalMs > 24 * 3_600_000) {
    return "间隔不能超过 24 小时。";
  }

  // Check if session already has too many tasks
  const sessionTasks = Array.from(activeTasks.values()).filter(t => t.sessionKey === sessionKey);
  if (sessionTasks.length >= 5) {
    return "最多 5 个定时任务。用 `/loop stop` 清除后再添加。";
  }

  const id = `loop-${Date.now().toString(36)}`;
  const intervalLabel = `${amount}${unit}`;

  const task: LoopTask = {
    id,
    sessionKey,
    chatId,
    prompt,
    intervalMs,
    createdAt: Date.now(),
    runCount: 0,
    timer: setInterval(() => runLoopTask(id), intervalMs),
  };

  activeTasks.set(id, task);
  saveLoops();
  log.info(`[Loop] Created task ${id}: "${prompt.slice(0, 50)}" every ${intervalLabel}`);

  return `定时任务已创建: \`${id}\`\n\n每 **${intervalLabel}** 执行: ${prompt}\n\n用 \`/loop stop ${id}\` 停止。`;
}

async function runLoopTask(taskId: string): Promise<void> {
  const task = activeTasks.get(taskId);
  if (!task || !larkClient) return;

  task.runCount++;
  task.lastRun = Date.now();
  log.info(`[Loop] Running task ${taskId} (#${task.runCount}): ${task.prompt.slice(0, 50)}`);

  const session = sessionManager.getAll().find(s => s.key === task.sessionKey);
  if (!session) {
    log.warn(`[Loop] Session not found for ${taskId}, stopping task`);
    stopTask(taskId, task.sessionKey);
    return;
  }

  if (session.busy) {
    log.info(`[Loop] Session busy, skipping run #${task.runCount}`);
    return;
  }

  session.busy = true;
  const startTime = Date.now();

  // Create a card for this loop run
  let cardMessageId: string | undefined;
  try {
    const card = buildStreamingCard({
      content: `🔄 **定时任务 #${task.runCount}**\n\n${task.prompt}\n\n🤔 Thinking...`,
      cwd: session.cwd,
    });
    const resp = await larkClient.im.v1.message.create({
      params: { receive_id_type: "chat_id" },
      data: {
        receive_id: task.chatId,
        msg_type: "interactive",
        content: card,
      },
    });
    cardMessageId = (resp as any)?.data?.message_id;
  } catch (err) {
    log.error(`[Loop] Failed to create card for ${taskId}:`, err);
  }

  await executeClaudeQuery(
    task.sessionKey,
    {
      prompt: task.prompt,
      cwd: session.cwd,
      resumeSessionId: sessionManager.getClaudeSessionId(task.sessionKey),
      maxTurns: 10, // Limit turns for loop tasks
    },
    {
      onProgress: (markdown, toolName) => {
        if (!cardMessageId || !larkClient) return;
        try {
          const card = buildStreamingCard({
            content: `🔄 **定时任务 #${task.runCount}**\n\n${formatForFeishu(markdown)}`,
            toolName,
            cwd: session.cwd,
            elapsed: Date.now() - startTime,
          });
          larkClient.im.v1.message.patch({
            path: { message_id: cardMessageId },
            data: { content: card },
          }).catch(() => {});
        } catch {}
      },

      onComplete: async (result) => {
        session.busy = false;
        if (result.sessionId) {
          sessionManager.setClaudeSessionId(task.sessionKey, result.sessionId);
        }
        if (cardMessageId && larkClient) {
          try {
            const card = buildResultCard({
              content: `🔄 **定时任务 #${task.runCount}**\n\n${result.text}`,
              cwd: session.cwd,
              elapsed: Date.now() - startTime,
              cost: result.cost,
            });
            await larkClient.im.v1.message.patch({
              path: { message_id: cardMessageId },
              data: { content: card },
            });
          } catch {}
        }
        log.info(`[Loop] Task ${taskId} run #${task.runCount} completed`);
      },

      onError: async (error) => {
        session.busy = false;
        log.error(`[Loop] Task ${taskId} error:`, error.message);
        if (cardMessageId && larkClient) {
          try {
            const card = buildResultCard({
              content: `🔄 **定时任务 #${task.runCount}**\n\n**Error:** ${error.message}`,
              cwd: session.cwd,
              elapsed: Date.now() - startTime,
              error: true,
            });
            await larkClient.im.v1.message.patch({
              path: { message_id: cardMessageId },
              data: { content: card },
            });
          } catch {}
        }
      },
    },
  );
}

function listTasks(sessionKey: string): string {
  const tasks = Array.from(activeTasks.values()).filter(t => t.sessionKey === sessionKey);
  if (tasks.length === 0) {
    return "没有定时任务。\n\n用 `/loop 5m <任务>` 创建。";
  }

  const lines = ["**定时任务：**", ""];
  for (const t of tasks) {
    const interval = formatInterval(t.intervalMs);
    const age = formatInterval(Date.now() - t.createdAt);
    lines.push(`**${t.id}** — 每 ${interval}`);
    lines.push(`  ${t.prompt}`);
    lines.push(`  已运行 ${t.runCount} 次 · 创建于 ${age} 前`);
    lines.push("");
  }
  return lines.join("\n");
}

function stopTask(taskId: string, sessionKey: string): string {
  const task = activeTasks.get(taskId);
  if (!task) return `任务 \`${taskId}\` 不存在。`;
  if (task.sessionKey !== sessionKey) return `任务 \`${taskId}\` 不属于当前会话。`;

  clearInterval(task.timer);
  activeTasks.delete(taskId);
  saveLoops();
  log.info(`[Loop] Stopped task ${taskId}`);
  return `已停止: \`${taskId}\` (共运行 ${task.runCount} 次)`;
}

function stopAllTasks(sessionKey: string): string {
  const tasks = Array.from(activeTasks.values()).filter(t => t.sessionKey === sessionKey);
  if (tasks.length === 0) return "没有定时任务。";

  for (const t of tasks) {
    clearInterval(t.timer);
    activeTasks.delete(t.id);
  }
  saveLoops();
  log.info(`[Loop] Stopped all ${tasks.length} tasks for ${sessionKey}`);
  return `已停止 ${tasks.length} 个定时任务。`;
}

function formatInterval(ms: number): string {
  if (ms >= 3_600_000) return `${Math.round(ms / 3_600_000)}h`;
  if (ms >= 60_000) return `${Math.round(ms / 60_000)}m`;
  return `${Math.round(ms / 1000)}s`;
}

export function stopAllLoops(): void {
  for (const [id, task] of activeTasks) {
    clearInterval(task.timer);
    log.info(`[Loop] Stopped task ${id} (shutdown)`);
  }
  activeTasks.clear();
}
