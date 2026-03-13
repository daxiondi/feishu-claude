import * as Lark from "@larksuiteoapi/node-sdk";
import { loadConfig } from "../src/core/config-schema.js";

const cfg = loadConfig();
const client = new Lark.Client({
  appId: cfg.feishu.appId,
  appSecret: cfg.feishu.appSecret,
  disableTokenCache: false,
});

const toDelete = [
  // First round duplicates
  "oc_14bc23df197c9b6bb5a419b3dfec9a46",
  "oc_333c3a356027fef699cf0d24c20a47f1",
  "oc_0d1efe34ffe22df82e11bbb6523c52cf",
  "oc_70c8bd3065af45466d0bf80a944be835",
  "oc_9a0f4fe594697db8595f8450c06d6fb6",
  "oc_b09423ee604af99fcbd437fa8d067bd9",
  "oc_ef8cecc4625005af66d7dff5fdb89ac0",
  "oc_73192b7bbe1f646702128d855d307de0",
  "oc_c591990d0e911d316a5f2686b7548928",
  // Earlier test groups
  "oc_96b65c3ce2b8d230b6289f435d2c43c3",
  "oc_f581021cee725c54647ef41f0653907d",
  // From nohup era
  "oc_05a3a989889feec4c52108532d24fec0",
  "oc_ad4dc58a32fc84538bc7bef6c8aa1b9f",
  "oc_5a8847125b72c20534cbe5ed83f77259",
  "oc_4013af97f0f813f79de97c67013b17f6",
  "oc_e60d2b4bd95ca8e719cec80ecd08fef2",
  "oc_c7db6335165815e219b74aff4ca4f761",
  "oc_648861e13e4e688ff3b72ed1e3f4fb15",
  "oc_f7e2b8d9faf3e58e6f73296957746af4",
  "oc_634944129f917023732dfdc13cf05aea",
  "oc_cc6395abc191a6af5ab61efeb9869b6a",
  "oc_6173b558782331495dcfb0b795245e20",
];

async function main() {
  let deleted = 0;
  let failed = 0;
  for (const chatId of toDelete) {
    try {
      await client.im.v1.chat.delete({ path: { chat_id: chatId } });
      console.log(`✓ Deleted: ${chatId}`);
      deleted++;
    } catch (err: any) {
      console.log(`✗ Failed: ${chatId} - ${err?.message ?? err}`);
      failed++;
    }
  }
  console.log(`\nDone: ${deleted} deleted, ${failed} failed`);
}

main();
