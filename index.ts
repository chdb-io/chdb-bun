import { CString, dlopen, FFIType, type Pointer } from "bun:ffi";
import { rmdirSync, mkdtempSync } from 'fs';
import { resolve } from "path";
import { isMainThread } from "worker_threads";
import { ScalarFunctions, type ScalarFunctionDefinition } from "./udf";

const path = process.platform === "win32" ? "chdb_bun.dll" : "chdb_bun.so";

const { symbols: chdb } = dlopen(path, {
  Query: {
    args: [FFIType.cstring, FFIType.cstring],
    returns: FFIType.cstring,
  },
  QuerySession: {
    args: [FFIType.cstring, FFIType.cstring, FFIType.cstring],
    returns: FFIType.cstring,
  },
  CloseSession: {
    args: [FFIType.cstring],
    returns: FFIType.void,
  },
  Shutdown: {
    args: [],
    returns: FFIType.void,
  },
});

// The glue's scalar function exports, which udf.ts uses. They are not part of
// the exported chdb.
const { symbols: glue } = dlopen(path, {
  NewOwner: {
    args: [],
    returns: FFIType.i32,
  },
  CreateScalarFunction: {
    args: [
      FFIType.i32,
      FFIType.i32,
      FFIType.ptr,
      FFIType.ptr,
      FFIType.ptr,
      FFIType.i32,
      FFIType.ptr,
      FFIType.u32,
      FFIType.ptr,
    ],
    returns: FFIType.ptr,
  },
  DropScalarFunction: {
    args: [FFIType.ptr],
    returns: FFIType.ptr,
  },
  TakeDroppedFunctions: {
    args: [FFIType.i32, FFIType.ptr, FFIType.i32],
    returns: FFIType.i32,
  },
  StartQuery: {
    args: [FFIType.i32, FFIType.ptr, FFIType.ptr, FFIType.ptr],
    returns: FFIType.i32,
  },
  NextCall: {
    args: [FFIType.ptr],
    returns: FFIType.i32,
  },
  CopyArguments: {
    args: [FFIType.ptr, FFIType.ptr],
    returns: FFIType.i32,
  },
  ReturnResult: {
    args: [FFIType.ptr, FFIType.ptr, FFIType.ptr],
    returns: FFIType.void,
  },
  FailCall: {
    args: [FFIType.ptr],
    returns: FFIType.void,
  },
  FinishQuery: {
    args: [],
    returns: FFIType.ptr,
  },
  FreeString: {
    args: [FFIType.ptr],
    returns: FFIType.void,
  },
});

// libchdb must not be left running when the process exits: its own exit-time
// teardown of an open engine can crash. "exit" listeners run synchronously
// before Bun exits, also on process.exit(). Only the main thread stops the
// engine: a Worker runs its own "exit" listeners when it ends, and
// chdb_shutdown() is final for the whole process.
if (isMainThread) {
  process.on("exit", () => chdb.Shutdown());
}

const cString = (s: string) => Buffer.from(s + "\0");

// A string the glue allocated, freed once read.
function takeString(pointer: Pointer | null): string | null {
  if (pointer === null) return null;
  const s = new CString(pointer).toString();
  glue.FreeString(pointer);
  return s;
}

const scalarFunctions = new ScalarFunctions({
  NewOwner: () => glue.NewOwner(),
  CreateScalarFunction: (owner, id, path, name, types, argc, returnType, flags, kinds) =>
    takeString(
      glue.CreateScalarFunction(
        owner,
        id,
        cString(path),
        cString(name),
        Buffer.from(types),
        argc,
        cString(returnType),
        flags,
        kinds,
      ),
    ),
  DropScalarFunction: (name) => takeString(glue.DropScalarFunction(cString(name))),
  TakeDroppedFunctions: (owner, ids) => glue.TakeDroppedFunctions(owner, ids, ids.length),
  StartQuery: (owner, query, format, path) =>
    glue.StartQuery(owner, cString(query), cString(format), cString(path)),
  NextCall: (header) => glue.NextCall(header),
  CopyArguments: (dest, layout) => glue.CopyArguments(dest, layout),
  ReturnResult: (values, offsets, valid) => glue.ReturnResult(values, offsets, valid),
  FailCall: (message) => glue.FailCall(cString(message)),
  FinishQuery: () => takeString(glue.FinishQuery()),
});

// Standalone exported query function
export function query(query: string, format: string = "CSV") {
  if (!query) {
    return "";
  }
  return scalarFunctions.query(query, format, "", () =>
    chdb.Query(Buffer.from(query + "\0"), Buffer.from(format + "\0"))
  );
}

/**
 * Registers a scalar function written in JavaScript, callable from SQL by
 * every query of the process until dropScalarFunction(). Only queries made
 * on this thread can call it.
 */
export function registerScalarFunction(definition: ScalarFunctionDefinition) {
  scalarFunctions.register(definition, "");
}

/** Drops a function registered with registerScalarFunction(). */
export function dropScalarFunction(name: string) {
  scalarFunctions.drop(name);
}

// Session class with path handling
class Session {
  path: string;
  isTemp: boolean;

  query(query: string, format: string = "CSV") {
    if (!query) return "";
    return scalarFunctions.query(query, format, this.path, () =>
      chdb.QuerySession(
        Buffer.from(query + "\0"),
        Buffer.from(format + "\0"),
        Buffer.from(this.path + "\0")
      )
    );
  }

  /**
   * registerScalarFunction(), connecting to this session's path if no
   * connection is open: scalar functions are process-wide.
   */
  registerScalarFunction(definition: ScalarFunctionDefinition) {
    scalarFunctions.register(definition, this.path);
  }

  /** dropScalarFunction(): scalar functions are process-wide. */
  dropScalarFunction(name: string) {
    scalarFunctions.drop(name);
  }

  // The path is made absolute, so the session keeps its directory if the
  // working directory changes.
  constructor(path: string = "") {
    if (path === "") {
      // Create a temporary directory
      this.path = resolve(mkdtempSync("tmp-"));
      this.isTemp = true;
    } else {
      this.path = resolve(path);
      this.isTemp = false;
    }
  }

  // Cleanup method to delete the temporary directory
  cleanup() {
    scalarFunctions.checkNotServing("clean up a session");
    // Close the session's connection before removing its data directory
    chdb.CloseSession(Buffer.from(this.path + "\0"));
    rmdirSync(this.path, { recursive: true });
  }
}

export type { ScalarFunctionDefinition };
export { chdb, Session };
