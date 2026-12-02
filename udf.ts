// Scalar functions written in JavaScript, for index.ts (Bun) and mod.ts
// (Deno), which pass in their bindings of the glue's functions; so this file
// uses neither runtime's API. lib/chdb_bun.c explains how the engine's calls
// reach the JavaScript thread.

/** A scalar function for registerScalarFunction(). */
export interface ScalarFunctionDefinition {
  /** The SQL name, case-sensitive. No built-in or other function may have it. */
  name: string;
  /**
   * The ClickHouse types of the arguments, e.g. `["Int64", "String"]`. An
   * argument of another type is accepted if it converts without loss, e.g.
   * an Int32 for an Int64, and arrives converted.
   */
  parameterTypes: readonly string[];
  /** The ClickHouse type of the result, e.g. `"Nullable(String)"`. */
  returnType: string;
  /** Computes one row from its arguments. Give this or batchFunction. */
  rowFunction?: (...args: any[]) => unknown;
  /**
   * Computes a batch of rows: `columns[i][r]` is argument i of row r. Returns
   * `rowCount` values.
   */
  batchFunction?: (columns: unknown[][], rowCount: number) => unknown[];
  /**
   * The function can return different results for the same arguments, like
   * rand(), so chDB must not compute a call with constant arguments only once.
   */
  volatile?: boolean;
  /**
   * Pass rows with NULL arguments to the function, as null. Otherwise such a
   * row yields NULL without a call.
   */
  specialHandling?: boolean;
  /** Pass String and FixedString arguments as Uint8Array, not as string. */
  binaryStrings?: boolean;
}

/** The glue's scalar function exports, as index.ts and mod.ts bind them. */
export interface ScalarFunctionGlue {
  NewOwner(): number;
  /** Returns null, or the error. */
  CreateScalarFunction(
    owner: number,
    id: number,
    path: string,
    name: string,
    types: string,
    argc: number,
    returnType: string,
    flags: number,
    kinds: Int32Array,
  ): string | null;
  /** Returns null, or the error. */
  DropScalarFunction(name: string): string | null;
  /** Fills ids, up to its length, and returns how many it filled. */
  TakeDroppedFunctions(owner: number, ids: Int32Array): number;
  StartQuery(owner: number, query: string, format: string, path: string): number;
  NextCall(header: Float64Array): number;
  CopyArguments(dest: Uint8Array, layout: Float64Array): number;
  ReturnResult(
    values: Uint8Array | Float64Array | BigInt64Array | BigUint64Array,
    offsets: Int32Array | null,
    valid: Uint8Array | null,
  ): void;
  FailCall(message: string): void;
  /** Returns the query's output, or null if it failed. */
  FinishQuery(): string | null;
}

// The kinds of types in lib/chdb_bun.c.
const BOOL = 1;
const INT8 = 2;
const UINT8 = 3;
const INT16 = 4;
const UINT16 = 5;
const INT32 = 6;
const UINT32 = 7;
const INT64 = 8;
const UINT64 = 9;
const FLOAT32 = 10;
const FLOAT64 = 11;
const STRING = 12;
const FIXED_STRING = 13;
const DATE = 14;
const DATETIME = 15;

const TYPES = new Map([
  ["Bool", BOOL],
  ["Int8", INT8],
  ["UInt8", UINT8],
  ["Int16", INT16],
  ["UInt16", UINT16],
  ["Int32", INT32],
  ["UInt32", UINT32],
  ["Int64", INT64],
  ["UInt64", UINT64],
  ["Float32", FLOAT32],
  ["Float64", FLOAT64],
  ["String", STRING],
  ["Date", DATE],
  ["Date32", DATE],
  ["DateTime", DATETIME],
  ["DateTime64", DATETIME],
]);
// FixedString(N), DateTime(timezone) and DateTime64(precision[, timezone])
const PARAMETRIC_TYPES = new Map([
  ["FixedString", FIXED_STRING],
  ["DateTime", DATETIME],
  ["DateTime64", DATETIME],
]);
const SUPPORTED_TYPES =
  "Bool, Int8 to Int64, UInt8 to UInt64, Float32, Float64, String, " +
  "FixedString(N), Date, Date32, DateTime or DateTime64, which may be " +
  "Nullable or LowCardinality";

