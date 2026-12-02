// A process that test/udf.deno.ts starts, from the repository root, to see how
// it ends: `deno run --unstable-ffi -A test/udf-child.deno.ts MODE`.
const mode = Deno.args[0];
if (mode === "worker-only") {
  // Only a Worker loads chdb-bun: it registers a function and queries with
  // it. Deno unloads what the Worker opened when it ends, and the process must
  // live on. Prints the Worker's answer.
  const worker = new Worker(new URL("./udf-worker.deno.ts", import.meta.url).href, {
    type: "module",
  });
  const ask = (message: object) =>
    new Promise((resolve) => {
      worker.onmessage = (event: MessageEvent) => resolve(event.data);
      worker.postMessage(message);
    });
  await ask({ op: "register", name: "child_worker_only" });
  const reply = await ask({ op: "sum", name: "child_worker_only" });
  worker.terminate();
  await new Promise((resolve) => setTimeout(resolve, 1000));
  console.log(JSON.stringify(reply));
  Deno.exit(0);
}

const { dropScalarFunction, query, registerScalarFunction } = await import("../mod.ts");
if (mode === "exit-in-function") {
  // Exits with status 3 from inside a scalar function, while the query that
  // called it runs on several threads.
  registerScalarFunction({
    name: "child_exit",
    parameterTypes: ["Int64"],
    returnType: "Int64",
    rowFunction: () => Deno.exit(3),
  });
  query(
    "SELECT child_exit(toInt64(number)) FROM numbers(100000) SETTINGS max_threads = 4",
    "CSV",
  );
  Deno.exit(1);
} else if (mode === "old-libchdb") {
  // With a libchdb older than the scalar function ABI: queries run and the
  // scalar function calls fail. Prints a JSON report.
  const report: Record<string, string> = {
    version: query("SELECT chdb()", "TSVRaw").trim(),
    query: query("SELECT 1", "CSV"),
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
  report.after = query("SELECT 2", "CSV");
  console.log(JSON.stringify(report));
} else {
  console.error(`unknown mode ${JSON.stringify(mode)}`);
  Deno.exit(2);
}
