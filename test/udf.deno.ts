// Run with `deno test --unstable-ffi -A --no-check --v8-flags=--expose-gc
// test/udf.deno.ts` from the repository root, with chdb_bun.so built: scalar
// functions written in JavaScript, through mod.ts. Set CHDB_BUN_OLD_LIBCHDB to
// a directory holding a libchdb without the scalar function ABI to test that
// one too.
import {
  chdb,
  dropScalarFunction,
  query,
  registerScalarFunction,
  type ScalarFunctionDefinition,
  Session,
} from "../mod.ts";

function assertEquals(actual: unknown, expected: unknown) {
  const show = (value: unknown) => Deno.inspect(value, { depth: Infinity });
  if (show(actual) !== show(expected)) {
    throw new Error(`got ${show(actual)}, want ${show(expected)}`);
  }
}

function assertIncludes(text: string, fragment: string) {
  if (!text.includes(fragment)) {
    throw new Error(`${JSON.stringify(text)} lacks ${JSON.stringify(fragment)}`);
  }
}

function assertThrows(run: () => unknown, fragment: string) {
  try {
    run();
  } catch (error) {
    assertIncludes(String(error), fragment);
    return;
  }
  throw new Error(`no error, want one with ${JSON.stringify(fragment)}`);
}

// Registers a function for the test that fn runs, dropping it afterwards.
function withFunctions(definitions: ScalarFunctionDefinition[], fn: () => void | Promise<void>) {
  return async () => {
    for (const definition of definitions) registerScalarFunction(definition);
    try {
      await fn();
    } finally {
      for (const { name } of definitions) dropScalarFunction(name);
    }
  };
}

const csv = (sql: string) => query(sql, "CSV");

// The C runtime whose stderr the glue prints to
function openLibc() {
  const creat = { parameters: ["buffer", "u32"], result: "i32" } as const;
  const dup = { parameters: ["i32"], result: "i32" } as const;
  const dup2 = { parameters: ["i32", "i32"], result: "i32" } as const;
  const close = { parameters: ["i32"], result: "i32" } as const;
  if (Deno.build.os === "windows") {
    const { symbols } = Deno.dlopen("ucrtbase.dll", {
      _creat: creat,
      _dup: dup,
      _dup2: dup2,
      _close: close,
      _get_osfhandle: { parameters: ["i32"], result: "pointer" },
    });
    // _dup2() closes the handle it replaces, but Deno goes on writing to it.
    const HANDLE_FLAG_PROTECT_FROM_CLOSE = 2;
    Deno.dlopen("kernel32.dll", {
      SetHandleInformation: { parameters: ["pointer", "u32", "u32"], result: "i32" },
    }).symbols.SetHandleInformation(
      symbols._get_osfhandle(2),
      HANDLE_FLAG_PROTECT_FROM_CLOSE,
      HANDLE_FLAG_PROTECT_FROM_CLOSE,
    );
    return { creat: symbols._creat, dup: symbols._dup, dup2: symbols._dup2, close: symbols._close };
  }
  return Deno.dlopen(Deno.build.os === "darwin" ? "libSystem.B.dylib" : "libc.so.6", { creat, dup, dup2, close }).symbols;
}
const libc = openLibc();
const tempDir = Deno.makeTempDirSync({ prefix: "chdb-bun-udf-" });
globalThis.addEventListener("unload", () => Deno.removeSync(tempDir, { recursive: true }));
let stderrFiles = 0;

// Sends stderr to a file until the returned function, which reads the file,
// is called. A failed query prints its error there.
function captureStderr(): () => string {
  const file = `${tempDir}/${stderrFiles++}`;
  const fd = libc.creat(new TextEncoder().encode(file + "\0"), 0o600);
  const saved = libc.dup(2);
  libc.dup2(fd, 2);
  libc.close(fd);
  return () => {
    libc.dup2(saved, 2);
    libc.close(saved);
    return Deno.readTextFileSync(file);
  };
}

// run()'s result, and what was printed on stderr meanwhile.
function withStderr<T>(run: () => T): [T, string] {
  const stop = captureStderr();
  let result: T;
  try {
    result = run();
  } catch (error) {
    stop();
    throw error;
  }
  return [result, stop()];
}

async function withStderrAsync<T>(run: () => Promise<T>): Promise<[T, string]> {
  const stop = captureStderr();
  let result: T;
  try {
    result = await run();
  } catch (error) {
    stop();
    throw error;
  }
  return [result, stop()];
}