// chdb_scalar_function_flag
const VOLATILE = 1;
const SPECIAL_NULL_HANDLING = 2;
const BINARY_STRINGS = 4;

type NumberArray = new (
  buffer: ArrayBuffer,
  byteOffset: number,
  length: number,
) => ArrayLike<number | bigint>;

const NUMBER_ARRAYS = new Map<number, NumberArray>([
  [INT8, Int8Array],
  [UINT8, Uint8Array],
  [INT16, Int16Array],
  [UINT16, Uint16Array],
  [INT32, Int32Array],
  [UINT32, Uint32Array],
  [INT64, BigInt64Array],
  [UINT64, BigUint64Array],
  [FLOAT32, Float32Array],
  [FLOAT64, Float64Array],
]);

const encoder = new TextEncoder();
const decoder = new TextDecoder();
// chDB checks a String argument for valid UTF-8, but not a FixedString one.
const strictDecoder = new TextDecoder("utf-8", { fatal: true });

// The kind of a ClickHouse type, and whether it is Nullable. LowCardinality
// means its base type here, as it does to chDB.
function parseType(type: unknown, what: string) {
  if (typeof type === "string" && !type.includes("\0")) {
    let base = type.trim();
    let nullable = false;
    let wrapper;
    while ((wrapper = /^(Nullable|LowCardinality)\s*\((.*)\)$/s.exec(base))) {
      nullable ||= wrapper[1] === "Nullable";
      base = wrapper[2].trim();
    }
    const m = /^(\w+)\s*(?:\((.*)\))?$/s.exec(base);
    const kind = m && (m[2] === undefined ? TYPES : PARAMETRIC_TYPES).get(m[1]);
    if (kind) {
      return { kind, nullable };
    }
  }
  throw new TypeError(
    `chdb-bun: ${what} is ${describe(type)}; scalar functions support ` +
      SUPPORTED_TYPES,
  );
}

function describe(value: unknown): string {
  switch (typeof value) {
    case "string":
      return JSON.stringify(value.length > 40 ? value.slice(0, 40) + "…" : value);
    case "bigint":
      return `${value}n`;
    case "function":
      return "a function";
    case "object":
      if (value === null) {
        return "null";
      }
      if (value instanceof Date) {
        return Number.isNaN(value.getTime()) ? "an invalid Date" : value.toISOString();
      }
      if (typeof (value as { then?: unknown }).then === "function") {
        return "a Promise (a scalar function must return its result, not a Promise)";
      }
      return Object.prototype.toString.call(value);
  }
  return String(value);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    const message = error.message || error.name;
    return error.name === "Error" ? message : `${error.name}: ${message}`;
  }
  try {
    return String(error);
  } catch {
    return describe(error);
  }
}

interface Registration {
  name: string;
  returnType: string;
  resultKind: number;
  nullable: boolean;
  argumentKinds: number[];
  binaryStrings: boolean;
  rowFunction?: (...args: any[]) => unknown;
  batchFunction?: (columns: unknown[][], rowCount: number) => unknown[];
  // Where CopyArguments() put each argument: four numbers per argument
  layout: Float64Array;
}

// The arguments of a call, one array of values per argument. layout is
// described at lay_out_arguments() in lib/chdb_bun.c.
function readArguments(fn: Registration, bytes: Uint8Array, rows: number) {
  const buffer = bytes.buffer as ArrayBuffer;
  const layout = fn.layout;
  return fn.argumentKinds.map((kind, i) => {
    const at = layout[4 * i];
    const nullsAt = layout[4 * i + 1];
    const valid = nullsAt < 0 ? null : new Uint8Array(buffer, nullsAt, rows);
    const read = reader(fn, kind, buffer, at, layout[4 * i + 2], layout[4 * i + 3], rows, i);
    const column: unknown[] = new Array(rows);
    for (let r = 0; r < rows; r++) {
      column[r] = valid !== null && valid[r] === 0 ? null : read(r);
    }
    return column;
  });
}

