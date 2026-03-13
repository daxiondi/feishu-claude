import * as Lark from "@larksuiteoapi/node-sdk";
import { readFileSync } from "node:fs";
import { loadConfig } from "../src/core/config-schema.js";

const cfg = loadConfig();
const client = new Lark.Client({
  appId: cfg.feishu.appId,
  appSecret: cfg.feishu.appSecret,
  disableTokenCache: false,
});

const OWNER_ID = "ou_ddf242e9f80598eaafe7f97d3a13835b";

// Load the groups we want to keep
const groupsJson = JSON.parse(readFileSync("data/groups.json", "utf8"));
const keepIds = new Set(Object.values(groupsJson).map((v: any) => v.chatId));

async function main() {
  // List groups the user is in
  let page_token: string | undefined;
  const allGroups: any[] = [];

  do {
    const resp: any = await client.im.v1.chat.search({
      params: { page_size: 100, page_token, query: "Claude" },
    });
    const items = resp?.data?.items ?? [];
    allGroups.push(...items);
    page_token = resp?.data?.page_token;
  } while (page_token);

  console.log(`Groups matching "Claude": ${allGroups.length}\n`);

  const toDelete: string[] = [];
  for (const g of allGroups) {
    const keep = keepIds.has(g.chat_id);
    const marker = keep ? "✓ KEEP" : "✗ DELETE";
    console.log(`${marker}  ${g.chat_id}  "${g.name}"`);
    if (!keep) toDelete.push(g.chat_id);
  }

  console.log(`\nKeep: ${allGroups.length - toDelete.length}, Delete: ${toDelete.length}`);

  if (toDelete.length > 0) {
    console.log("\nDeleting...");
    for (const chatId of toDelete) {
      try {
        await client.im.v1.chat.delete({ path: { chat_id: chatId } });
        console.log(`  ✓ ${chatId}`);
      } catch (err: any) {
        console.log(`  ✗ ${chatId}: ${err?.message ?? err}`);
      }
    }
  }
  console.log("Done.");
}

main();
