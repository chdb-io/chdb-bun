// Unit tests of udf.ts that need neither the engine nor the glue: a stand-in
// for the glue plays its part, from registering a function to handing over
// the calls of a query. test/udf-unit.test.ts runs them under Bun and
// test/udf-unit.deno.ts under Deno, so this file uses neither runtime's API.
import {
  type ScalarFunctionDefinition,
  type ScalarFunctionGlue,
  ScalarFunctions,
} from "../udf.ts";

export const cases: [string, () => void][] = [];
const test = (name: string, run: () => void) => cases.push([name, run]);

// A deterministic rendering of a value, to compare values with.
function show(value: unknown): string {
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value === "number") return Object.is(value, -0) ? "-0" : String(value);
  if (typeof value === "string") return JSON.stringify(value);
  if (value === null || value === undefined) return String(value);
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? "Date(invalid)" : `Date(${value.toISOString()})`;
  }
  if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
    const elements = Array.from(value as unknown as ArrayLike<unknown>, show);
    return `${value.constructor.name}[${elements.join(", ")}]`;
  }
  if (Array.isArray(value)) return `[${value.map(show).join(", ")}]`;
  if (typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map((k) => `${k}: ${show(object[k])}`).join(", ")}}`;
  }
  return String(value);
}

function equal(actual: unknown, expected: unknown) {
  if (show(actual) !== show(expected)) {
    throw new Error(`got ${show(actual)}, want ${show(expected)}`);
  }
}

function throws(run: () => unknown, kind: new (message: string) => Error, message: string) {
  try {
    run();
  } catch (error) {
    if ((error as object).constructor !== kind || (error as Error).message !== message) {
      throw new Error(`threw ${show(String(error))}, want ${kind.name}: ${message}`);
    }
    return;
  }
  throw new Error(`no error, want ${kind.name}: ${message}`);
}

const utf8 = (text: string) => new TextEncoder().encode(text);

// One argument of a call as CopyArguments() lays it out (lay_out_arguments()
// in lib/chdb_bun.c): its values, with one byte per Bool and UInt8, the bytes
// of strings and double milliseconds for dates and times; its NULL flags; a
// String's offsets; a FixedString's width.
interface Argument {
  values: ArrayBufferView;
  nulls?: number[];
  offsets?: number[];
  width?: number;
}

const strings = (texts: string[], nulls?: number[]): Argument => {
  const bytes = texts.map(utf8);
  const offsets = [0];
  for (const b of bytes) offsets.push(offsets[offsets.length - 1] + b.length);
  const values = new Uint8Array(offsets[offsets.length - 1]);
  bytes.forEach((b, i) => values.set(b, offsets[i]));
  return { values, offsets, nulls };
};

interface Call {
  id: number;
  rows: number;
  bytes: Uint8Array;
  layout: Float64Array;
  cancelled?: boolean;
}

// A call of function id, laid out as CopyArguments() does: every part at a
// multiple of 8, and four layout numbers per argument.
function call(id: number, rows: number, args: Argument[] = []): Call {
  const parts: [number, ArrayBufferView][] = [];
  const layout = new Float64Array(4 * args.length);
  let size = 0;
  const place = (view: ArrayBufferView) => {
    const at = size;
    parts.push([at, view]);
    size = (at + view.byteLength + 7) & ~7;
    return at;
  };
  args.forEach((arg, i) => {
    layout[4 * i + 1] = arg.nulls ? place(Uint8Array.from(arg.nulls)) : -1;
    layout[4 * i + 2] = arg.offsets ? place(Int32Array.from(arg.offsets)) : -1;
    layout[4 * i] = place(arg.values);
    layout[4 * i + 3] = arg.width ?? 0;
  });
  const bytes = new Uint8Array(size);
  for (const [at, view] of parts) {
    bytes.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength), at);
  }
  return { id, rows, bytes, layout };
}

type Answer =
  | { values: unknown[]; offsets: number[] | null; valid: number[] | null }
  | { error: string };

// Stands in for the glue: records what udf.ts asks of it, and plays the
// calls of the next query.
class Glue implements ScalarFunctionGlue {
  created: Parameters<ScalarFunctionGlue["CreateScalarFunction"]>[] = [];
  createError: string | null = null;
  dropError: string | null = null;
  // The ids TakeDroppedFunctions() reports next
  dropped: number[] = [];
  takes = 0;
  started: unknown[][] = [];
  finished = 0;
  calls: Call[] = [];
  answers: Answer[] = [];
  private current?: Call;

  NewOwner() {
    return 42;
  }
  CreateScalarFunction(...args: Parameters<ScalarFunctionGlue["CreateScalarFunction"]>) {
    this.created.push(args);
    return this.createError;
  }
  DropScalarFunction() {
    return this.dropError;
  }
  TakeDroppedFunctions(_owner: number, ids: Int32Array) {
    this.takes++;
    const taken = this.dropped.splice(0, ids.length);
    ids.set(taken);
    return taken.length;
  }
  StartQuery(owner: number, query: string, format: string, path: string) {
    this.started.push([owner, query, format, path]);
    return 0;
  }
  NextCall(header: Float64Array) {
    this.current = this.calls.shift();
    if (this.current === undefined) return 0;
    header.set([this.current.id, this.current.rows, this.current.bytes.length]);
    return 1;
  }
  CopyArguments(dest: Uint8Array, layout: Float64Array) {
    if (this.current!.cancelled) return 1;
    dest.set(this.current!.bytes);
    layout.set(this.current!.layout);
    return 0;
  }
  ReturnResult(values: ArrayBufferView, offsets: Int32Array | null, valid: Uint8Array | null) {
    // The glue reads offsets[rows] bytes of strings.
    const end = offsets === null ? undefined : offsets[offsets.length - 1];
    this.answers.push({
      values: Array.from(values as unknown as ArrayLike<unknown>).slice(0, end),
      offsets: offsets && Array.from(offsets),
      valid: valid && Array.from(valid),
    });
  }
  FailCall(message: string) {
    this.answers.push({ error: message });
  }
  FinishQuery() {
    this.finished++;
    return "output";
  }
}

function setup() {
  const glue = new Glue();
  return { glue, functions: new ScalarFunctions(glue) };
}

const definition = (fields: Partial<ScalarFunctionDefinition> = {}): ScalarFunctionDefinition => ({
  name: "f",
  parameterTypes: [],
  returnType: "Int64",
  rowFunction: () => 0,
  ...fields,
});

const run = (functions: ScalarFunctions) => functions.query("SELECT f()", "CSV", "", () => "direct");

// What a function returning returnType answers when it computes results
// for a batch of as many rows.
function answer(returnType: string, results: unknown, rows = (results as unknown[]).length) {
  const { glue, functions } = setup();
  functions.register(definition({ returnType, rowFunction: undefined, batchFunction: () => results as unknown[] }), "");
  glue.calls.push(call(1, rows));
  run(functions);
  return glue.answers[0];
}

const failure = (returnType: string, value: unknown) =>
  (answer(returnType, [value]) as { error: string }).error;

const SUPPORTED = "scalar functions support Bool, Int8 to Int64, UInt8 to UInt64, Float32, " +
  "Float64, String, FixedString(N), Date, Date32, DateTime or DateTime64, which may be " +
  "Nullable or LowCardinality";

test("a definition needs a name, an array of parameter types and one function", () => {
  const { glue, functions } = setup();
  for (const [name, shown] of [[undefined, "undefined"], ["", '""'], [5, "5"], ["a\0b", '"a\\u0000b"']]) {
    throws(() => functions.register(definition({ name: name as string }), ""), TypeError,
      `chdb-bun: a scalar function needs a name, not ${shown}`);
  }
  for (const parameterTypes of ["Int64", undefined, { length: 1, 0: "Int64" }]) {
    throws(() => functions.register(definition({ parameterTypes: parameterTypes as unknown as string[] }), ""), TypeError,
      "chdb-bun: scalar function 'f' needs parameterTypes, an array of ClickHouse types");
  }
  const one = "chdb-bun: scalar function 'f' needs one of rowFunction and batchFunction";
  throws(() => functions.register(definition({ rowFunction: undefined }), ""), TypeError, one);
  throws(() => functions.register(definition({ batchFunction: () => [] }), ""), TypeError, one);
  throws(() => functions.register(definition({ rowFunction: "x" as unknown as () => 0 }), ""), TypeError, one);
  equal(glue.created, []);
});

test("type names map to the kinds of lib/chdb_bun.c, through Nullable and LowCardinality", () => {
  const { glue, functions } = setup();
  const types = [
    "Bool", "Int8", "UInt8", "Int16", "UInt16", "Int32", "UInt32", "Int64", "UInt64",
    "Float32", "Float64", "String", "FixedString(16)", "Date", "Date32", "DateTime",
    "DateTime('Asia/Shanghai')", "DateTime64", "DateTime64(3, 'UTC')", "Nullable(Int64)",
    "LowCardinality(String)", "LowCardinality(Nullable(String))", " Nullable ( UInt8 ) ",
  ];
  functions.register(definition({ parameterTypes: types, returnType: "LowCardinality(Nullable(String))" }), "/data");
  const [owner, id, path, name, typeNames, argc, returnType, flags, kinds] = glue.created[0];
  equal([owner, id, path, name, argc, returnType, flags], [42, 1, "/data", "f", 23, "LowCardinality(Nullable(String))", 0]);
  // The names reach chDB as given, each NUL-terminated.
  equal(typeNames, types.join("\0") + "\0");
  equal(kinds, Int32Array.of(12, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 14, 15, 15, 15, 15, 8, 12, 12, 3));
});

test("types the binding does not map are refused before chDB sees them", () => {
  const { glue, functions } = setup();
  const refused = [
    "Array(Int64)", "Decimal(10, 2)", "UUID", "Int128", "Map(String, Int64)", "Tuple(Int64)",
    "Enum8('a' = 1)", "Nullable(Array(Int64))", "int64", "Int64(3)", "FixedString", "",
    "Int64\0", "constructor", "__proto__",
  ];
  for (const type of refused) {
    throws(() => functions.register(definition({ parameterTypes: ["Int64", type] }), ""), TypeError,
      `chdb-bun: parameter 2 of scalar function 'f' is ${JSON.stringify(type)}; ${SUPPORTED}`);
    throws(() => functions.register(definition({ returnType: type }), ""), TypeError,
      `chdb-bun: the return type of scalar function 'f' is ${JSON.stringify(type)}; ${SUPPORTED}`);
  }
  throws(() => functions.register(definition({ parameterTypes: [5 as unknown as string] }), ""), TypeError,
    `chdb-bun: parameter 1 of scalar function 'f' is 5; ${SUPPORTED}`);
  equal(glue.created, []);
});

test("volatile, specialHandling and binaryStrings set the flags, as any true value", () => {
  const { glue, functions } = setup();
  const flags: [Partial<ScalarFunctionDefinition>, number][] = [
    [{}, 0],
    [{ volatile: true }, 1],
    [{ specialHandling: true }, 2],
    [{ binaryStrings: true }, 4],
    [{ volatile: true, specialHandling: true, binaryStrings: true }, 7],
    [{ volatile: 1, binaryStrings: "yes" } as unknown as Partial<ScalarFunctionDefinition>, 5],
    [{ volatile: false, specialHandling: 0, binaryStrings: "" } as unknown as Partial<ScalarFunctionDefinition>, 0],
  ];
  flags.forEach(([fields, expected], i) => {
    functions.register(definition({ name: `f${i}`, ...fields }), "");
    equal(glue.created[i][7], expected);
  });
});

test("chDB's refusal to register or drop is thrown, and nothing is kept", () => {
  const { glue, functions } = setup();
  glue.createError = "Code: 609. DB::Exception: Scalar function 'f' cannot be registered (FUNCTION_ALREADY_EXISTS)";
  throws(() => functions.register(definition(), ""), Error, glue.createError);
  equal(run(functions), "direct");
  equal(glue.started, []);
  glue.dropError = "Code: 46. DB::Exception: Scalar function 'f' is not registered. (UNKNOWN_FUNCTION)";
  throws(() => functions.drop("f"), Error, glue.dropError);
  throws(() => functions.drop(""), TypeError, 'chdb-bun: no scalar function is named ""');
});

test("queries are served while the thread has functions that chDB has not destroyed", () => {
  const { glue, functions } = setup();
  let direct = 0;
  const query = () => functions.query("SELECT 1", "CSV", "/data", () => (direct++, "direct"));
  equal(query(), "direct");
  functions.register(definition(), "");
  equal(query(), "output");
  equal(glue.started, [[42, "SELECT 1", "CSV", "/data"]]);
  // chDB destroyed the function: the next query forgets it, and runs as before.
  glue.dropped.push(1);
  equal(query(), "direct");
  equal(direct, 2);
  // More than one TakeDroppedFunctions() takes at a time
  for (let i = 0; i < 70; i++) functions.register(definition({ name: `g${i}` }), "");
  glue.dropped.push(...Array.from({ length: 70 }, (_, i) => i + 2));
  glue.takes = 0;
  equal(query(), "direct");
  equal(glue.takes, 2);
});

test("arguments reach a row function as JavaScript values", () => {
  const { glue, functions } = setup();
  const seen: unknown[][] = [];
  functions.register(definition({
    parameterTypes: [
      "Bool", "Int8", "UInt8", "Int16", "UInt16", "Int32", "UInt32", "Int64", "UInt64",
      "Float32", "Float64", "String", "FixedString(3)", "Date32", "DateTime64(6)",
    ],
    returnType: "UInt8",
    rowFunction: (...args: unknown[]) => (seen.push(args), 0),
  }), "");
  glue.calls.push(call(1, 2, [
    { values: Uint8Array.of(1, 0) },
    { values: Int8Array.of(-128, 127) },
    { values: Uint8Array.of(0, 255) },
    { values: Int16Array.of(-32768, 32767) },
    { values: Uint16Array.of(0, 65535) },
    { values: Int32Array.of(-2147483648, 2147483647) },
    { values: Uint32Array.of(0, 4294967295) },
    { values: BigInt64Array.of(-(2n ** 63n), 2n ** 63n - 1n) },
    { values: BigUint64Array.of(0n, 2n ** 64n - 1n) },
    { values: Float32Array.of(1.5, -0.25) },
    { values: Float64Array.of(Number.MAX_VALUE, -0) },
    strings(["héllo", ""]),
    // A FixedString keeps its zero padding.
    { values: utf8("ab\0xyz"), width: 3 },
    // The glue passes a day as its midnight UTC, and microseconds rounded down.
    { values: Float64Array.of(19782 * 86400000, -86400000) },
    { values: Float64Array.of(1704164645678, -1) },
  ]));
  equal(run(functions), "output");
  equal(seen, [
    [true, -128, 0, -32768, 0, -2147483648, 0, -(2n ** 63n), 0n, 1.5, Number.MAX_VALUE, "héllo",
      "ab\0", new Date("2024-02-29T00:00:00.000Z"), new Date("2024-01-02T03:04:05.678Z")],
    [false, 127, 255, 32767, 65535, 2147483647, 4294967295, 2n ** 63n - 1n, 2n ** 64n - 1n,
      -0.25, -0, "", "xyz", new Date("1969-12-31T00:00:00.000Z"), new Date("1969-12-31T23:59:59.999Z")],
  ]);
  equal(glue.answers, [{ values: [0, 0], offsets: null, valid: null }]);
});

test("a row flagged NULL reaches the function as null", () => {
  const { glue, functions } = setup();
  const seen: unknown[][] = [];
  functions.register(definition({
    parameterTypes: ["Nullable(Int64)", "Nullable(String)"],
    specialHandling: true,
    rowFunction: (...args: unknown[]) => (seen.push(args), 0),
  }), "");
  glue.calls.push(call(1, 3, [
    { values: BigInt64Array.of(1n, 0n, 3n), nulls: [1, 0, 1] },
    strings(["a", "", "c"], [0, 1, 1]),
  ]));
  run(functions);
  equal(seen, [[1n, null], [null, ""], [3n, "c"]]);
});

test("binaryStrings passes String and FixedString arguments as copies of their bytes", () => {
  const { glue, functions } = setup();
  const seen: unknown[][] = [];
  functions.register(definition({
    parameterTypes: ["String", "FixedString(2)"],
    binaryStrings: 1 as unknown as boolean,
    rowFunction: (...args: unknown[]) => (seen.push(args), 0),
  }), "");
  glue.calls.push(call(1, 1, [
    { values: Uint8Array.of(0xff, 0x00), offsets: [0, 2] },
    { values: Uint8Array.of(0xfe, 0x61), width: 2 },
  ]));
  run(functions);
  equal(seen, [[Uint8Array.of(0xff, 0x00), Uint8Array.of(0xfe, 0x61)]]);
  for (const bytes of seen[0] as Uint8Array[]) {
    // Not views of the call's buffer, which is gone once the call is answered
    equal(bytes.byteLength === bytes.buffer.byteLength, true);
  }
  // Without it, a FixedString must be valid UTF-8, as chDB checks a String.
  functions.register(definition({ name: "g", parameterTypes: ["FixedString(2)"] }), "");
  glue.calls.push(call(2, 1, [{ values: Uint8Array.of(0xfe, 0x61), width: 2 }]));
  run(functions);
  equal(glue.answers[1], {
    error: "TypeError: chdb-bun: argument 1 holds a FixedString that is not valid UTF-8; " +
      "set binaryStrings to receive it as a Uint8Array",
  });
});

test("a function without arguments is computed for every row", () => {
  const { glue, functions } = setup();
  let calls = 0;
  functions.register(definition({ rowFunction: () => ++calls }), "");
  functions.register(definition({
    name: "g",
    rowFunction: undefined,
    batchFunction: (columns: unknown[][], rowCount: number) => [columns.length, rowCount, 7],
  }), "");
  glue.calls.push(call(1, 3), call(2, 3));
  run(functions);
  equal(glue.answers, [
    { values: [1n, 2n, 3n], offsets: null, valid: null },
    { values: [0n, 3n, 7n], offsets: null, valid: null },
  ]);
});

test("results become the arrays build_result() in lib/chdb_bun.c reads", () => {
  equal(answer("Bool", [true, false]), { values: [1, 0], offsets: null, valid: null });
  // Narrower numbers and floats as doubles: chDB checks that they fit.
  equal(answer("Int32", [5, 6n, -1.5, NaN]), { values: [5, 6, -1.5, NaN], offsets: null, valid: null });
  equal(answer("Float32", [Infinity, -0]), { values: [Infinity, -0], offsets: null, valid: null });
  equal(answer("Int64", [-(2n ** 63n), 2n ** 63n - 1n, 42, -(2 ** 53)]), {
    values: [-(2n ** 63n), 2n ** 63n - 1n, 42n, -(2n ** 53n)], offsets: null, valid: null,
  });
  equal(answer("UInt64", [0, 2n ** 64n - 1n, 2 ** 63]), {
    values: [0n, 2n ** 64n - 1n, 2n ** 63n], offsets: null, valid: null,
  });
  // Strings as UTF-8, a lone surrogate as U+FFFD; bytes as they are. chDB pads
  // a FixedString with zero bytes.
  for (const returnType of ["String", "FixedString(4)"]) {
    equal(answer(returnType, ["é", Uint8Array.of(0, 255), "", "\ud800"]), {
      values: [0xc3, 0xa9, 0, 255, 0xef, 0xbf, 0xbd], offsets: [0, 2, 4, 4, 7], valid: null,
    });
  }
  // Dates and times as milliseconds: chDB takes a Date's UTC day, and cuts a
  // time to the precision of its type.
  for (const returnType of ["Date", "Date32", "DateTime", "DateTime64(1)"]) {
    equal(answer(returnType, [new Date("2024-02-29T23:59:59.999Z"), new Date(-1)]), {
      values: [1709251199999, -1], offsets: null, valid: null,
    });
  }
});

test("Int64 and UInt64 results must be integers that fit", () => {
  const not = (shown: string, type: string, wants: string) =>
    `TypeError: chdb-bun: row 0 returned ${shown}, but the result type ${type} takes ${wants}`;
  const integer = "an integer number or a bigint";
  const fit = "values that fit in it";
  equal(failure("Int64", 1.5), not("1.5", "Int64", integer));
  equal(failure("Int64", NaN), not("NaN", "Int64", integer));
  equal(failure("Int64", -Infinity), not("-Infinity", "Int64", integer));
  equal(failure("Int64", "1"), not('"1"', "Int64", integer));
  equal(failure("Int64", 2n ** 63n), not("9223372036854775808n", "Int64", fit));
  equal(failure("Int64", -(2n ** 63n) - 1n), not("-9223372036854775809n", "Int64", fit));
  // The number 2 ** 63, which JavaScript prints in its shortest form
  equal(failure("Int64", 2 ** 63), not(String(2 ** 63), "Int64", fit));
  equal(failure("UInt64", -1), not("-1", "UInt64", fit));
  equal(failure("UInt64", -1n), not("-1n", "UInt64", fit));
  equal(failure("UInt64", 2n ** 64n), not("18446744073709551616n", "UInt64", fit));
});

test("results of another JavaScript type fail the call", () => {
  const not = (shown: string, type: string, wants: string) =>
    `TypeError: chdb-bun: row 0 returned ${shown}, but the result type ${type} takes ${wants}`;
  equal(failure("Bool", 1), not("1", "Bool", "true or false"));
  equal(failure("Bool", "true"), not('"true"', "Bool", "true or false"));
  equal(failure("Int32", true), not("true", "Int32", "a number or a bigint"));
  equal(failure("Float64", new Date(0)), not("1970-01-01T00:00:00.000Z", "Float64", "a number or a bigint"));
  equal(failure("String", 5), not("5", "String", "a string or a Uint8Array"));
  equal(failure("String", [97]), not("[object Array]", "String", "a string or a Uint8Array"));
  equal(failure("String", Uint16Array.of(97)), not("[object Uint16Array]", "String", "a string or a Uint8Array"));
  equal(failure("Date", "2024-01-01"), not('"2024-01-01"', "Date", "a valid Date"));
  equal(failure("Date32", 0), not("0", "Date32", "a valid Date"));
  equal(failure("DateTime", new Date(NaN)), not("an invalid Date", "DateTime", "a valid Date"));
  equal(failure("Int64", () => 1), not("a function", "Int64", "an integer number or a bigint"));
  equal(failure("Int64", "x".repeat(50)), not(`"${"x".repeat(40)}…"`, "Int64", "an integer number or a bigint"));
  equal(failure("Int64", Promise.resolve(1)), not(
    "a Promise (a scalar function must return its result, not a Promise)", "Int64",
    "an integer number or a bigint"));
});

test("null and undefined are NULL for a Nullable result type only", () => {
  equal(answer("Nullable(Int64)", [null, 5, undefined]), { values: [0n, 5n, 0n], offsets: null, valid: [0, 1, 0] });
  equal(answer("LowCardinality(Nullable(String))", ["a", null]), { values: [97], offsets: [0, 1, 1], valid: [1, 0] });
  const declare = "takes no null; declare it Nullable to return null";
  equal(answer("Int64", [5, null]), {
    error: `TypeError: chdb-bun: row 1 returned null, but the result type Int64 ${declare}`,
  });
  equal(answer("LowCardinality(String)", [undefined]), {
    error: `TypeError: chdb-bun: row 0 returned undefined, but the result type LowCardinality(String) ${declare}`,
  });
});

test("a batch function returns an array or a typed array of a value per row", () => {
  const values = (returnType: string, results: unknown) => answer(returnType, results, 2);
  equal(values("Float64", Float64Array.of(1, 2)), { values: [1, 2], offsets: null, valid: null });
  equal(values("Int64", BigInt64Array.of(1n, 2n)), { values: [1n, 2n], offsets: null, valid: null });
  for (const [results, shown] of [[[1], "1"], [[1, 2, 3], "3"], [new Float64Array(0), "0"]] as [unknown, string][]) {
    equal(values("Float64", results), {
      error: `RangeError: chdb-bun: batchFunction returned ${shown} values for 2 rows`,
    });
  }
  const notArrays: [unknown, string][] = [
    [5, "5"], ["ab", '"ab"'], [undefined, "undefined"], [{ length: 2, 0: 1, 1: 2 }, "[object Object]"],
    [new DataView(new ArrayBuffer(16)), "[object DataView]"],
    [Promise.resolve([1, 2]), "a Promise (a scalar function must return its result, not a Promise)"],
  ];
  for (const [results, shown] of notArrays) {
    equal(values("Float64", results), {
      error: `TypeError: chdb-bun: batchFunction returned ${shown}, not an array`,
    });
  }
});

test("what a function throws becomes the message of the call", () => {
  class OwnError extends Error {
    constructor(message: string) {
      super(message);
      this.name = "OwnError";
    }
  }
  const thrown: [unknown, string][] = [
    [new Error("zero is not allowed"), "zero is not allowed"],
    [new TypeError("bad"), "TypeError: bad"],
    [new Error(""), "Error"],
    [new OwnError("own"), "OwnError: own"],
    ["plain", "plain"],
    [null, "null"],
    [{ toString: () => { throw new Error("unprintable"); } }, "[object Object]"],
  ];
  for (const [error, message] of thrown) {
    const { glue, functions } = setup();
    functions.register(definition({ rowFunction: () => { throw error; } }), "");
    glue.calls.push(call(1, 1));
    run(functions);
    equal(glue.answers, [{ error: message }]);
  }
});

test("a scalar function cannot use chDB while its query runs", () => {
  const { glue, functions } = setup();
  const attempts = [
    () => functions.query("SELECT 1", "CSV", "", () => "direct"),
    () => functions.register(definition({ name: "inner" }), ""),
    () => functions.drop("f"),
    () => functions.checkNotServing("clean up a session"),
  ];
  const caught: string[] = [];
  functions.register(definition({
    returnType: "String",
    rowFunction: () => {
      for (const attempt of attempts) {
        try {
          attempt();
          caught.push("no error");
        } catch (error) {
          caught.push(String(error));
        }
      }
      return "done";
    },
  }), "");
  glue.calls.push(call(1, 1));
  run(functions);
  equal(caught, [
    "Error: chdb-bun: a scalar function cannot run a query",
    "Error: chdb-bun: a scalar function cannot register a scalar function",
    "Error: chdb-bun: a scalar function cannot drop a scalar function",
    "Error: chdb-bun: a scalar function cannot clean up a session",
  ]);
  equal([glue.created.length, glue.started.length], [1, 1]);
  // Uncaught, the refusal fails the call. The query is over afterwards.
  functions.register(definition({ name: "g", rowFunction: () => run(functions) }), "");
  glue.calls.push(call(2, 1));
  run(functions);
  equal(glue.answers[1], { error: "chdb-bun: a scalar function cannot run a query" });
});

test("a query ends also when serving it breaks off", () => {
  const { glue, functions } = setup();
  functions.register(definition(), "");
  glue.NextCall = () => {
    throw new Error("the glue failed");
  };
  throws(() => run(functions), Error, "the glue failed");
  equal(glue.finished, 1);
  // The thread is not serving any more.
  functions.register(definition({ name: "g" }), "");
});

test("a cancelled call gets no answer, a call of an unknown function fails", () => {
  const { glue, functions } = setup();
  let calls = 0;
  functions.register(definition({ rowFunction: () => ++calls }), "");
  glue.calls.push({ ...call(1, 1), cancelled: true }, call(99, 1), call(1, 1));
  run(functions);
  equal(calls, 1);
  equal(glue.answers, [
    { error: "chdb-bun: the scalar function was not registered" },
    { values: [1n], offsets: null, valid: null },
  ]);
});
