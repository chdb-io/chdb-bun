// Run with `bun test` from the repository root, after `bun run build`: scalar
// functions written in JavaScript. Set CHDB_BUN_OLD_LIBCHDB to a directory
// holding a libchdb without the scalar function ABI to test that one too.
import { dlopen, FFIType } from "bun:ffi";
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  chdb,
  dropScalarFunction,
  query,
  registerScalarFunction,
  Session,
  type ScalarFunctionDefinition,
} from "..";

// The functions a test registered, dropped when it ends.
const registered = new Set<string>();

function register(definition: ScalarFunctionDefinition) {
  registerScalarFunction(definition);
  registered.add(definition.name);
}

function drop(name: string) {
  registered.delete(name);
  dropScalarFunction(name);
}

afterEach(() => {
  for (const name of registered) dropScalarFunction(name);
  registered.clear();
});

const csv = (sql: string) => query(sql, "CSV");

// The C runtime whose stderr the glue prints to
function openLibc() {
  const creat = { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i32 };
  const dup = { args: [FFIType.i32], returns: FFIType.i32 };
  const dup2 = { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 };
  const close = { args: [FFIType.i32], returns: FFIType.i32 };
  if (process.platform === "win32") {
    const { symbols } = dlopen("ucrtbase.dll", {
      _creat: creat,
      _dup: dup,
      _dup2: dup2,
      _close: close,
      _get_osfhandle: { args: [FFIType.i32], returns: FFIType.ptr },
    });
    // _dup2() closes the handle it replaces, but Bun goes on writing to it.
    const HANDLE_FLAG_PROTECT_FROM_CLOSE = 2;
    dlopen("kernel32.dll", {
      SetHandleInformation: { args: [FFIType.ptr, FFIType.u32, FFIType.u32], returns: FFIType.i32 },
    }).symbols.SetHandleInformation(
      symbols._get_osfhandle(2),
      HANDLE_FLAG_PROTECT_FROM_CLOSE,
      HANDLE_FLAG_PROTECT_FROM_CLOSE,
    );
    return { creat: symbols._creat, dup: symbols._dup, dup2: symbols._dup2, close: symbols._close };
  }
  return dlopen(process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6", { creat, dup, dup2, close }).symbols;
}
const libc = openLibc();
const stderrDir = mkdtempSync(join(tmpdir(), "chdb-bun-udf-"));
afterAll(() => rmSync(stderrDir, { recursive: true }));
let stderrFiles = 0;

// Sends stderr to a file until the returned function, which reads the file,
// is called. A failed query prints its error there.
function captureStderr(): () => string {
  const file = join(stderrDir, String(stderrFiles++));
  const fd = libc.creat(Buffer.from(file + "\0"), 0o600);
  const saved = libc.dup(2);
  libc.dup2(fd, 2);
  libc.close(fd);
  return () => {
    libc.dup2(saved, 2);
    libc.close(saved);
    return readFileSync(file, "utf8");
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

// The error of a query that must fail.
function queryError(sql: string): string {
  const [result, stderr] = withStderr(() => csv(sql));
  expect(result).toBeNull();
  return stderr;
}

const worker = () => new Worker(new URL("./udf-worker.ts", import.meta.url).href);

function ask(w: Worker, message: object): Promise<any> {
  return new Promise((resolve) => {
    w.onmessage = (event: MessageEvent) => resolve(event.data);
    w.postMessage(message);
  });
}

// The libchdb on the library path must be the one lib/chdb.h comes from, the
// engine this repository pins: a stray older one would fail every test here
// for the wrong reason, and another one would pass them unnoticed.
test("the loaded libchdb is the pinned one", () => {
  const header = readFileSync(join(import.meta.dir, "../lib/chdb.h"), "utf8");
  const version = /#define CHDB_VERSION "([^"]+)"/.exec(header)![1];
  expect(csv("SELECT chdb()")).toBe(`"${version}"\n`);
});

describe("row functions", () => {
  test("compute one row at a time", () => {
    register({
      name: "t_plus_one",
      parameterTypes: ["Int64"],
      returnType: "Int64",
      rowFunction: (x: bigint) => x + 1n,
    });
    expect(csv("SELECT t_plus_one(toInt64(number)) FROM numbers(3)")).toBe("1\n2\n3\n");
    expect(csv("SELECT toTypeName(t_plus_one(1))")).toBe('"Int64"\n');
    // An Int32 converts to the declared Int64 without loss, a UInt64 does not.
    expect(csv("SELECT t_plus_one(toInt32(-5))")).toBe("-4\n");
    expect(queryError("SELECT t_plus_one(number) FROM numbers(1)")).toContain(
      "argument 1 is UInt64, which does not convert to the declared Int64",
    );
  });

  test("receive arguments of every supported type", () => {
    const seen: unknown[][] = [];
    register({
      name: "t_arguments",
      parameterTypes: [
        "Bool", "Int8", "UInt8", "Int16", "UInt16", "Int32", "UInt32", "Int64",
        "UInt64", "Float32", "Float64", "String", "FixedString(4)", "Date",
        "Date32", "DateTime('Asia/Shanghai')", "DateTime64(3, 'UTC')",
        "DateTime64(6)", "LowCardinality(String)",
      ],
      returnType: "UInt8",
      rowFunction: (...args: unknown[]) => {
        seen.push(args);
        return 0;
      },
    });
    expect(
      csv(`SELECT t_arguments(true, -128, 255, -32768, 65535, -2147483648,
        4294967295, toInt64('-9223372036854775808'),
        toUInt64('18446744073709551615'), toFloat32(1.5), -2.25, 'héllo',
        toFixedString('ab', 4), toDate('2024-02-29'), toDate32('1900-01-02'),
        toDateTime('2024-01-02 03:04:05', 'Asia/Shanghai'),
        toDateTime64('2024-01-02 03:04:05.678', 3, 'UTC'),
        toDateTime64('1960-01-01 00:00:00.123456', 6, 'UTC'),
        toLowCardinality('lc'))`),
    ).toBe("0\n");
    expect(seen).toEqual([[
      true, -128, 255, -32768, 65535, -2147483648, 4294967295,
      -9223372036854775808n, 18446744073709551615n, 1.5, -2.25, "héllo",
      "ab\0\0", new Date("2024-02-29T00:00:00Z"), new Date("1900-01-02T00:00:00Z"),
      new Date("2024-01-01T19:04:05Z"), new Date("2024-01-02T03:04:05.678Z"),
      // Microseconds round down to the millisecond before, also before 1970.
      new Date("1960-01-01T00:00:00.123Z"), "lc",
    ]]);

    // A comparison is a UInt8, which chDB passes for a Bool as it is, and the
    // other way round.
    register({ name: "t_not", parameterTypes: ["Bool"], returnType: "Bool", rowFunction: (b: boolean) => !b });
    register({ name: "t_byte", parameterTypes: ["UInt8"], returnType: "UInt8", rowFunction: (n: number) => n + 1 });
    expect(csv("SELECT t_not(number % 2 = 0), t_not(toUInt8(number)), t_not(number = 1) FROM numbers(3)"))
      .toBe("false,true,true\ntrue,false,false\nfalse,false,true\n");
    expect(csv("SELECT t_byte(true), t_byte(false), t_byte(toUInt8(200))")).toBe("2,1,201\n");
  });

  test("return every supported type", () => {
    const cases: [string, unknown, string, string][] = [
      ["Bool", true, "true", "Bool"],
      ["Int8", -128, "-128", "Int8"],
      ["UInt8", 255, "255", "UInt8"],
      ["Int16", 1234n, "1234", "Int16"],
      ["UInt16", 65535, "65535", "UInt16"],
      ["Int32", -2147483648, "-2147483648", "Int32"],
      ["UInt32", 4294967295, "4294967295", "UInt32"],
      ["Int64", -9007199254740993n, "-9007199254740993", "Int64"],
      ["Int64", 42, "42", "Int64"],
      ["UInt64", 18446744073709551615n, "18446744073709551615", "UInt64"],
      ["Float32", 0.5, "0.5", "Float32"],
      ["Float64", -1.25, "-1.25", "Float64"],
      ["String", "héllo", '"héllo"', "String"],
      ["String", new Uint8Array([0x61, 0x62]), '"ab"', "String"],
      ["LowCardinality(String)", "lc", '"lc"', "String"],
      ["Date", new Date("2024-02-29T00:00:00Z"), '"2024-02-29"', "Date"],
      // The UTC day counts.
      ["Date", new Date("2024-02-29T23:59:59.999Z"), '"2024-02-29"', "Date"],
      ["Date32", new Date("1900-01-02T00:00:00Z"), '"1900-01-02"', "Date32"],
      // Truncated to whole seconds
      ["DateTime('UTC')", new Date("2024-01-02T03:04:05.999Z"), '"2024-01-02 03:04:05"', "DateTime('UTC')"],
      ["DateTime64(3, 'UTC')", new Date("2024-01-02T03:04:05.678Z"), '"2024-01-02 03:04:05.678"', "DateTime64(3, 'UTC')"],
      ["DateTime64(6, 'Asia/Shanghai')", new Date("2024-01-02T03:04:05.678Z"), '"2024-01-02 11:04:05.678000"', "DateTime64(6, 'Asia/Shanghai')"],
      ["DateTime64(1, 'UTC')", new Date("2024-01-02T03:04:05.678Z"), '"2024-01-02 03:04:05.6"', "DateTime64(1, 'UTC')"],
      ["DateTime64(0, 'UTC')", new Date("2024-01-02T03:04:05.999Z"), '"2024-01-02 03:04:05"', "DateTime64(0, 'UTC')"],
    ];
    cases.forEach(([returnType, value, output, typeName], i) => {
      register({ name: `t_return_${i}`, parameterTypes: [], returnType, rowFunction: () => value });
      expect(csv(`SELECT t_return_${i}(), toTypeName(t_return_${i}())`)).toBe(`${output},"${typeName}"\n`);
    });
    // FixedString values are padded with zero bytes.
    register({ name: "t_fixed", parameterTypes: [], returnType: "FixedString(3)", rowFunction: () => "ab" });
    expect(csv("SELECT hex(t_fixed())")).toBe('"616200"\n');
  });

  test("return NULL for a Nullable result only", () => {
    register({
      name: "t_maybe",
      parameterTypes: ["Int64"],
      returnType: "Nullable(String)",
      rowFunction: (x: bigint) => (x === 1n ? null : x === 2n ? undefined : String(x)),
    });
    expect(csv("SELECT t_maybe(toInt64(number)), toTypeName(t_maybe(0)) FROM numbers(3)"))
      .toBe('"0","Nullable(String)"\n\\N,"Nullable(String)"\n\\N,"Nullable(String)"\n');
    register({ name: "t_no_null", parameterTypes: [], returnType: "String", rowFunction: () => null });
    expect(queryError("SELECT t_no_null()")).toContain(
      "row 0 returned null, but the result type String takes no null; declare it Nullable to return null",
    );
  });

  test("reject a result that does not fit the result type", () => {
    const failures: [string, unknown, string][] = [
      ["UInt8", 300, "in column Float64 cannot be safely converted into type UInt8"],
      ["Int32", 1.5, "in column Float64 cannot be safely converted into type Int32"],
      ["Int64", 1.5, "returned 1.5, but the result type Int64 takes an integer number or a bigint"],
      ["Int64", 2n ** 63n, "returned 9223372036854775808n, but the result type Int64 takes values that fit in it"],
      ["UInt64", -1, "returned -1, but the result type UInt64 takes values that fit in it"],
      ["Bool", 1, "returned 1, but the result type Bool takes true or false"],
      ["String", 5, "returned 5, but the result type String takes a string or a Uint8Array"],
      ["Float64", "1", 'returned "1", but the result type Float64 takes a number or a bigint'],
      ["Date", "2024-01-01", 'returned "2024-01-01", but the result type Date takes a valid Date'],
      ["DateTime", new Date(NaN), "returned an invalid Date, but the result type DateTime takes a valid Date"],
      ["Int32", new Date(0), "returned 1970-01-01T00:00:00.000Z, but the result type Int32 takes a number or a bigint"],
      ["Int64", undefined, "returned undefined, but the result type Int64 takes no null"],
      ["Int64", {}, "returned [object Object], but the result type Int64"],
      ["FixedString(1)", "ab", "String too long for type FixedString(1)"],
    ];
    failures.forEach(([returnType, value, message], i) => {
      register({ name: `t_misfit_${i}`, parameterTypes: [], returnType, rowFunction: () => value });
      expect(queryError(`SELECT t_misfit_${i}()`)).toContain(message);
    });
    register({ name: "t_async", parameterTypes: [], returnType: "Int64", rowFunction: async () => 1 });
    expect(queryError("SELECT t_async()")).toContain(
      "returned a Promise (a scalar function must return its result, not a Promise)",
    );
  });
});

describe("arguments", () => {
  test("skip rows with a NULL argument unless specialHandling is set", () => {
    let calls = 0;
    register({
      name: "t_skip_nulls",
      parameterTypes: ["Int64"],
      returnType: "Int64",
      rowFunction: (x: bigint) => {
        calls++;
        return x * 2n;
      },
    });
    expect(csv("SELECT t_skip_nulls(if(number % 2 = 0, NULL, toInt64(number))) FROM numbers(4)"))
      .toBe("\\N\n2\n\\N\n6\n");
    expect(calls).toBe(2);
    expect(csv("SELECT toTypeName(t_skip_nulls(toNullable(toInt64(1))))")).toBe('"Nullable(Int64)"\n');

    register({
      name: "t_is_null",
      parameterTypes: ["Nullable(String)"],
      returnType: "Bool",
      specialHandling: true,
      rowFunction: (s: string | null) => s === null,
    });
    expect(csv("SELECT t_is_null(if(number = 1, NULL, 'a')), toTypeName(t_is_null(toNullable('a'))) FROM numbers(3)"))
      .toBe('false,"Bool"\ntrue,"Bool"\nfalse,"Bool"\n');
    expect(csv("SELECT t_is_null(NULL)")).toBe("true\n");
  });

  test("compute a deterministic call without arguments once, a volatile one per row", () => {
    let counter = 0;
    const next = () => ++counter;
    register({ name: "t_next", parameterTypes: [], returnType: "UInt32", rowFunction: next });
    register({ name: "t_next_volatile", parameterTypes: [], returnType: "UInt32", volatile: true, rowFunction: next });
    expect(csv("SELECT count(DISTINCT t_next()), count(DISTINCT t_next_volatile()) FROM numbers(5)"))
      .toBe("1,5\n");
  });

  test("pass String and FixedString as Uint8Array with binaryStrings", () => {
    register({
      name: "t_bytes",
      parameterTypes: ["String", "FixedString(2)"],
      returnType: "String",
      binaryStrings: true,
      rowFunction: (s: Uint8Array, f: Uint8Array) => {
        expect(s).toBeInstanceOf(Uint8Array);
        expect(f).toBeInstanceOf(Uint8Array);
        return Uint8Array.of(s.length, ...f);
      },
    });
    expect(csv("SELECT hex(t_bytes(unhex('FF00FF'), toFixedString(unhex('FE'), 2)))")).toBe('"03FE00"\n');
    expect(csv("SELECT hex(t_bytes('héllo', toFixedString('é', 2)))")).toBe('"06C3A9"\n');
    register({
      name: "t_echo",
      parameterTypes: ["String"],
      returnType: "String",
      rowFunction: (s: string) => s,
    });
    expect(csv("SELECT t_echo(''), t_echo(arrayJoin(['', 'a', '']))")).toBe('"",""\n"","a"\n"",""\n');

    // Without it, a string argument must be valid UTF-8.
    register({ name: "t_text", parameterTypes: ["String"], returnType: "UInt64", rowFunction: (s: string) => s.length });
    expect(queryError("SELECT t_text(unhex('FF'))")).toContain("holds a string that is not valid UTF-8");
    register({ name: "t_fixed_text", parameterTypes: ["FixedString(1)"], returnType: "UInt64", rowFunction: (s: string) => s.length });
    expect(queryError("SELECT t_fixed_text(toFixedString(unhex('FF'), 1))")).toContain(
      "argument 1 holds a FixedString that is not valid UTF-8; set binaryStrings to receive it as a Uint8Array",
    );
  });
});

describe("errors", () => {
  test("fail the query with the function's message, and leave chDB usable", () => {
    register({
      name: "t_fail",
      parameterTypes: ["Int64"],
      returnType: "Int64",
      rowFunction: (x: bigint) => {
        if (x === 0n) throw new Error("zero is not allowed");
        return x;
      },
    });
    expect(queryError("SELECT t_fail(toInt64(number)) FROM numbers(2)")).toContain(
      "Scalar function 't_fail' failed on a batch of 2 rows: zero is not allowed",
    );
    // Short-circuit evaluation keeps the rows a branch does not take from the function.
    expect(csv("SELECT if(number > 0, t_fail(toInt64(number)), -1) FROM numbers(2)")).toBe("-1\n1\n");

    register({
      name: "t_type_error",
      parameterTypes: [],
      returnType: "Int64",
      rowFunction: () => (null as any).x,
    });
    expect(queryError("SELECT t_type_error()")).toContain("failed on a batch of 1 rows: TypeError: ");
    register({ name: "t_throw_string", parameterTypes: [], returnType: "Int64", rowFunction: () => { throw "plain"; } });
    expect(queryError("SELECT t_throw_string()")).toContain("failed on a batch of 1 rows: plain");
    // A message longer than chDB's error buffer is cut to it, between
    // characters: stderr then holds no replacement character.
    register({ name: "t_long_error", parameterTypes: [], returnType: "Int64", rowFunction: () => { throw "é".repeat(5000); } });
    const cut = queryError("SELECT t_long_error()");
    const longest = Math.max(...(cut.match(/(é)+/g) ?? [""]).map((run) => run.length));
    expect(longest).toBeGreaterThan(1000);
    expect(longest).toBeLessThan(5000);
    expect(cut).not.toContain("\ufffd");
    expect(csv("SELECT 1")).toBe("1\n");
  });

  test("refuse what a scalar function cannot use while its query runs", () => {
    const session = new Session(mkdtempSync(join(stderrDir, "session-")));
    const attempts: Record<string, () => unknown> = {
      query: () => query("SELECT 1"),
      register: () => registerScalarFunction({ name: "t_inner", parameterTypes: [], returnType: "UInt8", rowFunction: () => 1 }),
      drop: () => dropScalarFunction("t_query"),
      cleanup: () => session.cleanup(),
      session_query: () => session.query("SELECT 1"),
    };
    register({
      name: "t_query",
      parameterTypes: ["String"],
      returnType: "String",
      rowFunction: (what: string) => String(attempts[what]()),
    });
    expect(queryError("SELECT t_query('query')")).toContain("chdb-bun: a scalar function cannot run a query");
    expect(queryError("SELECT t_query('session_query')")).toContain("chdb-bun: a scalar function cannot run a query");
    expect(queryError("SELECT t_query('register')")).toContain("chdb-bun: a scalar function cannot register a scalar function");
    expect(queryError("SELECT t_query('drop')")).toContain("chdb-bun: a scalar function cannot drop a scalar function");
    expect(queryError("SELECT t_query('cleanup')")).toContain("chdb-bun: a scalar function cannot clean up a session");

    // The glue refuses a direct call too, rather than wait for the query.
    register({
      name: "t_glue",
      parameterTypes: [],
      returnType: "String",
      rowFunction: () => String(chdb.Query(Buffer.from("SELECT 1\0"), Buffer.from("CSV\0"))),
    });
    const [result, stderr] = withStderr(() => csv("SELECT t_glue()"));
    expect(result).toBe('"null"\n');
    expect(stderr).toContain("chdb-bun: a scalar function cannot run a query");
    session.cleanup();
  });
});

describe("batch functions", () => {
  test("compute a batch of rows at once", () => {
    let batches = 0;
    register({
      name: "t_add",
      parameterTypes: ["Int64", "Int64"],
      returnType: "Int64",
      batchFunction: (columns: unknown[][], rowCount: number) => {
        batches++;
        const [a, b] = columns as bigint[][];
        return Array.from({ length: rowCount }, (_, r) => a[r] + b[r]);
      },
    });
    expect(csv("SELECT sum(t_add(toInt64(number), 1)) FROM numbers(200000)")).toBe("20000100000\n");
    expect(batches).toBeGreaterThan(1);

    register({
      name: "t_halves",
      parameterTypes: ["Float64"],
      returnType: "Float64",
      batchFunction: ([x]: unknown[][]) => Float64Array.from(x as number[], (v) => v / 2) as unknown as unknown[],
    });
    expect(csv("SELECT t_halves(3), t_halves(-1)")).toBe("1.5,-0.5\n");

    const rowCounts: number[] = [];
    register({
      name: "t_rows",
      parameterTypes: [],
      returnType: "UInt64",
      volatile: true,
      batchFunction: (columns: unknown[][], rowCount: number) => {
        rowCounts.push(rowCount);
        expect(columns).toEqual([]);
        return new Array(rowCount).fill(rowCount);
      },
    });
    expect(csv("SELECT t_rows() FROM numbers(3)")).toBe("3\n3\n3\n");
    expect(rowCounts).toEqual([3]);
  });

  test("fail the query when a batch does not answer every row", () => {
    register({ name: "t_short", parameterTypes: ["Int64"], returnType: "Int64", batchFunction: (_, rowCount) => new Array(rowCount + 1).fill(0) });
    expect(queryError("SELECT t_short(1)")).toContain("batchFunction returned 2 values for 1 rows");
    register({ name: "t_not_array", parameterTypes: ["Int64"], returnType: "Int64", batchFunction: () => 5 as any });
    expect(queryError("SELECT t_not_array(1)")).toContain("batchFunction returned 5, not an array");
  });
});

describe("registration", () => {
  const constant = () => 0;

  test("rejects unsupported types, taken names and incomplete definitions", () => {
    const definition = (name: string, parameterTypes: string[], returnType = "Int64") =>
      ({ name, parameterTypes, returnType, rowFunction: constant });
    expect(() => registerScalarFunction(definition("t_array", ["Array(Int64)"])))
      .toThrow(`chdb-bun: parameter 1 of scalar function 't_array' is "Array(Int64)"; scalar functions support Bool,`);
    expect(() => registerScalarFunction(definition("t_decimal", [], "Decimal(10, 2)")))
      .toThrow(`the return type of scalar function 't_decimal' is "Decimal(10, 2)"`);
    expect(() => registerScalarFunction(definition("t_unknown", ["NotAType"]))).toThrow(`is "NotAType"`);
    // chDB checks what the type names hold.
    expect(() => registerScalarFunction(definition("t_bad_zone", ["DateTime('No/Such_Zone')"])))
      .toThrow("No/Such_Zone");
    expect(() => registerScalarFunction(definition("plus", ["Int64"])))
      .toThrow("Scalar function 'plus' cannot be registered: a built-in function with that name already exists");
    expect(() => registerScalarFunction(definition("LOWER", ["Int64"])))
      .toThrow("a built-in function with that name already exists");
    expect(() => registerScalarFunction(definition("sum", ["Int64"])))
      .toThrow("an aggregate function with that name already exists");
    expect(() => registerScalarFunction({ name: "t_none", parameterTypes: [], returnType: "Int64" }))
      .toThrow("chdb-bun: scalar function 't_none' needs one of rowFunction and batchFunction");
    expect(() => registerScalarFunction({ ...definition("t_both", []), batchFunction: () => [] }))
      .toThrow("needs one of rowFunction and batchFunction");
    expect(() => registerScalarFunction(definition("", []))).toThrow("chdb-bun: a scalar function needs a name");
    for (const name of ["t_array", "t_decimal", "t_unknown", "t_bad_zone", "t_none", "t_both"]) {
      expect(csv(`SELECT count() FROM system.functions WHERE name = '${name}'`)).toBe("0\n");
    }
  });

  test("drop, drop again and register again", () => {
    register({ name: "t_again", parameterTypes: [], returnType: "UInt8", rowFunction: () => 1 });
    expect(() => registerScalarFunction({ name: "t_again", parameterTypes: [], returnType: "UInt8", rowFunction: () => 2 }))
      .toThrow("Scalar function 't_again' is already registered");
    expect(csv("SELECT t_again()")).toBe("1\n");
    drop("t_again");
    expect(queryError("SELECT t_again()")).toContain("UNKNOWN_FUNCTION");
    expect(() => dropScalarFunction("t_again")).toThrow("Scalar function 't_again' is not registered");
    register({ name: "t_again", parameterTypes: [], returnType: "UInt8", rowFunction: () => 2 });
    expect(csv("SELECT t_again()")).toBe("2\n");
  });

  test("lets go of a dropped function, and of one that failed to register", async () => {
    // Registers functions in a frame of their own, which keeps no reference.
    const refs = (() => {
      const kept = () => 1;
      const refused = () => 2;
      register({ name: "t_released", parameterTypes: [], returnType: "UInt8", rowFunction: kept });
      let error = "";
      try {
        registerScalarFunction({ name: "t_released", parameterTypes: [], returnType: "UInt8", rowFunction: refused });
      } catch (e) {
        error = String(e);
      }
      expect(error).toContain("is already registered");
      return { kept: new WeakRef(kept), refused: new WeakRef(refused) };
    })();
    expect(csv("SELECT t_released()")).toBe("1\n");
    for (let i = 0; i < 10 && refs.refused.deref() !== undefined; i++) {
      Bun.gc(true);
      await Bun.sleep(1);
    }
    expect(refs.refused.deref()).toBeUndefined();
    expect(refs.kept.deref()).toBeDefined();
    drop("t_released");
    for (let i = 0; i < 10 && refs.kept.deref() !== undefined; i++) {
      Bun.gc(true);
      await Bun.sleep(1);
    }
    expect(refs.kept.deref()).toBeUndefined();
  });

  test("is process-wide: one registration serves sessions, query() and connections opened later", () => {
    const session = new Session(mkdtempSync(join(stderrDir, "session-")));
    session.registerScalarFunction({
      name: "t_everywhere",
      parameterTypes: ["Int64"],
      returnType: "Int64",
      rowFunction: (x: bigint) => x + 1n,
    });
    registered.add("t_everywhere");
    expect(session.query("SELECT t_everywhere(1)")).toBe("2\n");
    // A query on the in-memory default closes the session's connection and opens another.
    expect(csv("SELECT t_everywhere(2)")).toBe("3\n");
    expect(session.query("CREATE TABLE t (x Int64) ENGINE = MergeTree ORDER BY x")).toBe("");
    expect(session.query("INSERT INTO t SELECT t_everywhere(toInt64(number)) FROM numbers(3)")).toBe("");
    expect(session.query("SELECT sum(x) FROM t")).toBe("6\n");
    session.cleanup();
    expect(csv("SELECT t_everywhere(3)")).toBe("4\n");
    session.dropScalarFunction("t_everywhere");
    registered.delete("t_everywhere");
    expect(queryError("SELECT t_everywhere(4)")).toContain("UNKNOWN_FUNCTION");
  });
});

describe("threads", () => {
  test("serve calls from many engine threads at once", () => {
    register({
      name: "t_many",
      parameterTypes: ["Int64"],
      returnType: "Int64",
      rowFunction: (x: bigint) => x + 1n,
    });
    expect(csv("SELECT sum(t_many(toInt64(number))) FROM numbers(2000000) SETTINGS max_threads = 8"))
      .toBe("2000001000000\n");
    expect(csv("SELECT sum(t_many(toInt64(number))) FROM numbers_mt(1000000) SETTINGS max_threads = 8, max_block_size = 8192"))
      .toBe("500000500000\n");
  }, 60_000);

  test("run the queries of several Workers and the main thread at once", async () => {
    register({ name: "t_main", parameterTypes: ["Int64"], returnType: "Int64", rowFunction: (x: bigint) => x + 1n });
    const workers = [worker(), worker(), worker()];
    try {
      const ready = await Promise.all(workers.map((w, i) => ask(w, { op: "register", name: `t_worker_${i}` })));
      expect(ready).toEqual([{ ok: true }, { ok: true }, { ok: true }]);
      const sums = Promise.all(workers.map((w, i) => ask(w, { op: "sum", name: `t_worker_${i}` })));
      for (let i = 0; i < 3; i++) {
        expect(csv("SELECT sum(t_main(toInt64(number))) FROM numbers(300000) SETTINGS max_threads = 4"))
          .toBe("45000150000\n");
        await Bun.sleep(1);
      }
      expect(await sums).toEqual(workers.map(() => ({ ok: true, result: "89999700000\n" })));

      // A function only runs on the thread that registered it.
      expect(queryError("SELECT t_worker_0(1)")).toContain(
        "chdb-bun: scalar function 't_worker_0' only runs in queries that query() and Session.query() make on the JavaScript thread that registered it",
      );
      const [reply, stderr] = await withStderrAsync(() => ask(workers[1], { op: "sum", name: "t_main" }));
      expect(reply).toEqual({ ok: true, result: null });
      expect(stderr).toContain("chdb-bun: scalar function 't_main' only runs in queries");
    } finally {
      for (const w of workers) w.terminate();
    }
    for (let i = 0; i < 3; i++) dropScalarFunction(`t_worker_${i}`);
  }, 60_000);

  test("keep working after a Worker ends inside a scalar function", async () => {
    register({ name: "t_after", parameterTypes: [], returnType: "UInt8", rowFunction: () => 7 });
    for (const end of ["terminate", "exit"]) {
      const w = worker();
      const closed = new Promise((resolve) => w.addEventListener("close", resolve));
      if (end === "terminate") {
        await new Promise<void>((resolve) => {
          w.onmessage = (event: MessageEvent) => event.data.stalled && resolve();
          w.postMessage({ op: "stall", name: "t_stall" });
        });
        w.terminate();
      } else {
        w.postMessage({ op: "exit", name: "t_exit" });
      }
      // The Worker's query, which waited for it, fails and lets go of chDB.
      const [elapsed, stderr] = await withStderrAsync(async () => {
        await closed;
        const started = performance.now();
        expect(csv("SELECT t_after()")).toBe("7\n");
        return performance.now() - started;
      });
      expect(elapsed).toBeLessThan(10_000);
      expect(stderr).toContain("chdb-bun: the JavaScript thread that ran the query ended");
    }
    dropScalarFunction("t_stall");
    dropScalarFunction("t_exit");
  }, 60_000);
});

// Runs test/udf-child.ts in a process of its own.
const child = (mode: string, env: Record<string, string | undefined> = process.env) =>
  Bun.spawnSync([process.execPath, "run", "test/udf-child.ts", mode], { env, timeout: 60_000 });

describe("exiting", () => {
  test("from inside a scalar function stops the engine and exits", () => {
    const { exitCode, stderr } = child("exit-in-function");
    expect(exitCode).toBe(3);
    expect(stderr.toString()).toContain("chdb-bun: chDB is shutting down");
  });

  test("while a Worker computes a scalar function stops the engine and exits", () => {
    expect(child("exit-with-worker").exitCode).toBe(4);
  });
});

const oldLibchdb = process.env.CHDB_BUN_OLD_LIBCHDB;
test.skipIf(!oldLibchdb)("with an older libchdb, queries run and registration fails clearly", () => {
  const libraryPath = [oldLibchdb, process.env.LD_LIBRARY_PATH].filter(Boolean).join(":");
  const env = { ...process.env, LD_LIBRARY_PATH: libraryPath, DYLD_LIBRARY_PATH: libraryPath };
  const { exitCode, stdout } = child("old-libchdb", env);
  expect(exitCode).toBe(0);
  const report = JSON.parse(stdout.toString());
  const missing = `Error: chdb-bun: this libchdb (${report.version}) lacks the scalar function ABI (needs v26.11.2-rc.3 or later)`;
  expect(report.version).not.toBe(csv("SELECT chdb()")!.slice(1, -2));
  expect(report.query).toBe("1\n");
  expect(report.register).toBe(missing);
  expect(report.drop).toBe(missing);
  expect(report.after).toBe("2\n");
});
