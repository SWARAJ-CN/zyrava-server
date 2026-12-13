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
    task = Promise.resolve().then(finish);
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
