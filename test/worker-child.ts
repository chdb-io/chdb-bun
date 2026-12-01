// Worker for test/worker.ts: run a query, report it, then end the way the
// main thread asks, or compute until it is terminated.
import { query } from "..";

self.onmessage = (event: MessageEvent) => {
  if (event.data === "spin") {
    postMessage("spinning");
    for (let x = 0; ; x += Math.sqrt(x + 1));
  }
  if (event.data === "exit") process.exit(0);
  self.close();
};
postMessage(String(query("SELECT 'worker'", "CSV")));
