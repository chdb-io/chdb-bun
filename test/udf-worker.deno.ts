// Worker for test/udf.deno.ts: registers scalar functions and runs queries on
// its own thread, as the main thread asks.
import { query, registerScalarFunction, Session } from "../mod.ts";

self.onmessage = (event: MessageEvent) => {
  const { op, name, path } = event.data;
  try {
    if (op === "register" || op === "exit") {
      registerScalarFunction({
        name,
        parameterTypes: ["Int64"],
        returnType: "Int64",
        rowFunction: (x: bigint) => {
          if (op === "exit") {
            self.postMessage({ exiting: true });
            Deno.exit(0);
          }
          return x * 2n;
        },
      });
    }
    if (op === "register") {
      self.postMessage({ ok: true });
    } else if (op === "session") {
      self.postMessage({ ok: true, result: new Session(path).query("SELECT 1", "CSV") });
    } else {
      const sql = `SELECT sum(${name}(toInt64(number))) FROM numbers(300000) ` +
        "SETTINGS max_threads = 4, max_block_size = 8192";
      self.postMessage({ ok: true, result: query(sql, "CSV") });
    }
  } catch (error) {
    self.postMessage({ ok: false, error: String(error) });
  }
};
