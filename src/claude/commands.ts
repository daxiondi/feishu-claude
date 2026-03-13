import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { getConfig } from "../core/config-schema.js";
import { sessionManager } from "./session-manager.js";
import { cancelQuery, activeQueryCount } from "./agent.js";
import { handleLoop } from "./loop.js";

export interface CommandResult {
  handled: boolean;
  reply?: string;
}

export function handleCommand(
  text: string,
  sessionKey: string,
  senderId: string,
  chatId?: string,
): CommandResult {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return { handled: false };

  const [cmd, ...args] = trimmed.split(/\s+/);

  switch (cmd) {
    case "/help":
      return { handled: true, reply: buildHelp() };
    case "/cd":
      return { handled: true, reply: handleCd(args.join(" "), sessionKey) };
    case "/projects":
      return { handled: true, reply: handleProjects(sessionKey) };
    case "/status":
      return { handled: true, reply: handleStatus() };
    case "/cancel":
      return { handled: true, reply: handleCancel(sessionKey) };
    case "/new":
      return { handled: true, reply: handleNew(sessionKey) };
    case "/session":
      return { handled: true, reply: handleSession(sessionKey) };
    case "/resume":
      return { handled: true, reply: handleResume(args.join(" "), sessionKey) };
    case "/loop":
      return { handled: true, reply: handleLoop(args.join(" "), sessionKey, chatId ?? "") };
    default:
      return { handled: false };
  }
}

function buildHelp(): string {
  return [
    "**Claude Code 飞书桥命令**",
    "",
    "`/cd <项目名|路径>` — 绑定工作目录（群聊只需设一次）",
    "`/projects` — 列出可用项目",
    "`/new` — 清空上下文，重新开始",
    "`/loop 5m <任务>` — 定时执行（支持 s/m/h）",
    "`/loop list` — 查看定时任务",
    "`/loop stop` — 停止所有定时任务",
    "`/cancel` — 中止当前任务",
    "`/resume <session_id>` — 续接电脑上的会话",
    "`/session` — 显示 session ID（电脑续接）",
    "`/status` — 系统状态",
    "`/help` — 本帮助",
    "",
    "**推荐用法：**",
    "一个群 = 一个项目，拉机器人进群后发 `/cd harpoon` 绑定，之后直接聊天即可。",
    "新建群 = 新项目的干净上下文。",
    "",
    "**电脑续接：**",
    "```",
    "claude --resume <session_id>",
    "```",
  ].join("\n");
}

function handleCd(target: string, sessionKey: string): string {
  if (!target) return "用法: `/cd <项目名>` 或 `/cd <绝对路径>`\n\n发 `/projects` 查看可用项目。";

  const cfg = getConfig();
  const projectPath = cfg.claude.allowedProjects?.[target];
  const resolvedPath = projectPath ?? resolve(target);

  if (!existsSync(resolvedPath)) {
    return `路径不存在: \`${resolvedPath}\``;
  }

  // Switch cwd — each project keeps its own Claude context
  sessionManager.setCwd(sessionKey, resolvedPath);
  const existingSession = sessionManager.getClaudeSessionId(sessionKey);

  if (existingSession) {
    return `已切换到: \`${resolvedPath}\`\n已有上下文，对话将继续。发 \`/new\` 可重置。`;
  }
  return `已切换到: \`${resolvedPath}\`\n新项目，上下文为空。`;
}

function handleProjects(sessionKey: string): string {
  const cfg = getConfig();
  const projects = cfg.claude.allowedProjects;
  const session = sessionManager.getAll().find(s => s.key === sessionKey);
  const currentCwd = session?.cwd ?? cfg.claude.defaultCwd;
  const projectSessions = sessionManager.getProjectSessions(sessionKey);

  const lines = ["**可用项目：**", ""];

  // Default
  const isDefault = currentCwd === cfg.claude.defaultCwd;
  const defaultHasCtx = projectSessions.has(cfg.claude.defaultCwd);
  lines.push(`${isDefault ? "▶" : "　"} **default**: \`${cfg.claude.defaultCwd}\`${defaultHasCtx ? " 💬" : ""}`);

  if (projects) {
    for (const [name, path] of Object.entries(projects)) {
      const isCurrent = currentCwd === path;
      const hasCtx = projectSessions.has(path);
      lines.push(`${isCurrent ? "▶" : "　"} **${name}**: \`${path}\`${hasCtx ? " 💬" : ""}`);
    }
  }

  lines.push("", "▶ = 当前项目 | 💬 = 有上下文");
  lines.push("用 `/cd <项目名>` 切换，每个项目上下文独立");
  return lines.join("\n");
}

function handleStatus(): string {
  const sessions = sessionManager.getAll();
  const active = sessions.filter((s) => s.busy);
  const idle = sessions.filter((s) => !s.busy);

  const lines = [`**活跃查询:** ${activeQueryCount()}`, ""];

  if (active.length) {
    lines.push("**进行中：**");
    for (const s of active) {
      lines.push(`- \`${s.key}\` → \`${s.cwd}\``);
    }
    lines.push("");
  }

  if (idle.length) {
    lines.push(`**空闲会话:** ${idle.length}`);
    for (const s of idle) {
      const age = Math.round((Date.now() - s.lastActive) / 60000);
      lines.push(`- \`${s.key}\` (${age}分钟前)`);
    }
  }

  return lines.join("\n");
}

function handleCancel(sessionKey: string): string {
  cancelQuery(sessionKey);
  return "正在取消当前任务...";
}

function handleNew(sessionKey: string): string {
  sessionManager.clearCurrentProject(sessionKey);
  return "当前项目会话已重置，上下文已清空。\n发消息开始新对话。\n其他项目的上下文不受影响。";
}

function handleSession(sessionKey: string): string {
  const claudeSessionId = sessionManager.getClaudeSessionId(sessionKey);
  const session = sessionManager.getAll().find(s => s.key === sessionKey);
  if (!claudeSessionId) {
    return "当前没有活跃的 Claude 会话。\n先发一条消息创建会话。";
  }

  return [
    "**当前会话信息：**",
    "",
    `Session ID: \`${claudeSessionId}\``,
    `工作目录: \`${session?.cwd ?? "unknown"}\``,
    "",
    "**电脑上续接：**",
    "```",
    `cd ${session?.cwd ?? "."}`,
    `claude --resume ${claudeSessionId}`,
    "```",
  ].join("\n");
}

function handleResume(sessionId: string, sessionKey: string): string {
  if (!sessionId) {
    return "用法: `/resume <session_id>`\n\n在电脑终端运行 `claude` 后，用 `/session` 查看 session ID，然后在飞书群里 `/resume` 即可续接。";
  }

  const trimmedId = sessionId.trim();
  sessionManager.setClaudeSessionId(sessionKey, trimmedId);
  return `已绑定会话: \`${trimmedId.slice(0, 8)}...\`\n下次发消息将续接该上下文。`;
}
