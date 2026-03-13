import { watch, existsSync, readFileSync, writeFileSync, mkdirSync, type FSWatcher } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { resolve, basename, dirname, join } from "node:path";
import { homedir } from "node:os";
import type * as Lark from "@larksuiteoapi/node-sdk";
import { getConfig } from "../core/config-schema.js";
import { sessionManager } from "./session-manager.js";
import { log } from "../core/logger.js";
import { isBridgeSession } from "./agent.js";

/**
 * Persisted mapping: projectDirName → { chatId, projectName, cwd, sessionId }
 * Survives restarts so we don't re-create groups.
 */
interface ProjectGroupMapping {
  chatId: string;
  projectName: string;
  cwd: string;
  sessionId: string;
}

const STORE_PATH = join(process.cwd(), "data", "groups.json");
const groupMappings = new Map<string, ProjectGroupMapping>(); // projectDirName → mapping

let client: Lark.Client | null = null;
const watchers: FSWatcher[] = [];

function loadMappings(): void {
  try {
    if (!existsSync(STORE_PATH)) return;
    const raw = JSON.parse(readFileSync(STORE_PATH, "utf8"));
    if (typeof raw === "object" && raw !== null) {
      for (const [key, val] of Object.entries(raw)) {
        groupMappings.set(key, val as ProjectGroupMapping);
      }
    }
    log.info(`[Watcher] Loaded ${groupMappings.size} group mappings`);
  } catch (err) {
    log.error("[Watcher] Failed to load group mappings:", err);
  }
}

function saveMappings(): void {
  try {
    const dir = dirname(STORE_PATH);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const obj: Record<string, ProjectGroupMapping> = {};
    for (const [key, val] of groupMappings) obj[key] = val;
    writeFileSync(STORE_PATH, JSON.stringify(obj, null, 2), "utf8");
  } catch (err) {
    log.error("[Watcher] Failed to save group mappings:", err);
  }
}

export async function startSessionWatcher(larkClient: Lark.Client): Promise<void> {
  const cfg = getConfig();
  if (!cfg.ownerOpenId) {
    log.warn("[Watcher] ownerOpenId not set, session watcher disabled");
    return;
  }

  client = larkClient;
  loadMappings();

  const claudeProjectsDir = resolve(homedir(), ".claude", "projects");

  // Phase 1: Restore existing mappings + scan for new/updated projects
  await syncProjects(claudeProjectsDir);

  // Phase 2: Watch for new sessions
  try {
    const watcher = watch(claudeProjectsDir, { recursive: true }, (event, filename) => {
      if (!filename || !filename.endsWith(".jsonl")) return;
      const fullPath = resolve(claudeProjectsDir, filename);
      const sessionId = basename(fullPath, ".jsonl");
      const projectDirName = basename(dirname(fullPath));

      // Wait for bridge to register, then check
      setTimeout(() => {
        if (isBridgeSession(sessionId)) {
          log.info(`[Watcher] Skipping bridge-spawned session: ${sessionId.slice(0, 8)}`);
          return;
        }

        const existing = groupMappings.get(projectDirName);
        if (existing) {
          // Project already has a group — update session if different
          if (existing.sessionId !== sessionId) {
            existing.sessionId = sessionId;
            saveMappings();
            const sessionKey = `group:${existing.chatId}`;
            sessionManager.setClaudeSessionId(sessionKey, sessionId);
            notifySessionUpdate(existing.chatId, sessionId, existing.projectName);
            log.info(`[Watcher] Updated ${existing.projectName} → session ${sessionId.slice(0, 8)}`);
          }
        } else {
          // New project — create group
          const projectName = extractProjectName(projectDirName);
          const cwd = projectDirNameToCwd(projectDirName);
          log.info(`[Watcher] New project detected: ${projectName}`);
          createGroupForProject(projectDirName, sessionId, projectName, cwd);
        }
      }, 5000);
    });
    watchers.push(watcher);
    log.info(`[Watcher] Watching ${claudeProjectsDir} for new Claude sessions`);
  } catch (err) {
    log.error("[Watcher] Failed to start watcher:", err);
  }
}

/**
 * Sync: restore saved mappings + create groups for new projects.
 */
async function syncProjects(projectsDir: string): Promise<void> {
  // First, restore session bindings for all saved mappings
  for (const [, mapping] of groupMappings) {
    const sessionKey = `group:${mapping.chatId}`;
    sessionManager.getOrCreate(sessionKey, mapping.cwd);
    sessionManager.setCwd(sessionKey, mapping.cwd);
    sessionManager.setClaudeSessionId(sessionKey, mapping.sessionId);
    log.info(`[Watcher] Restored: ${mapping.projectName} → group ${mapping.chatId.slice(0, 12)}`);
  }

  // Then scan for projects that don't have a group yet, or need session updates
  try {
    const entries = await readdir(projectsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;

      const projectDirPath = resolve(projectsDir, entry.name);
      const latestSession = await findLatestSession(projectDirPath);
      if (!latestSession) continue;

      const existing = groupMappings.get(entry.name);
      if (existing) {
        // Update session if newer
        if (existing.sessionId !== latestSession) {
          existing.sessionId = latestSession;
          const sessionKey = `group:${existing.chatId}`;
          sessionManager.setClaudeSessionId(sessionKey, latestSession);
          log.info(`[Watcher] Updated session for ${existing.projectName}: ${latestSession.slice(0, 8)}`);
        }
      } else {
        // New project — create group
        const projectName = extractProjectName(entry.name);
        const cwd = projectDirNameToCwd(entry.name);
        log.info(`[Watcher] New project: ${projectName} (${cwd}) → session ${latestSession.slice(0, 8)}`);
        await createGroupForProject(entry.name, latestSession, projectName, cwd);
      }
    }
    saveMappings();
  } catch (err) {
    log.error("[Watcher] Failed to scan projects:", err);
  }
}