function reader(
  fn: Registration,
  kind: number,
  buffer: ArrayBuffer,
  at: number,
  offsetsAt: number,
  width: number,
  rows: number,
  argument: number,
): (row: number) => unknown {
  switch (kind) {
    case BOOL: {
      const values = new Uint8Array(buffer, at, rows);
      return (r) => values[r] !== 0;
    }
    case STRING: {
      const offsets = new Int32Array(buffer, offsetsAt, rows + 1);
      const bytes = new Uint8Array(buffer, at, offsets[rows]);
      return fn.binaryStrings
        ? (r) => bytes.slice(offsets[r], offsets[r + 1])
        : (r) => decoder.decode(bytes.subarray(offsets[r], offsets[r + 1]));
    }
    case FIXED_STRING: {
      const bytes = new Uint8Array(buffer, at, rows * width);
      if (fn.binaryStrings) {
        return (r) => bytes.slice(r * width, (r + 1) * width);
      }
      return (r) => {
        try {
          return strictDecoder.decode(bytes.subarray(r * width, (r + 1) * width));
        } catch {
          throw new TypeError(
            `chdb-bun: argument ${argument + 1} holds a FixedString that is ` +
              "not valid UTF-8; set binaryStrings to receive it as a Uint8Array",
          );
        }
      };
    }
    case DATE:
    case DATETIME: {
      const milliseconds = new Float64Array(buffer, at, rows);
      return (r) => new Date(milliseconds[r]);
    }
  }
  const values = new (NUMBER_ARRAYS.get(kind)!)(buffer, at, rows);
  return (r) => values[r];
}

function compute(fn: Registration, columns: unknown[][], rows: number) {
  if (fn.rowFunction !== undefined) {
    const rowFunction = fn.rowFunction;
    const results: unknown[] = new Array(rows);
    const args: unknown[] = new Array(columns.length);
    for (let r = 0; r < rows; r++) {
      for (let i = 0; i < columns.length; i++) {
        args[i] = columns[i][r];
      }
      results[r] = rowFunction(...args);
    }
    return results;
  }
  const results: unknown = fn.batchFunction!(columns, rows);
  if (
    !Array.isArray(results) &&
    !(ArrayBuffer.isView(results) && !(results instanceof DataView))
  ) {
    throw new TypeError(
      `chdb-bun: batchFunction returned ${describe(results)}, not an array`,
    );
  }
  const values = results as ArrayLike<unknown>;
  if (values.length !== rows) {
    throw new RangeError(
      `chdb-bun: batchFunction returned ${values.length} values for ${rows} rows`,
    );
  }
  return values;
}