// The error of a query that must fail; mod.ts returns "" for it.
function queryError(sql: string): string {
  const [result, stderr] = withStderr(() => csv(sql));
  assertEquals(result, "");
  return stderr;
}

const worker = () =>
  new Worker(new URL("./udf-worker.deno.ts", import.meta.url).href, { type: "module" });

function ask(w: Worker, message: object): Promise<any> {
  return new Promise((resolve) => {
    w.onmessage = (event: MessageEvent) => resolve(event.data);
    w.postMessage(message);
  });
}

// The libchdb on the library path must be the one lib/chdb.h comes from, the
// engine this repository pins: a stray older one would fail every test here
// for the wrong reason, and another one would pass them unnoticed.
Deno.test("the loaded libchdb is the pinned one", () => {
  const header = Deno.readTextFileSync(new URL("../lib/chdb.h", import.meta.url));
  const version = /#define CHDB_VERSION "([^"]+)"/.exec(header)![1];
  assertEquals(csv("SELECT chdb()"), `"${version}"\n`);
});

const seen: unknown[][] = [];

Deno.test("row functions take and return every supported type", withFunctions([
  {
    name: "d_arguments",
    parameterTypes: [
      "Bool", "Int8", "UInt8", "Int16", "UInt16", "Int32", "UInt32", "Int64",
      "UInt64", "Float32", "Float64", "String", "FixedString(4)", "Date",
      "Date32", "DateTime('Asia/Shanghai')", "DateTime64(3, 'UTC')",
      "DateTime64(6)",
    ],
    returnType: "UInt8",
    rowFunction: (...args: unknown[]) => {
      seen.push(args);
      return 0;
    },
  },
  { name: "d_plus_one", parameterTypes: ["Int64"], returnType: "Int64", rowFunction: (x: bigint) => x + 1n },
  { name: "d_bool_arg", parameterTypes: ["Bool"], returnType: "Bool", rowFunction: (b: boolean) => !b },
  { name: "d_echo", parameterTypes: ["String"], returnType: "String", rowFunction: (s: string) => s },
  { name: "d_bool", parameterTypes: [], returnType: "Bool", rowFunction: () => true },
  { name: "d_uint64", parameterTypes: [], returnType: "UInt64", rowFunction: () => 18446744073709551615n },
  { name: "d_float", parameterTypes: [], returnType: "Float32", rowFunction: () => 0.5 },
  { name: "d_bytes", parameterTypes: [], returnType: "String", rowFunction: () => Uint8Array.of(0x61, 0x62) },
  { name: "d_date", parameterTypes: [], returnType: "Date32", rowFunction: () => new Date("1900-01-02T00:00:00Z") },
  {
    name: "d_time",
    parameterTypes: [],
    returnType: "DateTime64(6, 'Asia/Shanghai')",
    rowFunction: () => new Date("2024-01-02T03:04:05.678Z"),
  },
], () => {
  assertEquals(
    csv(`SELECT d_arguments(true, -128, 255, -32768, 65535, -2147483648,
      4294967295, toInt64('-9223372036854775808'),
      toUInt64('18446744073709551615'), toFloat32(1.5), -2.25, 'héllo',
      toFixedString('ab', 4), toDate('2024-02-29'), toDate32('1900-01-02'),
      toDateTime('2024-01-02 03:04:05', 'Asia/Shanghai'),
      toDateTime64('2024-01-02 03:04:05.678', 3, 'UTC'),
      toDateTime64('1960-01-01 00:00:00.123456', 6, 'UTC'))`),
    "0\n",
  );
  assertEquals(seen, [[
    true, -128, 255, -32768, 65535, -2147483648, 4294967295,
    -9223372036854775808n, 18446744073709551615n, 1.5, -2.25, "héllo",
    "ab\0\0", new Date("2024-02-29T00:00:00Z"), new Date("1900-01-02T00:00:00Z"),
    new Date("2024-01-01T19:04:05Z"), new Date("2024-01-02T03:04:05.678Z"),
    new Date("1960-01-01T00:00:00.123Z"),
  ]]);
  assertEquals(csv("SELECT d_plus_one(toInt64(number)) FROM numbers(3)"), "1\n2\n3\n");
  // A comparison is a UInt8, which chDB passes for a Bool as it is.
  assertEquals(csv("SELECT d_bool_arg(number % 2 = 0), d_bool_arg(true) FROM numbers(2)"), "false,false\ntrue,false\n");
  assertEquals(csv("SELECT d_plus_one(toInt32(-5)), toTypeName(d_plus_one(1))"), '-4,"Int64"\n');
  // Empty strings and buffers reach the glue as NULL pointers under Deno.
  assertEquals(csv("SELECT d_echo(''), d_echo(arrayJoin(['', 'a', '']))"), '"",""\n"","a"\n"",""\n');
  assertEquals(
    csv("SELECT d_bool(), d_uint64(), d_float(), d_bytes(), d_date(), d_time()"),
    'true,18446744073709551615,0.5,"ab","1900-01-02","2024-01-02 11:04:05.678000"\n',
  );
}));