async function findLatestSession(projectDir: string): Promise<string | null> {
  try {
    const files = await readdir(projectDir);
    const jsonlFiles = files.filter(f => f.endsWith(".jsonl"));
    if (jsonlFiles.length === 0) return null;

    let latest = { name: "", mtime: 0 };
    for (const f of jsonlFiles) {
      const s = await stat(resolve(projectDir, f));
      if (s.mtimeMs > latest.mtime) {
        latest = { name: f, mtime: s.mtimeMs };
      }
    }
    return basename(latest.name, ".jsonl");
  } catch {
    return null;
  }
}

function cwdToProjectDirName(cwd: string): string {
  return cwd.replace(/\//g, "-");
}

function extractProjectName(dirName: string): string {
  const cfg = getConfig();

  if (cfg.claude.allowedProjects) {
    for (const [name, path] of Object.entries(cfg.claude.allowedProjects)) {
      if (dirName === cwdToProjectDirName(path)) return name;
    }
  }

  if (dirName === cwdToProjectDirName(cfg.claude.defaultCwd)) return "seeddance";

  const knownPrefixes = [
    cwdToProjectDirName(cfg.claude.defaultCwd),
    "-Users-luo-Documents",
    "-Users-luo",
  ];
  for (const prefix of knownPrefixes) {
    if (dirName.startsWith(prefix + "-") && dirName.length > prefix.length + 1) {
      return dirName.slice(prefix.length + 1);
    }
    if (dirName === prefix) {
      const parts = prefix.split("-").filter(Boolean);
      return parts[parts.length - 1] || dirName;
    }
  }

  return dirName;
}

function projectDirNameToCwd(dirName: string): string {
  const cfg = getConfig();

  if (cfg.claude.allowedProjects) {
    for (const [, path] of Object.entries(cfg.claude.allowedProjects)) {
      if (dirName === cwdToProjectDirName(path)) return path;
    }
  }

  if (dirName === cwdToProjectDirName(cfg.claude.defaultCwd)) return cfg.claude.defaultCwd;

  const bases = [cfg.claude.defaultCwd, "/Users/luo/Documents", "/Users/luo"];
  for (const base of bases) {
    const encoded = cwdToProjectDirName(base);
    if (dirName.startsWith(encoded + "-")) {
      const suffix = dirName.slice(encoded.length + 1);
      return `${base}/${suffix}`;
    }
    if (dirName === encoded) return base;
  }

  return "/" + dirName.replace(/^-/, "");
}

async function createGroupForProject(
  projectDirName: string,
  sessionId: string,
  projectName: string,
  cwd: string,
): Promise<void> {
  if (!client) return;
  const cfg = getConfig();
  if (!cfg.ownerOpenId) return;

  try {
    const resp = await client.im.v1.chat.create({
      data: {
        name: `Claude: ${projectName}`,
        description: `Claude Code · ${cwd}`,
        chat_mode: "group",
        chat_type: "private",
        owner_id: cfg.ownerOpenId,
        user_id_list: [cfg.ownerOpenId],
      },
      params: {
        user_id_type: "open_id",
        set_bot_manager: true,
      },
    });

    const chatId = (resp as any)?.data?.chat_id;
    if (!chatId) {
      log.error(`[Watcher] Failed to create group for ${projectName}`);
      return;
    }

    // Save mapping
    groupMappings.set(projectDirName, { chatId, projectName, cwd, sessionId });
    saveMappings();

    // Bind session
    const sessionKey = `group:${chatId}`;
    sessionManager.getOrCreate(sessionKey, cwd);
    sessionManager.setCwd(sessionKey, cwd);
    sessionManager.setClaudeSessionId(sessionKey, sessionId);

    // Welcome message
    await client.im.v1.message.create({
      params: { receive_id_type: "chat_id" },
      data: {
        receive_id: chatId,
        msg_type: "text",
        content: JSON.stringify({
          text: `🔗 已关联 Claude 会话\n\n项目: ${projectName}\n目录: ${cwd}\nSession: ${sessionId.slice(0, 8)}...\n\n直接发消息即可续接对话。`,
        }),
      },
    });

    log.info(`[Watcher] Created group "${projectName}" (${chatId}) → session ${sessionId.slice(0, 8)}`);
  } catch (err) {
    log.error(`[Watcher] Failed to create group for ${projectName}:`, err);
  }
}

async function notifySessionUpdate(chatId: string, sessionId: string, projectName: string): Promise<void> {
  if (!client) return;
  try {
    await client.im.v1.message.create({
      params: { receive_id_type: "chat_id" },
      data: {
        receive_id: chatId,
        msg_type: "text",
        content: JSON.stringify({
          text: `🔄 检测到新会话: ${sessionId.slice(0, 8)}...\n已自动切换，直接发消息即可续接。`,
        }),
      },
    });
  } catch {
    // ignore
  }
}

export function stopSessionWatcher(): void {
  for (const w of watchers) w.close();
  watchers.length = 0;
  log.info("[Watcher] Stopped");
}
