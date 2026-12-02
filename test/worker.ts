// Run with `bun run test/worker.ts` from the repository root, after
// `bun run build`. A Worker that uses chdb-bun and ends must not stop the
// engine for the main thread, nor take the process down when terminated.
import { query } from "..";

function check(label: string, got: unknown, want: string) {
  const text = got === null ? "null" : String(got);
  if (text !== want) {
    console.error(`${label}: got ${JSON.stringify(text)}, want ${JSON.stringify(want)}`);
    process.exit(1);
  }
  console.log(`${label}: ok`);
}

check("main thread before the workers", query("SELECT 1", "CSV"), "1\n");
for (const end of ["close", "exit"]) {
  const worker = new Worker(new URL("./worker-child.ts", import.meta.url).href);
  const ended = new Promise((resolve) => worker.addEventListener("close", resolve));
  const reply = await new Promise((resolve) => {
    worker.onmessage = (event) => resolve(event.data);
  });
  check(`worker that will call ${end}()`, reply, '"worker"\n');
  worker.postMessage(end);
  await ended;
  check(`main thread after a worker called ${end}()`, query("SELECT 2", "CSV"), "2\n");
}

// JavaScriptCore stops a Worker that runs compiled code with a signal, which
// chDB's own signal handlers turned into a crash of the whole process.
const worker = new Worker(new URL("./worker-child.ts", import.meta.url).href);
const ended = new Promise((resolve) => worker.addEventListener("close", resolve));
const reply = await new Promise((resolve) => {
  worker.onmessage = (event) => resolve(event.data);
});
check("worker that will be terminated", reply, '"worker"\n');
await new Promise((resolve) => {
  worker.onmessage = resolve;
  worker.postMessage("spin");
});
// Long enough for its loop to be compiled
await new Promise((resolve) => setTimeout(resolve, 50));
worker.terminate();
await ended;
check("main thread after terminating a computing worker", query("SELECT 3", "CSV"), "3\n");