Deno.test("NULL arguments, Nullable results and volatile functions", async () => {
  let calls = 0;
  let counter = 0;
  const next = () => ++counter;
  await withFunctions([
    {
      name: "d_skip_nulls",
      parameterTypes: ["Int64"],
      returnType: "Int64",
      rowFunction: (x: bigint) => {
        calls++;
        return x * 2n;
      },
    },
    {
      name: "d_is_null",
      parameterTypes: ["Nullable(String)"],
      returnType: "Bool",
      specialHandling: true,
      rowFunction: (s: string | null) => s === null,
    },
    { name: "d_maybe", parameterTypes: ["Int64"], returnType: "Nullable(Int64)", rowFunction: (x: bigint) => (x ? x : null) },
    { name: "d_no_null", parameterTypes: [], returnType: "Int64", rowFunction: () => null },
    { name: "d_next", parameterTypes: [], returnType: "UInt32", rowFunction: next },
    { name: "d_next_volatile", parameterTypes: [], returnType: "UInt32", volatile: true, rowFunction: next },
  ], () => {
    assertEquals(csv("SELECT d_skip_nulls(if(number % 2 = 0, NULL, toInt64(number))) FROM numbers(4)"), "\\N\n2\n\\N\n6\n");
    assertEquals(calls, 2);
    assertEquals(csv("SELECT d_is_null(if(number = 1, NULL, 'a')) FROM numbers(3)"), "false\ntrue\nfalse\n");
    assertEquals(csv("SELECT d_maybe(toInt64(number)) FROM numbers(2)"), "\\N\n1\n");
    assertIncludes(queryError("SELECT d_no_null()"), "takes no null; declare it Nullable to return null");
    assertEquals(csv("SELECT count(DISTINCT d_next()), count(DISTINCT d_next_volatile()) FROM numbers(5)"), "1,5\n");
  })();
});

Deno.test("binary strings and batch functions", withFunctions([
  {
    name: "d_length",
    parameterTypes: ["String"],
    returnType: "UInt64",
    binaryStrings: true,
    rowFunction: (s: Uint8Array) => (s instanceof Uint8Array ? s.length : -1),
  },
  {
    name: "d_add",
    parameterTypes: ["Int64", "Int64"],
    returnType: "Int64",
    batchFunction: (columns: unknown[][], rowCount: number) => {
      const [a, b] = columns as bigint[][];
      return Array.from({ length: rowCount }, (_, r) => a[r] + b[r]);
    },
  },
  {
    name: "d_rows",
    parameterTypes: [],
    returnType: "UInt64",
    volatile: true,
    batchFunction: (_columns: unknown[][], rowCount: number) => new Array(rowCount).fill(rowCount),
  },
  { name: "d_short", parameterTypes: ["Int64"], returnType: "Int64", batchFunction: (_, n) => new Array(n + 1).fill(0) },
], () => {
  assertEquals(csv("SELECT d_length(unhex('FF00FF')), d_length('héllo')"), "3,6\n");
  assertEquals(csv("SELECT sum(d_add(toInt64(number), 1)) FROM numbers(200000)"), "20000100000\n");
  assertEquals(csv("SELECT d_rows() FROM numbers(3)"), "3\n3\n3\n");
  assertIncludes(queryError("SELECT d_short(1)"), "batchFunction returned 2 values for 1 rows");
}));

