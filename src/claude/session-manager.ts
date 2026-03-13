import { log } from "../core/logger.js";

export interface Session {
  key: string;
  /** Current working directory */
  cwd: string;
  /** Pinned cwd (set by /cd, survives session expiry for groups) */
  pinnedCwd?: string;
  /** Per-project Claude session IDs for resume */
  projectSessions: Map<string, string>;
  lastActive: number;
  busy: boolean;
}

/** Claude session expires after 24h idle */
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

/** Pinned cwd mappings persist longer (7 days) */
const PINNED_CWD_TTL_MS = 7 * 24 * 60 * 60 * 1000;

class SessionManager {
  private sessions = new Map<string, Session>();
  /** Persistent cwd bindings: sessionKey → { cwd, timestamp } */
  private cwdBindings = new Map<string, { cwd: string; ts: number }>();

  buildKey(chatType: string, chatId: string, senderId: string, threadId?: string): string {
    if (chatType === "p2p") return `dm:${senderId}`;
    if (threadId) return `group:${chatId}:thread:${threadId}`;
    return `group:${chatId}`;
  }

  getOrCreate(key: string, defaultCwd: string): Session {
    this.pruneExpired();
    let session = this.sessions.get(key);
    if (!session) {
      // Restore pinned cwd if available (e.g. group was /cd'd before)
      const binding = this.cwdBindings.get(key);
      const cwd = binding ? binding.cwd : defaultCwd;

      session = {
        key,
        cwd,
        pinnedCwd: binding?.cwd,
        projectSessions: new Map(),
        lastActive: Date.now(),
        busy: false,
      };
      this.sessions.set(key, session);
      if (binding) {
        log.info(`New session: ${key} (restored cwd: ${cwd})`);
      } else {
        log.info(`New session: ${key}`);
      }
    }
    session.lastActive = Date.now();
    return session;
  }

  /** Get the Claude session ID for the current project (cwd) */
  getClaudeSessionId(key: string): string | undefined {
    const s = this.sessions.get(key);
    if (!s) return undefined;
    return s.projectSessions.get(s.cwd);
  }

  /** Save Claude session ID for the current project (cwd) */
  setClaudeSessionId(key: string, sessionId: string): void {
    const s = this.sessions.get(key);
    if (s) {
      s.projectSessions.set(s.cwd, sessionId);
      log.info(`Session saved: ${key} @ ${s.cwd} → ${sessionId.slice(0, 8)}`);
    }
  }

  /** Switch cwd and pin it (persists across session expiry) */
  setCwd(key: string, cwd: string): void {
    const s = this.sessions.get(key);
    if (s) {
      s.cwd = cwd;
      s.pinnedCwd = cwd;
      const existing = s.projectSessions.get(cwd);
      log.info(`Switched to: ${cwd} (session: ${existing?.slice(0, 8) ?? "new"})`);
    }
    // Persist binding so it survives session expiry
    this.cwdBindings.set(key, { cwd, ts: Date.now() });
  }

  /** Clear current project's Claude context only (keeps cwd) */
  clearCurrentProject(key: string): void {
    const s = this.sessions.get(key);
    if (s) {
      s.projectSessions.delete(s.cwd);
      log.info(`Cleared project session: ${key} @ ${s.cwd}`);
    }
  }

  /** Clear everything for this session (including cwd binding) */
  clear(key: string): void {
    this.sessions.delete(key);
    this.cwdBindings.delete(key);
    log.info(`Session cleared: ${key}`);
  }

  /** List all project sessions for /status */
  getProjectSessions(key: string): Map<string, string> {
    return this.sessions.get(key)?.projectSessions ?? new Map();
  }

  getAll(): Session[] {
    return Array.from(this.sessions.values());
  }

  private pruneExpired(): void {
    const now = Date.now();
    for (const [key, s] of this.sessions) {
      if (now - s.lastActive > SESSION_TTL_MS && !s.busy) {
        this.sessions.delete(key);
        log.info(`Session expired: ${key}`);
      }
    }
    // Prune old cwd bindings
    for (const [key, binding] of this.cwdBindings) {
      if (now - binding.ts > PINNED_CWD_TTL_MS) {
        this.cwdBindings.delete(key);
      }
    }
  }
}

export const sessionManager = new SessionManager();
