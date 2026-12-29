import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

export function createDeliveryOrder({ dataDir, readJson, saveJson, acquireLock, sourcePattern }) {
  const path = join(dataDir, "delivery-order.json");
  function nextDeliveryOrder() {
    const read = (filename) => {
      try {
        return readJson(filename);
      } catch (err) {
        if (err instanceof SyntaxError) return null;
        throw err;
      }
    };
    const order = read(path);
    const checkpoint = read(path + ".checkpoint");
    // Commit both copies before enqueuing. A lost, torn or rolled-back copy starts a new source.
    const same = typeof order?.source === "string" && new RegExp(sourcePattern, "u").test(order.source)
      && Number.isSafeInteger(order.sequence) && order.sequence > 0 && order.sequence < Number.MAX_SAFE_INTEGER
      && order.source === checkpoint?.source && order.sequence === checkpoint.sequence;
    const next = same ? { source: order.source, sequence: order.sequence + 1 }
      : { source: randomUUID().replaceAll("-", ""), sequence: 1 };
    saveJson(path, next, { flush: true });
    saveJson(path + ".checkpoint", next, { flush: true });
    return next;
  }
  return async (register) => {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    let lock;
    while (!(lock = await acquireLock(path + ".lock"))) await wait(25);
    try {
      return register(nextDeliveryOrder);
    } finally {
      await lock.release();
    }
  };
}