// Answers the call with values, in the form build_result() in lib/chdb_bun.c
// reads.
function returnResult(
  glue: ScalarFunctionGlue,
  fn: Registration,
  values: ArrayLike<unknown>,
  rows: number,
) {
  let valid: Uint8Array | null = null;
  const fail = (r: number, value: unknown, expected: string): never => {
    throw new TypeError(
      `chdb-bun: row ${r} returned ${describe(value)}, but the result type ` +
        `${fn.returnType} takes ${expected}`,
    );
  };
  // Marks row r NULL.
  const setNull = (r: number, value: unknown) => {
    if (!fn.nullable) {
      fail(r, value, "no null; declare it Nullable to return null");
    }
    valid ??= new Uint8Array(rows).fill(1);
    valid[r] = 0;
  };

  switch (fn.resultKind) {
    case BOOL: {
      const out = new Uint8Array(rows);
      for (let r = 0; r < rows; r++) {
        const value = values[r];
        if (value == null) {
          setNull(r, value);
        } else if (typeof value === "boolean") {
          out[r] = value ? 1 : 0;
        } else {
          fail(r, value, "true or false");
        }
      }
      glue.ReturnResult(out, null, valid);
      return;
    }
    case INT64:
    case UINT64: {
      const signed = fn.resultKind === INT64;
      const out = signed ? new BigInt64Array(rows) : new BigUint64Array(rows);
      for (let r = 0; r < rows; r++) {
        const value = values[r];
        if (value == null) {
          setNull(r, value);
          continue;
        }
        const n =
          typeof value === "bigint"
            ? value
            : typeof value === "number" && Number.isInteger(value)
              ? BigInt(value)
              : fail(r, value, "an integer number or a bigint");
        if ((signed ? BigInt.asIntN(64, n) : BigInt.asUintN(64, n)) !== n) {
          fail(r, value, "values that fit in it");
        }
        out[r] = n;
      }
      glue.ReturnResult(out, null, valid);
      return;
    }
    case STRING:
    case FIXED_STRING: {
      // A UTF-16 code unit takes at most 3 bytes in UTF-8.
      let size = 0;
      for (let r = 0; r < rows; r++) {
        const value = values[r];
        if (value == null) {
          setNull(r, value);
        } else if (typeof value === "string") {
          size += 3 * value.length;
        } else if (value instanceof Uint8Array) {
          size += value.length;
        } else {
          fail(r, value, "a string or a Uint8Array");
        }
      }
      const bytes = new Uint8Array(size);
      const offsets = new Int32Array(rows + 1);
      let end = 0;
      for (let r = 0; r < rows; r++) {
        const value = values[r];
        if (typeof value === "string") {
          end += encoder.encodeInto(value, bytes.subarray(end)).written;
        } else if (value instanceof Uint8Array) {
          bytes.set(value, end);
          end += value.length;
        }
        if (end > 0x7fffffff) {
          throw new RangeError("chdb-bun: the strings of one batch exceed 2 GiB");
        }
        offsets[r + 1] = end;
      }
      glue.ReturnResult(bytes, offsets, valid);
      return;
    }
    case DATE:
    case DATETIME: {
      const out = new Float64Array(rows);
      for (let r = 0; r < rows; r++) {
        const value = values[r];
        if (value == null) {
          setNull(r, value);
        } else if (value instanceof Date && !Number.isNaN(value.getTime())) {
          out[r] = value.getTime();
        } else {
          fail(r, value, "a valid Date");
        }
      }
      glue.ReturnResult(out, null, valid);
      return;
    }
  }
  // Every other type is a number, which chDB converts.
  const out = new Float64Array(rows);
  for (let r = 0; r < rows; r++) {
    const value = values[r];
    if (value == null) {
      setNull(r, value);
    } else if (typeof value === "number" || typeof value === "bigint") {
      out[r] = Number(value);
    } else {
      fail(r, value, "a number or a bigint");
    }
  }
  glue.ReturnResult(out, null, valid);
}

/** The scalar functions of one JavaScript thread, and its queries' calls of them. */
export class ScalarFunctions {
  private readonly glue: ScalarFunctionGlue;
  private readonly owner: number;
  // This thread's functions by id, until chDB destroys them
  private readonly functions = new Map<number, Registration>();
  private readonly header = new Float64Array(3);
  private readonly dropped = new Int32Array(64);
  private lastId = 0;
  // A query of this thread serves calls; chDB must not be used meanwhile.
  private serving = false;

  constructor(glue: ScalarFunctionGlue) {
    this.glue = glue;
    this.owner = glue.NewOwner();
  }

  /** Throws inside a scalar function, which must not use chDB. */
  checkNotServing(what: string): void {
    if (this.serving) {
      throw new Error(`chdb-bun: a scalar function cannot ${what}`);
    }
  }