Deno.test("errors fail the query, and a scalar function cannot use chDB", () => {
  const session = new Session(Deno.makeTempDirSync({ dir: tempDir }));
  const attempts: Record<string, () => unknown> = {
    query: () => query("SELECT 1"),
    register: () => registerScalarFunction({ name: "d_inner", parameterTypes: [], returnType: "UInt8", rowFunction: () => 1 }),
    drop: () => dropScalarFunction("d_use"),
    cleanup: () => session.cleanup(),
    glue: () => chdb.CloseConnection(),
  };
  return withFunctions([
    {
      name: "d_fail",
      parameterTypes: ["Int64"],
      returnType: "Int64",
      rowFunction: (x: bigint) => {
        if (x === 0n) throw new Error("zero is not allowed");
        return x;
      },
    },
    { name: "d_use", parameterTypes: ["String"], returnType: "String", rowFunction: (what: string) => String(attempts[what]()) },
    { name: "d_long_error", parameterTypes: [], returnType: "Int64", rowFunction: () => { throw "é".repeat(5000); } },
  ], () => {
    assertIncludes(
      queryError("SELECT d_fail(toInt64(number)) FROM numbers(2)"),
      "Scalar function 'd_fail' failed on a batch of 2 rows: zero is not allowed",
    );
    // A message longer than chDB's error buffer is cut to it, between
    // characters: stderr then holds no replacement character.
    const cut = queryError("SELECT d_long_error()");
    const longest = Math.max(...(cut.match(/(é)+/g) ?? [""]).map((run) => run.length));
    assertEquals([longest > 1000, longest < 5000, cut.includes("\ufffd")], [true, true, false]);
    assertIncludes(queryError("SELECT d_use('query')"), "chdb-bun: a scalar function cannot run a query");
    assertIncludes(queryError("SELECT d_use('register')"), "chdb-bun: a scalar function cannot register a scalar function");
    assertIncludes(queryError("SELECT d_use('drop')"), "chdb-bun: a scalar function cannot drop a scalar function");
    assertIncludes(queryError("SELECT d_use('cleanup')"), "chdb-bun: a scalar function cannot clean up a session");
    // The glue refuses a direct call too, rather than wait for the query.
    const [result, stderr] = withStderr(() => csv("SELECT d_use('glue')"));
    assertIncludes(stderr, "chdb-bun: a scalar function cannot close the connection");
    assertEquals(result, '"undefined"\n');
    assertEquals(csv("SELECT 1"), "1\n");
    session.cleanup();
  })();
});

Deno.test("registration checks types and names, and drop lets go of the function", async () => {
  const constant = () => 0;
  const definition = (name: string, parameterTypes: string[], returnType = "Int64") =>
    ({ name, parameterTypes, returnType, rowFunction: constant });
  assertThrows(() => registerScalarFunction(definition("d_array", ["Array(Int64)"])), `parameter 1 of scalar function 'd_array' is "Array(Int64)"`);
  assertThrows(() => registerScalarFunction(definition("plus", ["Int64"])), "a built-in function with that name already exists");
  assertThrows(() => registerScalarFunction(definition("sum", ["Int64"])), "an aggregate function with that name already exists");
  assertThrows(() => registerScalarFunction({ name: "d_none", parameterTypes: [], returnType: "Int64" }), "needs one of rowFunction and batchFunction");

  const ref = (() => {
    const kept = () => 1;
    registerScalarFunction({ name: "d_again", parameterTypes: [], returnType: "UInt8", rowFunction: kept });
    return new WeakRef(kept);
  })();
  assertEquals(csv("SELECT d_again()"), "1\n");
  dropScalarFunction("d_again");
  assertIncludes(queryError("SELECT d_again()"), "UNKNOWN_FUNCTION");
  assertThrows(() => dropScalarFunction("d_again"), "Scalar function 'd_again' is not registered");
  registerScalarFunction({ name: "d_again", parameterTypes: [], returnType: "UInt8", rowFunction: () => 2 });
  assertEquals(csv("SELECT d_again()"), "2\n");
  dropScalarFunction("d_again");
  const gc = (globalThis as { gc?: () => void }).gc;
  if (gc) {
    for (let i = 0; i < 10 && ref.deref() !== undefined; i++) {
      await new Promise((resolve) => setTimeout(resolve, 1));
      gc();
    }
    assertEquals(ref.deref(), undefined);
  }
});

