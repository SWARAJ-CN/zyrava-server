import { setTimeout as delay } from "node:timers/promises";
import { ChatSafetyError } from "./policy.js";

// Short responses keep the proxy alive during long video checks. Repeated
// completion calls share one scan and cannot claim anything until it passes.
const pending = new Map();
let running = 0;
export async function completeChatCheck(id, finish) {
  let task = pending.get(id);
  if (!task) {
    if (running >= 8) throw new ChatSafetyError("scan_unavailable");
    running++;
    // Retry an interrupted check once against the same uploaded file. Keep
    // this inside the shared job so polling cannot start concurrent retries.
    task = Promise.resolve().then(finish).catch(async error => {
      if (!(error instanceof ChatSafetyError) || error.category !== "scan_unavailable") throw error;
      await delay(1000);
      return finish();
    });
    pending.set(id, task);
    const expire = () => {
      running--;
      setTimeout(() => {
        if (pending.get(id) === task) pending.delete(id);
      }, 60000).unref();
    };
    task.then(expire, expire);
  }
  let timer;
  try {
    return await Promise.race([task, new Promise(resolve => { timer = setTimeout(() => resolve(null), 8000); })]);
  } finally {
    clearTimeout(timer);
  }
}