  register(definition: ScalarFunctionDefinition, path: string): void {
    this.checkNotServing("register a scalar function");
    const { name, parameterTypes, returnType, rowFunction, batchFunction } =
      definition;
    if (typeof name !== "string" || name === "" || name.includes("\0")) {
      throw new TypeError(`chdb-bun: a scalar function needs a name, not ${describe(name)}`);
    }
    if (!Array.isArray(parameterTypes)) {
      throw new TypeError(
        `chdb-bun: scalar function '${name}' needs parameterTypes, an array of ClickHouse types`,
      );
    }
    if ((typeof rowFunction === "function") === (typeof batchFunction === "function")) {
      throw new TypeError(
        `chdb-bun: scalar function '${name}' needs one of rowFunction and batchFunction`,
      );
    }
    const argumentKinds = parameterTypes.map(
      (type, i) => parseType(type, `parameter ${i + 1} of scalar function '${name}'`).kind,
    );
    const result = parseType(returnType, `the return type of scalar function '${name}'`);
    const flags =
      (definition.volatile ? VOLATILE : 0) |
      (definition.specialHandling ? SPECIAL_NULL_HANDLING : 0) |
      (definition.binaryStrings ? BINARY_STRINGS : 0);

    this.forgetDropped();
    const id = ++this.lastId;
    const error = this.glue.CreateScalarFunction(
      this.owner,
      id,
      path,
      name,
      parameterTypes.map((type) => type + "\0").join(""),
      parameterTypes.length,
      returnType,
      flags,
      Int32Array.of(result.kind, ...argumentKinds),
    );
    if (error !== null) {
      throw new Error(error);
    }
    this.functions.set(id, {
      name,
      returnType,
      resultKind: result.kind,
      nullable: result.nullable,
      argumentKinds,
      binaryStrings: Boolean(definition.binaryStrings),
      rowFunction: typeof rowFunction === "function" ? rowFunction : undefined,
      batchFunction: typeof batchFunction === "function" ? batchFunction : undefined,
      layout: new Float64Array(4 * argumentKinds.length),
    });
  }

  drop(name: string): void {
    this.checkNotServing("drop a scalar function");
    if (typeof name !== "string" || name === "" || name.includes("\0")) {
      throw new TypeError(`chdb-bun: no scalar function is named ${describe(name)}`);
    }
    const error = this.glue.DropScalarFunction(name);
    this.forgetDropped();
    if (error !== null) {
      throw new Error(error);
    }
  }

  /**
   * Runs a query: with direct() if this thread has no scalar functions, else
   * on a helper thread while this one computes the calls of its functions.
   */
  query<T>(query: string, format: string, path: string, direct: () => T): T | string | null {
    this.checkNotServing("run a query");
    if (this.functions.size > 0) {
      this.forgetDropped();
    }
    if (this.functions.size === 0) {
      return direct();
    }
    let output: string | null;
    this.serving = true;
    try {
      if (this.glue.StartQuery(this.owner, query, format, path) === 0) {
        while (this.glue.NextCall(this.header) === 1) {
          this.serve();
        }
      }
    } finally {
      // Also ends a query whose loop broke off: its later calls fail.
      output = this.glue.FinishQuery();
      this.serving = false;
    }
    return output;
  }

  // Computes the call NextCall() returned. Every error fails the call, and so
  // the query, with its message.
  private serve() {
    const fn = this.functions.get(this.header[0]);
    const rows = this.header[1];
    try {
      if (fn === undefined) {
        // Only if chDB kept a function whose registration failed
        throw new Error("chdb-bun: the scalar function was not registered");
      }
      const bytes = new Uint8Array(this.header[2]);
      if (this.glue.CopyArguments(bytes, fn.layout) !== 0) {
        return;
      }
      const values = compute(fn, readArguments(fn, bytes, rows), rows);
      returnResult(this.glue, fn, values, rows);
    } catch (error) {
      this.glue.FailCall(errorMessage(error));
    }
  }

  private forgetDropped() {
    let count;
    do {
      count = this.glue.TakeDroppedFunctions(this.owner, this.dropped);
      for (let i = 0; i < count; i++) {
        this.functions.delete(this.dropped[i]);
      }
    } while (count === this.dropped.length);
  }
}
