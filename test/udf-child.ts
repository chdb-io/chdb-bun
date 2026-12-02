// A process that test/udf.test.ts starts, from the repository root, to see how
// it ends: `bun run test/udf-child.ts MODE`.
import { dropScalarFunction, query, registerScalarFunction } from "..";

const mode = process.argv[2];
if (mode === "exit-in-function") {
  // Exits with status 3 from inside a scalar function, while the query that
  // called it runs on several threads.
  registerScalarFunction({
    name: "child_exit",
    parameterTypes: ["Int64"],
    returnType: "Int64",
    rowFunction: () => process.exit(3),
  });
  query(
    "SELECT child_exit(toInt64(number)) FROM numbers(100000) SETTINGS max_threads = 4",
    "CSV",
  );
  process.exit(1);
} else if (mode === "exit-with-worker") {
  // Exits with status 4 while a Worker computes a scalar function.
  const worker = new Worker(new URL("./udf-worker.ts", import.meta.url).href);
  worker.onmessage = (event: MessageEvent) => {
    if (event.data.stalled) process.exit(4);
  };
  worker.postMessage({ op: "stall", name: "child_stall" });
} else if (mode === "old-libchdb") {
  // With a libchdb older than the scalar function ABI: queries run and the
  // scalar function calls fail. Prints a JSON report.
  const report: Record<string, string> = {
    version: String(query("SELECT chdb()", "TSVRaw")).trim(),
    query: String(query("SELECT 1", "CSV")),
  };
  try {
    registerScalarFunction({
      name: "child_old",
      parameterTypes: [],
      returnType: "UInt8",
      rowFunction: () => 1,
    });
  } catch (error) {
    report.register = String(error);
  }
  try {
    dropScalarFunction("child_old");
  } catch (error) {
    report.drop = String(error);
  }
  report.after = String(query("SELECT 2", "CSV"));
  console.log(JSON.stringify(report));
} else {
  console.error(`unknown mode ${JSON.stringify(mode)}`);
  process.exit(2);
}
