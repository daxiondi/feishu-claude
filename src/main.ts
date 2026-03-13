import * as Lark from "@larksuiteoapi/node-sdk";
import http from "node:http";
import { loadConfig } from "./core/config-schema.js";
import { log } from "./core/logger.js";
import { isDuplicate } from "./core/dedup.js";
import { dispatchMessage } from "./messaging/dispatch.js";
import { cancelAllQueries } from "./claude/agent.js";
import { startSessionWatcher, stopSessionWatcher } from "./claude/session-watcher.js";
import { initLoop, stopAllLoops } from "./claude/loop.js";

async function main() {
  log.info("Starting Feishu-Claude-Code Bridge...");

  // Load config
  const configPath = process.argv[2];
  const cfg = loadConfig(configPath);
  log.info(`Mode: ${cfg.feishu.mode}`);
  log.info(`Default CWD: ${cfg.claude.defaultCwd}`);
  log.info(
    `Allowed users: ${cfg.allowedUsers.length === 0 ? "all" : cfg.allowedUsers.join(", ")}`
  );

  // Create Lark client
  const baseConfig = {
    appId: cfg.feishu.appId,
    appSecret: cfg.feishu.appSecret,
  };
  const client = new Lark.Client({ ...baseConfig, disableTokenCache: false });

  // Create event dispatcher
  const eventDispatcher = new Lark.EventDispatcher(
    cfg.feishu.encryptKey ? { encryptKey: cfg.feishu.encryptKey } : {}
  );

  eventDispatcher.register({
    "im.message.receive_v1": async (data: any) => {
      const messageId = data?.message?.message_id;
      if (!messageId) return;
      if (isDuplicate(messageId)) {
        log.debug(`Duplicate skipped: ${messageId}`);
        return;
      }
      log.info(
        `Message: ${messageId} from ${data?.sender?.sender_id?.open_id ?? "?"} (${data?.message?.chat_type ?? "?"})`
      );
      dispatchMessage(client, data).catch((err) => {
        log.error(`Dispatch error:`, err);
      });
    },
  });

  // Start listening
  let httpServer: http.Server | undefined;

  if (cfg.feishu.mode === "callback") {
    const port = cfg.feishu.port ?? 3001;
    httpServer = http.createServer();
    httpServer.on("request", Lark.adaptDefault("/webhook/event", eventDispatcher));
    httpServer.listen(port, () => {
      log.info(`HTTP callback server listening on port ${port}`);
    });
  } else {
    const wsClient = new Lark.WSClient({
      ...baseConfig,
      loggerLevel: Lark.LoggerLevel.debug,
    });
    wsClient.start({ eventDispatcher });
    log.info("WebSocket client started");

    // Debug: log raw events
    log.info("Event dispatcher registered events: im.message.receive_v1");
  }

  // Initialize loop system and session watcher
  initLoop(client);
  await startSessionWatcher(client);

  log.info("Feishu-Claude-Code Bridge is running ✓");

  // Graceful shutdown
  const shutdown = async (signal: string) => {
    log.info(`Received ${signal}, shutting down...`);
    stopAllLoops();
    stopSessionWatcher();
    await cancelAllQueries();
    httpServer?.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

main().catch((err) => {
  log.error("Fatal error:", err);
  process.exit(1);
});
