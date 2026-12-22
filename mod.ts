import { resolve } from "node:path";
import { isMainThread } from "node:worker_threads";
import { ScalarFunctions, type ScalarFunctionDefinition } from "./udf.ts";

const path = Deno.build.os === "windows" ? "chdb_bun.dll" : "chdb_bun.so";

const { symbols: chdb } = Deno.dlopen(path, {
  Query: {
    parameters: ["buffer", "buffer"],
    result: "buffer",
  },
  QuerySession: {
    parameters: ["buffer", "buffer", "buffer"],
    result: "buffer",
  },
  CloseSession: {
    parameters: ["buffer"],
    result: "void",
  },
  CloseConnection: {
    parameters: [],
    result: "void",
  },
  Shutdown: {
    parameters: [],
    result: "void",
  },
});

// The glue's scalar function exports, which udf.ts uses. They are not part of
// the exported chdb.
const { symbols: glue } = Deno.dlopen(path, {
  NewOwner: {
    parameters: [],
    result: "i32",
  },
  CreateScalarFunction: {
    parameters: [
      "i32",
      "i32",
      "buffer",
      "buffer",
      "buffer",
      "i32",
      "buffer",
      "u32",
      "buffer",
    ],
    result: "pointer",
  },
  DropScalarFunction: {
    parameters: ["buffer"],
    result: "pointer",
  },
  TakeDroppedFunctions: {
    parameters: ["i32", "buffer", "i32"],
    result: "i32",
  },
  StartQuery: {
    parameters: ["i32", "buffer", "buffer", "buffer"],
    result: "i32",
  },
  NextCall: {
    parameters: ["buffer"],
    result: "i32",
  },
  CopyArguments: {
    parameters: ["buffer", "buffer"],
    result: "i32",
  },
  ReturnResult: {
    parameters: ["buffer", "buffer", "buffer"],
    result: "void",
  },
  FailCall: {
    parameters: ["buffer"],
    result: "void",
  },
  FinishQuery: {
    parameters: [],
    result: "pointer",
  },
  FreeString: {
    parameters: ["pointer"],
    result: "void",
  },
});

// Only the main thread stops the engine: a Worker dispatches "unload" when it
// calls Deno.exit(), and chdb_shutdown() is final for the whole process.
// node:worker_threads reports a Web Worker as the main thread, so also rule
// out WorkerGlobalScope.
const onMainThread = isMainThread && !("WorkerGlobalScope" in globalThis);

if (onMainThread) {
  // libchdb must not be left running when the process exits: its own
  // exit-time teardown of an open engine can crash. Deno dispatches "unload"
  // before it exits, also on Deno.exit().
  globalThis.addEventListener("unload", () => chdb.Shutdown());

  // On an uncaught error or unhandled rejection Deno exits without "unload"
  // and unloads the library with the engine still open, which hangs or
  // crashes while MergeTree merges run. Close the connection first. Do not
  // stop the engine for good: a later listener can handle the error and keep
  // the program running, and its next query then opens a new connection to a
  // fresh engine. What the closed connection kept only in memory is lost; a
  // session's tables on disk are not. Waiting for the later listeners first is
  // not possible: when no listener handles the event, Deno exits before any
  // deferred callback (microtask or timer) runs.
  const closeOnError = (event: Event) => {
    if (!event.defaultPrevented) chdb.CloseConnection();
  };
  globalThis.addEventListener("error", closeOnError);
  globalThis.addEventListener("unhandledrejection", closeOnError);
}

const enc = new TextEncoder();
const cString = (s: string) => enc.encode(s + "\0");

// A string the glue allocated, freed once read.
function takeString(pointer: Deno.PointerValue): string | null {
  if (pointer === null) return null;
  const s = Deno.UnsafePointerView.getCString(pointer);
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
        enc.encode(types),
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
  const output = scalarFunctions.query(query, format, "", () => {
    const result = chdb.Query(
      enc.encode(query + "\0"),
      enc.encode(format + "\0"),
    );
    if (result == null) {
      return "";
    }
    return new Deno.UnsafePointerView(result).getCString();
  });
  return output ?? "";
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
    const output = scalarFunctions.query(query, format, this.path, () => {
      const result = chdb.QuerySession(
        enc.encode(query + "\0"),
        enc.encode(format + "\0"),
        enc.encode(this.path + "\0"),
      );
      if (result == null) {
        return "";
      }
      return new Deno.UnsafePointerView(result).getCString();
    });
    return output ?? "";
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
      this.path = Deno.makeTempDirSync();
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
    chdb.CloseSession(enc.encode(this.path + "\0"));
    Deno.removeSync(this.path, { recursive: true });
  }
}

export type { ScalarFunctionDefinition };
export { chdb, Session };
