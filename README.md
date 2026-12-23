<a href="https://chdb.fly.dev" target="_blank">
  <img src="https://avatars.githubusercontent.com/u/132536224" width=130 />
</a>

[![chDB-bun](https://github.com/chdb-io/chdb-bun/actions/workflows/bun-test.yml/badge.svg)](https://github.com/chdb-io/chdb-bun/actions/workflows/bun-test.yml)

# chdb-bun <img src="https://user-images.githubusercontent.com/1423657/236928733-43e4f74e-5cff-4b3f-8bb7-20df58e10829.png" height=20 />
Experimental [chDB](https://github.com/chdb-io/chdb) FFI bindings for the [bun runtime](https://bun.sh)
### Status

- experimental, unstable, subject to changes
- requires [`libchdb`](https://github.com/chdb-io/chdb-core) on the system
- requires `gcc` or `clang` (on Windows, MinGW-w64's `gcc`)

#### Build binding
```bash
bun run build
bun run example.ts
bun test # libchdb must be on the library path, e.g. LD_LIBRARY_PATH=.
```

##### Windows
x86_64 only, on Windows 10 1607 / Windows Server 2016 or later (Bun itself
needs Windows 10 1809) and a CPU with AVX2. The build needs MinGW-w64's `gcc`
with POSIX threads on the `PATH`, e.g. from [WinLibs](https://winlibs.com) or
[MSYS2](https://www.msys2.org), and puts `chdb_bun.dll` and `libchdb.dll` in
the repository root. A program finds them there if that is its working
directory; otherwise add the directory to the `PATH`.

The build unpacks libchdb with `tar`, which Windows includes since Windows 10
1803 / Windows Server 2019. On an older one, put a `tar` on the `PATH` too.

`bun test` needs a `gcc` that builds for the UCRT, like the one of MSYS2's
default environment, UCRT64: the tests read the errors that the glue prints
through that C runtime.

#### Usage

#### Query(query, *format) (ephemeral)
```javascript
import { query } from 'chdb-bun';

// Query (ephemeral)
var result = query("SELECT version()", "CSV");
console.log(result); // 23.10.1.1
```

#### Session.Query(query, *format)
```javascript
import { Session } from 'chdb-bun';
const sess = new Session('./chdb-bun-tmp');

// Query Session (persistent)
sess.query("CREATE FUNCTION IF NOT EXISTS hello AS () -> 'Hello chDB'", "CSV");
var result = sess.query("SELECT hello()", "CSV");
console.log(result);

// Before cleanup, you can find the database files in `./chdb-bun-tmp`

sess.cleanup(); // cleanup session, this will delete the database
```

#### registerScalarFunction(definition), dropScalarFunction(name)
Call a JavaScript function from SQL as a scalar user-defined function:

```javascript
import { query, registerScalarFunction, dropScalarFunction } from 'chdb-bun';

// Called once per row
registerScalarFunction({
  name: "title_case",
  parameterTypes: ["String"],
  returnType: "String",
  rowFunction: (s) => s.replace(/\b\w/g, (c) => c.toUpperCase()),
});
// Called once per batch of rows: columns[i][r] is argument i of row r
registerScalarFunction({
  name: "weighted",
  parameterTypes: ["Float64", "Float64"],
  returnType: "Float64",
  batchFunction: ([values, weights], rowCount) =>
    values.map((value, r) => value * weights[r]),
});

var result = query(`
  SELECT title_case(name), weighted(price, quantity)
  FROM values('name String, price Float64, quantity Float64',
              ('green tea', 3.5, 2), ('black coffee', 4, 3))`, "CSV");
console.log(result);
// "Green Tea",7
// "Black Coffee",12

dropScalarFunction("title_case");
dropScalarFunction("weighted");
```

A definition has a `name`, the ClickHouse types of its arguments
(`parameterTypes`) and of its result (`returnType`), and exactly one of:

- `rowFunction(...args)`: called once per row with the argument values;
  returns the row's result.
- `batchFunction(columns, rowCount)`: called once per batch of rows, with one
  array of values per argument; returns an array (or typed array) of
  `rowCount` results. It saves a call per row.

and optionally:

- `volatile`: the function can return different results for the same
  arguments, like `rand()`. Without it, chDB may compute a call with constant
  arguments only once, and does compute a call without arguments only once
  per query.
- `specialHandling`: pass rows with a NULL argument to the function, as
  `null`. Without it, such a row yields NULL without calling the function,
  and the result type becomes Nullable when an argument can be NULL.
- `binaryStrings`: pass `String` and `FixedString` arguments as `Uint8Array`,
  for data that is not valid UTF-8. Without it, a `String` argument that is
  not valid UTF-8 fails the query.

`Session` has the same `registerScalarFunction` and `dropScalarFunction`
methods. Registration throws for a type the binding does not map, a name
that is taken (by a built-in function in any case, an aggregate function, a
SQL or executable UDF, or another scalar function) or an incomplete
definition; dropping throws for a name that is not registered.

| ClickHouse type | argument in JavaScript | result from JavaScript |
| --- | --- | --- |
| `Bool` | `boolean` | `boolean` |
| `Int8`, `Int16`, `Int32`, `UInt8`, `UInt16`, `UInt32`, `Float32`, `Float64` | `number` | `number` or `bigint` |
| `Int64`, `UInt64` | `bigint` | `bigint` or an integer `number` |
| `String` | `string`, or `Uint8Array` with `binaryStrings` | `string` (stored as UTF-8) or `Uint8Array` |
| `FixedString(N)` | the N bytes, zero padding included, as a `string`, or `Uint8Array` with `binaryStrings` | `string` or `Uint8Array` of at most N bytes, padded with zero bytes |
| `Date`, `Date32` | `Date` at midnight UTC | `Date`, of which the UTC day counts |
| `DateTime`, `DateTime64` | `Date`; `DateTime64` rounds down to milliseconds | `Date`; truncated to the precision of the type |
| `Nullable(T)` | as `T`, and `null` with `specialHandling` | as `T`, and `null` or `undefined` for NULL |
| `LowCardinality(T)` | as `T` | as `T` |

Other types, such as `Array`, `Tuple`, `Map`, `Decimal` or `UUID`, are
refused at registration. An argument may also have a type that converts to
the declared one without loss, e.g. an `Int32` for an `Int64`, and arrives
converted; a `UInt64` does not convert to `Int64` (cast it with `toInt64`,
also for `numbers()`, which is `UInt64`). chDB converts a result to the
declared type and fails the query for a value that does not fit it, e.g. 300
for `UInt8` or 1.5 for `Int32`. Only a `Nullable` result type takes `null`.
As in ClickHouse, a `Date` or `DateTime` result outside the range of the type
(1970 to 2149, or to 2106) is clamped to it.

A function that throws, or returns a value its result type does not take,
fails the query like any other query error: the error, which carries the
function's message, goes to stderr, and `query()` returns `null` (`""` under
Deno). The function must return its result, not a `Promise`, and must not use
chdb-bun itself: `query()`, `registerScalarFunction()` and the like throw
inside it.

Functions are process-wide, unlike DuckDB's per-connection functions: a
function registered through `query()`'s connection or any `Session` serves
every query of the process, of every path, until `dropScalarFunction()`. It
survives `Session.cleanup()` and closing every connection.

chDB calls a function once per batch of rows, from several of its threads at
once. JavaScript runs only on the thread that registered the function, so a
query on that thread runs on a helper thread while the calling thread computes
the batches one after the other. Once a thread has registered a function, each
of its queries thus starts a thread, which adds a fraction of a millisecond to
it, mostly for the engine to set the thread up. A function runs only in the
queries that `query()` and `Session.query()` make on the thread (main thread
or Worker) that registered it; a call from another thread's query, or from
background work of the engine outside a query, fails with an error. A
function must not wait for another thread that uses chDB, which waits for the
query to end. If the registering thread ends inside a query, for example a
Worker that is terminated or exits, the calls still pending fail. Its
functions stay registered after it ends, and fail when called, until dropped.

Scalar functions need libchdb from chdb-core v26.11.2-rc.3 or later. With an
older libchdb, everything else works, and registering or dropping a function
throws `chdb-bun: this libchdb (26.11.0-rc.2) lacks the scalar function ABI
(needs v26.11.2-rc.3 or later)`, naming the version loaded.

<br>