Deno.test("calls from many engine threads and from several Workers", async () => {
  const workers = [worker(), worker(), worker()];
  try {
    await withFunctions([
      { name: "d_main", parameterTypes: ["Int64"], returnType: "Int64", rowFunction: (x: bigint) => x + 1n },
    ], async () => {
      assertEquals(
        csv("SELECT sum(d_main(toInt64(number))) FROM numbers(2000000) SETTINGS max_threads = 8"),
        "2000001000000\n",
      );
      const ready = await Promise.all(workers.map((w, i) => ask(w, { op: "register", name: `d_worker_${i}` })));
      assertEquals(ready, [{ ok: true }, { ok: true }, { ok: true }]);
      const sums = Promise.all(workers.map((w, i) => ask(w, { op: "sum", name: `d_worker_${i}` })));
      for (let i = 0; i < 3; i++) {
        assertEquals(csv("SELECT sum(d_main(toInt64(number))) FROM numbers(300000) SETTINGS max_threads = 4"), "45000150000\n");
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      assertEquals(await sums, workers.map(() => ({ ok: true, result: "89999700000\n" })));
      assertIncludes(queryError("SELECT d_worker_0(1)"), "scalar function 'd_worker_0' only runs in queries");
    })();

    // A Worker that exits inside a scalar function lets go of chDB: the query
    // here waits for the Worker's, which fails.
    const [result, stderr] = await withStderrAsync(async () => {
      assertEquals(await ask(worker(), { op: "exit", name: "d_exit" }), { exiting: true });
      return csv("SELECT 1");
    });
    assertEquals(result, "1\n");
    assertIncludes(stderr, "chdb-bun: the JavaScript thread that ran the query ended");
  } finally {
    for (const w of workers) w.terminate();
  }
  for (const name of ["d_worker_0", "d_worker_1", "d_worker_2", "d_exit"]) dropScalarFunction(name);
});

Deno.test("only a Worker uses chdb-bun and ends, unloading what it opened", () => {
  const { code, stdout } = new Deno.Command(Deno.execPath(), {
    args: ["run", "--unstable-ffi", "-A", "test/udf-child.deno.ts", "worker-only"],
  }).outputSync();
  assertEquals(code, 0);
  assertEquals(new TextDecoder().decode(stdout), JSON.stringify({ ok: true, result: "89999700000\n" }) + "\n");
});

Deno.test({
  name: "only a Worker uses a session and ends, and its connection can still be closed",
  // Elsewhere the glue stays loaded only once a scalar function was registered,
  // and this crashes the process.
  ignore: Deno.build.os !== "windows",
  fn() {
    const { code, stdout } = new Deno.Command(Deno.execPath(), {
      args: ["run", "--unstable-ffi", "-A", "test/udf-child.deno.ts", "worker-only-session"],
    }).outputSync();
    assertEquals(code, 0);
    assertEquals(new TextDecoder().decode(stdout), JSON.stringify({ ok: true, result: "1\n" }) + "\n");
  },
});

Deno.test("exiting from inside a scalar function stops the engine and exits", () => {
  const { code, stderr } = new Deno.Command(Deno.execPath(), {
    args: ["run", "--unstable-ffi", "-A", "test/udf-child.deno.ts", "exit-in-function"],
  }).outputSync();
  assertEquals(code, 3);
  assertIncludes(new TextDecoder().decode(stderr), "chdb-bun: chDB is shutting down");
});

const oldLibchdb = Deno.env.get("CHDB_BUN_OLD_LIBCHDB");
Deno.test({
  name: "with an older libchdb, queries run and registration fails clearly",
  ignore: !oldLibchdb,
  fn() {
    const libraryPath = [oldLibchdb, Deno.env.get("LD_LIBRARY_PATH")].filter(Boolean).join(":");
    const { code, stdout } = new Deno.Command(Deno.execPath(), {
      args: ["run", "--unstable-ffi", "-A", "test/udf-child.deno.ts", "old-libchdb"],
      env: { LD_LIBRARY_PATH: libraryPath, DYLD_LIBRARY_PATH: libraryPath },
    }).outputSync();
    assertEquals(code, 0);
    const report = JSON.parse(new TextDecoder().decode(stdout));
    const missing = `Error: chdb-bun: this libchdb (${report.version}) lacks the scalar function ABI (needs v26.11.2-rc.3 or later)`;
    assertEquals(report.version === csv("SELECT chdb()").slice(1, -2), false);
    assertEquals([report.query, report.register, report.drop, report.after], ["1\n", missing, missing, "2\n"]);
  },
});
