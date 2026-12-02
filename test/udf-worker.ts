// Worker for test/udf.test.ts and test/udf-child.ts: registers scalar
// functions and runs queries on its own thread, as the main thread asks.
import { query, registerScalarFunction } from "..";

self.onmessage = (event: MessageEvent) => {
  const { op, name } = event.data;
  try {
    if (op === "register") {
      registerScalarFunction({
        name,
        parameterTypes: ["Int64"],
        returnType: "Int64",
        rowFunction: (x: bigint) => x * 2n,
      });
      postMessage({ ok: true });
    } else if (op === "sum") {
      const sql = `SELECT sum(${name}(toInt64(number))) FROM numbers(300000) ` +
        "SETTINGS max_threads = 4, max_block_size = 8192";
      postMessage({ ok: true, result: query(sql, "CSV") });
    } else if (op === "stall" || op === "exit") {
      // A function that says it runs, then computes for longer than any test
      // waits, or ends the Worker.
      registerScalarFunction({
        name,
        parameterTypes: ["Int64"],
        returnType: "Int64",
        rowFunction: (x: bigint) => {
          if (op === "exit") process.exit(0);
          postMessage({ stalled: true });
          for (const end = Date.now() + 60_000; Date.now() < end; );
          return x;
        },
      });
      query(`SELECT ${name}(toInt64(number)) FROM numbers(10)`, "CSV");
      postMessage({ ok: true });
    }
  } catch (error) {
    postMessage({ ok: false, error: String(error) });
  }
};
