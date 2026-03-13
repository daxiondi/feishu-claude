import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";

export interface FeishuConfig {
  appId: string;
  appSecret: string;
  /** Encrypt key for HTTP callback mode (optional for WebSocket) */
  encryptKey?: string;
  /** Verification token for HTTP callback mode */
  verificationToken?: string;
  /** "websocket" | "callback" — default "websocket" */
  mode?: "websocket" | "callback";
  /** HTTP port for callback mode — default 3001 */
  port?: number;
}

export interface ClaudeConfig {
  /** Default working directory for Claude Code */
  defaultCwd: string;
  /** Max agent turns per query — default 50 */
  maxTurns?: number;
  /** Max budget per query in USD — default 5.0 */
  maxBudgetUsd?: number;
  /** Named project directories for /cd command */
  allowedProjects?: Record<string, string>;
}

export interface AppConfig {
  feishu: FeishuConfig;
  claude: ClaudeConfig;
  /** Owner's Feishu open_id — for auto-creating groups */
  ownerOpenId?: string;
  /** Feishu open_id allowlist. Empty = allow all */
  allowedUsers: string[];
}

let _config: AppConfig | null = null;

export function loadConfig(path?: string): AppConfig {
  const configPath = path ?? resolve(process.cwd(), "config.json");
  if (!existsSync(configPath)) {
    throw new Error(`Config file not found: ${configPath}. Copy config.example.json to config.json and fill in credentials.`);
  }
  const raw = readFileSync(configPath, "utf-8");
  const cfg = JSON.parse(raw) as AppConfig;

  // Validate required fields
  if (!cfg.feishu?.appId || !cfg.feishu?.appSecret) {
    throw new Error("feishu.appId and feishu.appSecret are required");
  }
  if (!cfg.claude?.defaultCwd) {
    throw new Error("claude.defaultCwd is required");
  }

  // Defaults
  cfg.feishu.mode ??= "websocket";
  cfg.feishu.port ??= 3001;
  cfg.claude.maxTurns ??= 50;
  cfg.claude.maxBudgetUsd ??= 5.0;
  cfg.allowedUsers ??= [];

  _config = cfg;
  return cfg;
}

export function getConfig(): AppConfig {
  if (!_config) throw new Error("Config not loaded. Call loadConfig() first.");
  return _config;
}
