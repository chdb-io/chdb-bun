#define _GNU_SOURCE // dladdr() and RTLD_NOLOAD on glibc
#include "chdb.h"
#include "chdb_bun.h"
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#else
#include <dlfcn.h>
#endif
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define MAX_PATH_LENGTH 4096

// libchdb binds one storage path per process and is meant to boot once. The
// deprecated query_stable() booted and tore the engine down on every call, and
// before chdb-core v26.11.0-rc.2 the second such call in a process failed
// ("EventNotifier is initialized twice"). So keep one connection open and
// reuse it while the path stays the same. Switching between the in-memory
// default (Query) and a session path (QuerySession), or between two session
// paths, closes it and binds the new path.
static pthread_mutex_t conn_mutex = PTHREAD_MUTEX_INITIALIZER;
static chdb_connection *conn = NULL;
static char *conn_path = NULL; // NULL: the in-memory default
// Set once a connection was opened, until Shutdown() stops the engine.
static int engine_started = 0;

static void pin_glue(void);

static int same_path(const char *a, const char *b) {
  if (a == NULL || b == NULL) {
    return a == b;
  }
  return strcmp(a, b) == 0;
}

// Caller holds conn_mutex.
static void close_conn_locked(void) {
  if (conn != NULL) {
    chdb_close_conn(conn);
    conn = NULL;
  }
  free(conn_path);
  conn_path = NULL;
}

// Caller holds conn_mutex. path is NULL for the in-memory default.
static chdb_connection *acquire_conn_locked(const char *path) {
  char dataPath[MAX_PATH_LENGTH];
  char *args[3] = {"clickhouse", NULL, NULL};
  int argc = 1;

  if (conn != NULL && same_path(conn_path, path)) {
    return conn;
  }
  close_conn_locked();

  if (path != NULL) {
    snprintf(dataPath, sizeof(dataPath), "--path=%s", path);
    args[argc++] = dataPath;
  }

#ifdef _WIN32
  // The engine's threads keep libchdb.dll loaded: once Deno unloaded the glue,
  // nothing could close this connection any more.
  pin_glue();
#endif

  // Leave the deadly signals to the JavaScript runtime. chdb_connect() would
  // replace the runtime's handlers of SIGSEGV, SIGBUS, SIGILL, SIGFPE, SIGABRT
  // and SIGTRAP with chDB's, and JavaScriptCore relies on its own, e.g. to
  // stop a Worker that runs compiled code: terminating such a Worker then
  // killed the process with SIGSEGV.
  chdb_set_signal_handlers_enabled(0);
  chdb_connection *c = chdb_connect(argc, args);
  if (c == NULL || *c == NULL) {
    fprintf(stderr, "chdb-bun: failed to connect%s%s\n",
            path ? " to path " : "", path ? path : "");
    return NULL;
  }
  conn = c;
  conn_path = path ? strdup(path) : NULL;
  engine_started = 1;
  return conn;
}

// Scalar functions written in JavaScript.
//
// chDB calls a scalar function once per batch of rows, on its own threads and
// several at once, but JavaScript can only run on the thread that registered
// the function, and that thread is blocked in the query: every query here is
// a synchronous call. So a thread that has registered functions runs its
// queries with StartQuery(), which runs the query on a helper thread while
// the calling thread loops in NextCall(). Each call of a function from an
// engine thread queues itself and waits; NextCall() hands it to the
// JavaScript thread, which copies the arguments out (CopyArguments()),
// computes, and answers (ReturnResult() or FailCall()), which builds the
// Arrow result and wakes the engine thread. NextCall() returns 0 once the
// query is done, and FinishQuery() returns its result.
//
// A call is only queued on the query that holds conn_mutex, which serializes
// every query here, and only if the thread that registered the function
// started that query: that thread is then in NextCall() or computing a call,
// and answers it. A call anywhere else, from another thread's query or from
// engine work outside a query, fails at once rather than wait for a thread
// that does not listen. Neither the JavaScript thread nor the functions it
// calls may use chDB meanwhile, which would wait for conn_mutex: the exports
// refuse that, and udf.ts reports it as an error. If the JavaScript thread
// goes away during the query, its pending and later calls fail instead
// (end_thread(), Shutdown()).
//
// Lock order: conn_mutex, then udf_mutex. Nothing waits while holding
// udf_mutex except on its condition variables, and nothing calls into chDB
// while holding it.

// The types a scalar function takes and returns, numbered as in udf.ts.
enum {
  KIND_BOOL = 1,
  KIND_INT8,
  KIND_UINT8,
  KIND_INT16,
  KIND_UINT16,
  KIND_INT32,
  KIND_UINT32,
  KIND_INT64,
  KIND_UINT64,
  KIND_FLOAT32,
  KIND_FLOAT64,
  KIND_STRING,
  KIND_FIXED_STRING,
  KIND_DATE,     // Date and Date32
  KIND_DATETIME, // DateTime and DateTime64
};

// The Arrow format chDB passes a numeric argument in, and its width.
static const struct {
  const char *format;
  int width;
} numeric_arguments[] = {
    [KIND_INT8] = {"c", 1},
    [KIND_INT16] = {"s", 2},   [KIND_UINT16] = {"S", 2},
    [KIND_INT32] = {"i", 4},   [KIND_UINT32] = {"I", 4},
    [KIND_INT64] = {"l", 8},   [KIND_UINT64] = {"L", 8},
    [KIND_FLOAT32] = {"f", 4}, [KIND_FLOAT64] = {"g", 8},
};

// The Arrow C Data Interface, as its specification defines it.
#ifndef ARROW_C_DATA_INTERFACE
#define ARROW_C_DATA_INTERFACE

#define ARROW_FLAG_DICTIONARY_ORDERED 1
#define ARROW_FLAG_NULLABLE 2
#define ARROW_FLAG_MAP_KEYS_SORTED 4

struct ArrowSchema {
  // Array type description
  const char *format;
  const char *name;
  const char *metadata;
  int64_t flags;
  int64_t n_children;
  struct ArrowSchema **children;
  struct ArrowSchema *dictionary;

  // Release callback
  void (*release)(struct ArrowSchema *);
  // Opaque producer-specific data
  void *private_data;
};

struct ArrowArray {
  // Array data description
  int64_t length;
  int64_t null_count;
  int64_t offset;
  int64_t n_buffers;
  int64_t n_children;
  const void **buffers;
  struct ArrowArray **children;
  struct ArrowArray *dictionary;

  // Release callback
  void (*release)(struct ArrowArray *);
  // Opaque producer-specific data
  void *private_data;
};

#endif // ARROW_C_DATA_INTERFACE

// What chDB keeps as a registered function's user_data.
typedef struct scalar_function {
  int32_t owner; // NewOwner() of the JavaScript realm that registered it
  int32_t id;    // its key in that realm's table of functions
  int32_t argc;
  char *name;
  int32_t kinds[]; // the result's kind, then one per argument
} scalar_function;

// One call of a scalar function: a batch of rows.
typedef struct function_call {
  struct function_call *next;
  const scalar_function *function;
  const struct ArrowSchema *argument_schema;
  const struct ArrowArray *arguments;
  struct ArrowSchema *result_schema;
  struct ArrowArray *result;
  char *error;
  size_t error_size;
  // The engine thread holds one reference; the queue or the JavaScript thread
  // that took the call holds the other. The engine thread returns as soon as
  // done is set, and the Arrow structs and the error buffer above are only
  // valid until then, so they are only used under udf_mutex while done is 0.
  int refs;
  int done;
  int status;
  pthread_cond_t completed;
} function_call;

// A query StartQuery() runs on a helper thread while the JavaScript thread
// that started it serves the calls of its functions.
typedef struct served_query {
  struct served_query *next; // in served_queries
  int32_t owner;
  char *query;
  char *format;
  char *path; // NULL for the in-memory default
  pthread_t thread;
  function_call *head, *tail; // calls waiting for the JavaScript thread
  function_call *current;     // the call the JavaScript thread has taken
  char *output;               // what run_query() returned
  int done;
  const char *stopped; // why no more calls are taken, or NULL
  int abandoned;       // the JavaScript thread is gone; whoever sees done frees it
  pthread_cond_t wake; // a call is queued or the query is done
} served_query;

// A function chDB destroyed, until the realm that registered it forgets it.
typedef struct dropped_function {
  struct dropped_function *next;
  int32_t owner;
  int32_t id;
} dropped_function;

static pthread_mutex_t udf_mutex = PTHREAD_MUTEX_INITIALIZER;
// The query that holds conn_mutex, if StartQuery() started it.
static served_query *active_query = NULL;
// Every query StartQuery() started that has not been freed.
static served_query *served_queries = NULL;
static dropped_function *dropped_functions = NULL;
// Set by Shutdown(): every later call fails.
static int stopping = 0;
static int32_t last_owner = 0;
// The query a thread runs with StartQuery().
static pthread_key_t query_key;
static int query_key_created = 0;
static pthread_once_t query_key_once = PTHREAD_ONCE_INIT;

static const char no_answer[] = "chdb-bun: the scalar function returned no result";

// Keeps what fits of message, ending with a whole UTF-8 character: the engine
// puts it in the query's error.
static void set_error(char *error, size_t error_size, const char *message) {
  if (error == NULL || error_size == 0) {
    return;
  }
  snprintf(error, error_size, "%s", message);
  const size_t end = strlen(error);
  if (end == 0 || message[end] == '\0') {
    return;
  }
  // The last character starts at its first byte that is not 10xxxxxx.
  size_t start = end - 1;
  while (start > 0 && ((unsigned char)error[start] & 0xc0) == 0x80) {
    start--;
  }
  const unsigned char lead = (unsigned char)error[start];
  const size_t length = lead >= 0xf0   ? 4
                        : lead >= 0xe0 ? 3
                        : lead >= 0xc0 ? 2
                                       : 1;
  if (start + length > end) {
    error[start] = '\0';
  }
}

// Caller holds udf_mutex. A failed call's message is already in call->error.
static void complete_call_locked(function_call *call, int status) {
  call->status = status;
  call->done = 1;
  pthread_cond_signal(&call->completed);
}

// Caller holds udf_mutex.
static void fail_call_locked(function_call *call, const char *message) {
  if (!call->done) {
    set_error(call->error, call->error_size, message);
    complete_call_locked(call, 1);
  }
}

// Caller holds udf_mutex.
static void release_call_locked(function_call *call) {
  if (--call->refs == 0) {
    pthread_cond_destroy(&call->completed);
    free(call);
  }
}

// Caller holds udf_mutex. Lets go of the call the JavaScript thread took,
// failing it with reason unless it was answered.
static void drop_current_locked(served_query *q, const char *reason) {
  function_call *call = q->current;
  if (call != NULL) {
    q->current = NULL;
    fail_call_locked(call, reason);
    release_call_locked(call);
  }
}

// Caller holds udf_mutex. Fails the queued calls, the one the JavaScript
// thread took and every later one. The JavaScript thread keeps its reference
// to the call it took: it may still be computing it.
static void stop_serving_locked(served_query *q, const char *reason) {
  q->stopped = reason;
  if (q->current != NULL) {
    fail_call_locked(q->current, reason);
  }
  while (q->head != NULL) {
    function_call *call = q->head;
    q->head = call->next;
    fail_call_locked(call, reason);
    release_call_locked(call);
  }
  q->tail = NULL;
}

// Caller holds udf_mutex.
static void unlink_query_locked(served_query *q) {
  for (served_query **p = &served_queries; *p != NULL; p = &(*p)->next) {
    if (*p == q) {
      *p = q->next;
      return;
    }
  }
}

static void free_query(served_query *q) {
  pthread_cond_destroy(&q->wake);
  free(q->query);
  free(q->format);
  free(q->path);
  free(q->output);
  free(q);
}

// Caller holds udf_mutex. The JavaScript thread that started q will not come
// back for it: fail its calls and let whoever sees it done free it.
static void abandon_locked(served_query *q, const char *reason) {
  stop_serving_locked(q, reason);
  drop_current_locked(q, reason);
  q->abandoned = 1;
  pthread_detach(q->thread);
  if (q->done) {
    unlink_query_locked(q);
    free_query(q);
  }
}

// Runs when a thread ends with a query of its own: a Worker that was
// terminated, or that exited, while it served calls.
static void end_thread(void *q) {
  if (q == NULL) {
    // winpthreads calls it too for a thread that set the key back to NULL.
    return;
  }
  pthread_mutex_lock(&udf_mutex);
  abandon_locked(q, "chdb-bun: the JavaScript thread that ran the query ended");
  pthread_mutex_unlock(&udf_mutex);
}

static void create_query_key(void) {
  query_key_created = pthread_key_create(&query_key, end_thread) == 0;
}

static served_query *current_query(void) {
  pthread_once(&query_key_once, create_query_key);
  return query_key_created ? pthread_getspecific(query_key) : NULL;
}

static void set_current_query(served_query *q) {
  pthread_setspecific(query_key, q);
}

static void set_active_query(served_query *q) {
  pthread_mutex_lock(&udf_mutex);
  active_query = q;
  pthread_mutex_unlock(&udf_mutex);
}

// Fails every call of a scalar function from now on, so that no query and no
// engine thread waits for JavaScript while the engine stops. The calling
// thread's own query, when the process exits from inside a scalar function, is
// abandoned: the thread does not return to it.
static void stop_scalar_functions(void) {
  served_query *mine = current_query();
  pthread_mutex_lock(&udf_mutex);
  stopping = 1;
  for (served_query *q = served_queries; q != NULL; q = q->next) {
    stop_serving_locked(q, "chdb-bun: chDB is shutting down");
  }
  if (mine != NULL) {
    set_current_query(NULL);
    abandon_locked(mine, "chdb-bun: chDB is shutting down");
  }
  pthread_mutex_unlock(&udf_mutex);
}

// Run a query on the connection for path. Returns a NUL-terminated copy of the
// result (chdb_result_buffer is not NUL-terminated), or NULL on error after
// printing the error to stderr. serving is the query StartQuery() runs this
// for, whose thread serves the calls of its scalar functions meanwhile.
static char *run_query(const char *path, const char *query, const char *format,
                       served_query *serving) {
  char *output = NULL;

  if (current_query() != NULL) {
    fprintf(stderr, "chdb-bun: a scalar function cannot run a query\n");
    return NULL;
  }
  pthread_mutex_lock(&conn_mutex);
  chdb_connection *c = acquire_conn_locked(path);
  if (c == NULL) {
    pthread_mutex_unlock(&conn_mutex);
    return NULL;
  }

  // Until the query ends, the calls of the functions of serving's thread are
  // queued for it.
  if (serving != NULL) {
    set_active_query(serving);
  }
  // The result is read and destroyed under the lock too, so the connection
  // cannot be closed while a result derived from it is alive.
  chdb_result *result =
      chdb_query_n(*c, query, strlen(query), format, strlen(format));
  if (serving != NULL) {
    set_active_query(NULL);
  }
  if (result != NULL) {
    const char *error = chdb_result_error(result);
    if (error != NULL) {
      fprintf(stderr, "%s\n", error);
    } else {
      const char *buf = chdb_result_buffer(result);
      size_t len = chdb_result_length(result);
      output = (char *)malloc(len + 1);
      if (output != NULL) {
        if (len > 0) {
          memcpy(output, buf, len);
        }
        output[len] = '\0';
      }
    }
    chdb_destroy_query_result(result);
  }
  pthread_mutex_unlock(&conn_mutex);
  return output;
}

// Query function without session
char *Query(const char *query, const char *format) {
  return run_query(NULL, query, format, NULL);
}

// QuerySession function will save the session to the path
// queries with same path will use the same session
char *QuerySession(const char *query, const char *format, const char *path) {
  return run_query(path, query, format, NULL);
}

// Close the connection if it is bound to path, so the directory can be removed
void CloseSession(const char *path) {
  if (current_query() != NULL) {
    fprintf(stderr, "chdb-bun: a scalar function cannot close a session\n");
    return;
  }
  pthread_mutex_lock(&conn_mutex);
  if (conn != NULL && same_path(conn_path, path)) {
    close_conn_locked();
  }
  pthread_mutex_unlock(&conn_mutex);
}

// Close the open connection, if any. The next query opens a new one. mod.ts
// calls this on an uncaught error, before Deno unloads the library.
void CloseConnection(void) {
  if (current_query() != NULL) {
    fprintf(stderr, "chdb-bun: a scalar function cannot close the connection\n");
    return;
  }
  pthread_mutex_lock(&conn_mutex);
  close_conn_locked();
  pthread_mutex_unlock(&conn_mutex);
}

// Close the open connection and stop the engine. index.ts and mod.ts call this
// on the main thread when the process exits. chdb.h requires a host to close
// every connection and call chdb_shutdown() before its own exit-time teardown:
// libchdb's atexit teardown of an engine still open at exit runs among C++
// static destructors and can crash while MergeTree background work runs. Stop
// the engine also when no connection is open any more (Session.cleanup(),
// CloseConnection()): chdb_shutdown() also stops the threads a closed engine
// leaves running, such as the global thread pool and jemalloc's background
// threads, before the runtime unloads the library. Skip it if no connection
// was ever opened. Queries fail afterwards, and so do scalar function calls,
// first those a running query waits for.
void Shutdown(void) {
  stop_scalar_functions();
  pthread_mutex_lock(&conn_mutex);
  close_conn_locked();
  if (engine_started) {
    engine_started = 0;
    // Reports its own failure on stderr.
    (void)chdb_shutdown();
  }
  pthread_mutex_unlock(&conn_mutex);
}

// chdb_create_scalar_function() and chdb_drop_scalar_function() are new in
// chdb-core v26.11.2-rc.3. They are looked up when first needed, so that the
// glue still loads and runs queries with an older libchdb. The lookup is in
// the libchdb the glue is linked to, however the runtime loaded the glue.
typedef chdb_result *(*create_scalar_function_fn)(
    chdb_connection, const char *, const chdb_scalar_function_options *);
typedef chdb_result *(*drop_scalar_function_fn)(chdb_connection, const char *);
static create_scalar_function_fn create_scalar_function = NULL;
static drop_scalar_function_fn drop_scalar_function = NULL;
static pthread_once_t scalar_function_abi_once = PTHREAD_ONCE_INIT;

#ifdef _WIN32
static void resolve_scalar_function_abi(void) {
  // The name the glue imports it by
  HMODULE libchdb = GetModuleHandleW(L"libchdb.dll");
  if (libchdb == NULL) {
    return;
  }
  create_scalar_function = (create_scalar_function_fn)(void *)GetProcAddress(
      libchdb, "chdb_create_scalar_function");
  drop_scalar_function = (drop_scalar_function_fn)(void *)GetProcAddress(
      libchdb, "chdb_drop_scalar_function");
}
#else
static void resolve_scalar_function_abi(void) {
  Dl_info info;
  if (dladdr((void *)chdb_connect, &info) == 0 || info.dli_fname == NULL) {
    return;
  }
  void *libchdb = dlopen(info.dli_fname, RTLD_LAZY | RTLD_NOLOAD);
  if (libchdb == NULL) {
    return;
  }
  create_scalar_function = (create_scalar_function_fn)dlsym(
      libchdb, "chdb_create_scalar_function");
  drop_scalar_function =
      (drop_scalar_function_fn)dlsym(libchdb, "chdb_drop_scalar_function");
  // The glue's own dependency on libchdb keeps it loaded.
  dlclose(libchdb);
}
#endif

// Keeps the glue loaded for good once it gives chDB or a thread a pointer into
// its own code: a registered function's callbacks, a query's helper thread and
// the destructor of query_key. Deno unloads a library when the Worker that
// opened it ends, and the glue's dependency on libchdb then goes too.
#ifdef _WIN32
static void pin_glue_once(void) {
  HMODULE glue;
  (void)GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS |
                               GET_MODULE_HANDLE_EX_FLAG_PIN,
                           (LPCWSTR)(void *)pin_glue_once, &glue);
}
#else
static void pin_glue_once(void) {
  Dl_info info;
  if (dladdr((void *)pin_glue_once, &info) != 0 && info.dli_fname != NULL) {
    // The handle stays open.
    (void)dlopen(info.dli_fname, RTLD_LAZY | RTLD_NOLOAD | RTLD_NODELETE);
  }
}
#endif

static pthread_once_t pin_glue_once_flag = PTHREAD_ONCE_INIT;

static void pin_glue(void) { pthread_once(&pin_glue_once_flag, pin_glue_once); }

static int has_scalar_function_abi(void) {
  pthread_once(&scalar_function_abi_once, resolve_scalar_function_abi);
  return create_scalar_function != NULL && drop_scalar_function != NULL;
}

static char *missing_scalar_function_abi(void) {
  char message[256];
  snprintf(message, sizeof(message),
           "chdb-bun: this libchdb (%s) lacks the scalar function ABI (needs "
           "v26.11.2-rc.3 or later)",
           chdb_version());
  return strdup(message);
}

#define ALIGN8(n) (((n) + 7) & ~(int64_t)7)

static int bit(const void *bits, int64_t i) {
  return (((const uint8_t *)bits)[i >> 3] >> (i & 7)) & 1;
}

// Rounds toward negative infinity, as a Date before 1970 needs.
static int64_t floor_div(int64_t a, int64_t b) {
  int64_t q = a / b;
  return a % b != 0 && a < 0 ? q - 1 : q;
}

static double to_milliseconds(int64_t ticks, char unit) {
  switch (unit) {
  case 's':
    return (double)ticks * 1000;
  case 'm':
    return (double)ticks;
  case 'u':
    return (double)floor_div(ticks, 1000);
  default: // 'n'
    return (double)floor_div(ticks, 1000000);
  }
}

// Caller holds udf_mutex and the call is not done. Works out where
// CopyArguments() puts the arguments of call and, given dest, puts them there.
// Per argument, layout gets four numbers: the byte offsets of its values, of
// its NULL flags (one byte per row, 0 for NULL; -1 if no row is NULL) and of
// its string offsets (rows + 1 int32 values from 0; -1 unless a String), and a
// FixedString's width. The values are one byte per Bool and UInt8, other
// numbers as Arrow has them, the bytes of String and FixedString values, and
// dates and times as double milliseconds since the epoch. Every part starts at a multiple of 8.
// Returns the total size, or -1 after writing the error for an argument in a
// form the declared type does not explain.
static int64_t lay_out_arguments(function_call *call, double *layout,
                                 uint8_t *dest) {
  const struct ArrowSchema *schema = call->argument_schema;
  const struct ArrowArray *arguments = call->arguments;
  const scalar_function *function = call->function;
  const int64_t rows = arguments->length;
  int64_t size = 0;

  if (strcmp(schema->format, "+s") != 0 ||
      schema->n_children != function->argc ||
      arguments->n_children != function->argc || rows < 0) {
    set_error(call->error, call->error_size,
              "chdb-bun: chDB passed the arguments in an unexpected form");
    return -1;
  }
  for (int32_t i = 0; i < function->argc; i++) {
    const char *format = schema->children[i]->format;
    const struct ArrowArray *column = arguments->children[i];
    const int kind = function->kinds[i + 1];
    // The column's index of the first row
    const int64_t first = arguments->offset + column->offset;
    const uint8_t *data = NULL;
    const int32_t *string_offsets = NULL;
    // width: the bytes of a value copied as it is (numbers, FixedString)
    int64_t values_size = 0, width = 0, fixed_width = 0;
    char unit = 0;
    int bits = 0;
    int ok = column->length >= arguments->offset + rows &&
             column->n_buffers == (kind == KIND_STRING ? 3 : 2) &&
             column->buffers != NULL &&
             (rows == 0 || column->buffers[1] != NULL);
    if (ok) {
      data = column->buffers[1];
    }

    switch (kind) {
    case KIND_BOOL:
    case KIND_UINT8:
      // A Bool is stored as a UInt8, and chDB passes an argument of either
      // type for a parameter of the other as it is: as Arrow bits for a Bool,
      // bytes for a UInt8.
      bits = strcmp(format, "b") == 0;
      ok = ok && (bits || strcmp(format, "C") == 0);
      values_size = rows;
      break;
    case KIND_STRING:
      ok = ok && (strcmp(format, "u") == 0 || strcmp(format, "z") == 0);
      if (ok && rows > 0) {
        string_offsets = (const int32_t *)data;
        values_size = string_offsets[first + rows] - string_offsets[first];
        ok = values_size >= 0 &&
             (values_size == 0 || column->buffers[2] != NULL);
      }
      break;
    case KIND_FIXED_STRING:
      ok = ok && strncmp(format, "w:", 2) == 0 &&
           (fixed_width = strtoll(format + 2, NULL, 10)) > 0;
      width = fixed_width;
      values_size = width * rows;
      break;
    case KIND_DATE:
      ok = ok && strcmp(format, "tdD") == 0;
      values_size = 8 * rows;
      break;
    case KIND_DATETIME:
      // ts plus s, m, u or n, a colon and the time zone
      ok = ok && strncmp(format, "ts", 2) == 0 && format[2] != '\0' &&
           strchr("smun", format[2]) != NULL && format[3] == ':';
      unit = ok ? format[2] : 0;
      values_size = 8 * rows;
      break;
    default:
      ok = ok && kind >= KIND_INT8 && kind <= KIND_FLOAT64 &&
           numeric_arguments[kind].format != NULL &&
           strcmp(format, numeric_arguments[kind].format) == 0;
      width = ok ? numeric_arguments[kind].width : 0;
      values_size = width * rows;
    }
    if (!ok) {
      char message[256];
      snprintf(message, sizeof(message),
               "chdb-bun: chDB passed argument %d in Arrow format '%s', which "
               "its declared type does not explain",
               (int)i + 1, format);
      set_error(call->error, call->error_size, message);
      return -1;
    }

    int64_t nulls_at = -1, offsets_at = -1;
    if (column->null_count != 0 && column->buffers[0] != NULL) {
      nulls_at = size;
      size = ALIGN8(size + rows);
    }
    if (kind == KIND_STRING) {
      offsets_at = size;
      size = ALIGN8(size + 4 * (rows + 1));
    }
    const int64_t values_at = size;
    size = ALIGN8(size + values_size);
    if (layout != NULL) {
      layout[4 * i] = (double)values_at;
      layout[4 * i + 1] = (double)nulls_at;
      layout[4 * i + 2] = (double)offsets_at;
      layout[4 * i + 3] = (double)fixed_width;
    }
    if (dest == NULL) {
      continue;
    }

    if (nulls_at >= 0) {
      for (int64_t r = 0; r < rows; r++) {
        dest[nulls_at + r] = bit(column->buffers[0], first + r);
      }
    }
    switch (kind) {
    case KIND_BOOL:
    case KIND_UINT8:
      for (int64_t r = 0; r < rows; r++) {
        const uint8_t value = bits ? bit(data, first + r) : data[first + r];
        dest[values_at + r] = kind == KIND_BOOL ? value != 0 : value;
      }
      break;
    case KIND_STRING: {
      int32_t *offsets = (int32_t *)(dest + offsets_at);
      offsets[0] = 0;
      for (int64_t r = 1; r <= rows; r++) {
        offsets[r] = string_offsets[first + r] - string_offsets[first];
      }
      if (values_size > 0) {
        memcpy(dest + values_at,
               (const uint8_t *)column->buffers[2] + string_offsets[first],
               values_size);
      }
      break;
    }
    case KIND_DATE: {
      double *out = (double *)(dest + values_at);
      for (int64_t r = 0; r < rows; r++) {
        out[r] = ((const int32_t *)data)[first + r] * 86400000.0;
      }
      break;
    }
    case KIND_DATETIME: {
      double *out = (double *)(dest + values_at);
      for (int64_t r = 0; r < rows; r++) {
        out[r] = to_milliseconds(((const int64_t *)data)[first + r], unit);
      }
      break;
    }
    default: // numbers and FixedString: the values themselves
      if (values_size > 0) {
        memcpy(dest + values_at, data + first * width, values_size);
      }
    }
  }
  return size;
}

static void release_result_schema(struct ArrowSchema *schema) {
  schema->release = NULL;
}

static void release_result_array(struct ArrowArray *array) {
  free(array->private_data);
  array->release = NULL;
}

// Caller holds udf_mutex and the call is not done. Builds the result of call
// from what the JavaScript function computed, in an Arrow type chDB converts
// to the declared type, failing on a value that does not fit: Bool from one
// byte per row, Int64 and UInt64 from 64-bit integers, String and FixedString
// from bytes and rows + 1 int32 offsets, dates and times from double
// milliseconds as timestamp[ms], and the other numbers from doubles. valid
// holds a byte per row, 0 for NULL, or is NULL when no row is NULL. Returns 0,
// or -1 when out of memory.
static int build_result(function_call *call, const void *values,
                        const int32_t *offsets, const uint8_t *valid) {
  const int64_t rows = call->arguments->length;
  const char *format;
  int64_t values_size;
  int64_t null_count = 0;

  switch (call->function->kinds[0]) {
  case KIND_BOOL:
    format = "b";
    values_size = (rows + 7) / 8;
    break;
  case KIND_INT64:
    format = "l";
    values_size = 8 * rows;
    break;
  case KIND_UINT64:
    format = "L";
    values_size = 8 * rows;
    break;
  case KIND_STRING:
  case KIND_FIXED_STRING:
    format = "z";
    values_size = offsets[rows];
    break;
  case KIND_DATE:
  case KIND_DATETIME:
    format = "tsm:UTC";
    values_size = 8 * rows;
    break;
  default:
    format = "g";
    values_size = 8 * rows;
  }
  if (valid != NULL) {
    for (int64_t r = 0; r < rows; r++) {
      null_count += valid[r] == 0;
    }
  }

  // One block: the buffer pointers, the validity bitmap, the offsets and the
  // values.
  const int64_t offsets_size = format[0] == 'z' ? 4 * (rows + 1) : 0;
  const int64_t bitmap_at = ALIGN8((int64_t)(3 * sizeof(void *)));
  const int64_t offsets_at = ALIGN8(bitmap_at + (null_count ? (rows + 7) / 8 : 0));
  const int64_t values_at = ALIGN8(offsets_at + offsets_size);
  uint8_t *block = calloc(1, values_at + values_size);
  if (block == NULL) {
    return -1;
  }
  const void **buffers = (const void **)block;
  uint8_t *out = block + values_at;

  if (null_count > 0) {
    for (int64_t r = 0; r < rows; r++) {
      block[bitmap_at + (r >> 3)] |= (valid[r] != 0) << (r & 7);
    }
    buffers[0] = block + bitmap_at;
  }
  switch (call->function->kinds[0]) {
  case KIND_BOOL:
    for (int64_t r = 0; r < rows; r++) {
      out[r >> 3] |= (((const uint8_t *)values)[r] != 0) << (r & 7);
    }
    break;
  case KIND_DATE:
  case KIND_DATETIME:
    for (int64_t r = 0; r < rows; r++) {
      ((int64_t *)out)[r] = (int64_t)((const double *)values)[r];
    }
    break;
  default:
    if (values_size > 0) {
      memcpy(out, values, values_size);
    }
  }
  if (offsets_size > 0) {
    memcpy(block + offsets_at, offsets, offsets_size);
    buffers[1] = block + offsets_at;
    buffers[2] = out;
  } else {
    buffers[1] = out;
  }

  struct ArrowArray *array = call->result;
  array->length = rows;
  array->null_count = null_count;
  array->offset = 0;
  array->n_buffers = offsets_size > 0 ? 3 : 2;
  array->n_children = 0;
  array->buffers = buffers;
  array->children = NULL;
  array->dictionary = NULL;
  array->release = release_result_array;
  array->private_data = block;

  struct ArrowSchema *schema = call->result_schema;
  schema->format = format;
  schema->name = "";
  schema->metadata = NULL;
  schema->flags = ARROW_FLAG_NULLABLE;
  schema->n_children = 0;
  schema->children = NULL;
  schema->dictionary = NULL;
  schema->release = release_result_schema;
  schema->private_data = NULL;
  return 0;
}

// chdb_scalar_function_callback of every function registered here.
static int call_scalar_function(void *user_data,
                                chdb_arrow_schema argument_schema,
                                chdb_arrow_array arguments,
                                chdb_arrow_schema result_schema,
                                chdb_arrow_array result, char *error,
                                size_t error_size) {
  const scalar_function *function = user_data;
  function_call *call = calloc(1, sizeof(*call));
  if (call == NULL) {
    set_error(error, error_size, "chdb-bun: out of memory");
    return 1;
  }
  call->function = function;
  call->argument_schema = (const struct ArrowSchema *)argument_schema;
  call->arguments = (const struct ArrowArray *)arguments;
  call->result_schema = (struct ArrowSchema *)result_schema;
  call->result = (struct ArrowArray *)result;
  call->error = error;
  call->error_size = error_size;
  call->refs = 2;
  pthread_cond_init(&call->completed, NULL);

  pthread_mutex_lock(&udf_mutex);
  served_query *q = active_query;
  const int owned = q != NULL && q->owner == function->owner;
  if (stopping || !owned || q->stopped != NULL) {
    if (stopping) {
      set_error(error, error_size, "chdb-bun: chDB is shutting down");
    } else if (owned) {
      set_error(error, error_size, q->stopped);
    } else if (error != NULL && error_size > 0) {
      snprintf(error, error_size,
               "chdb-bun: scalar function '%s' only runs in queries that "
               "query() and Session.query() make on the JavaScript thread "
               "that registered it",
               function->name);
    }
    pthread_mutex_unlock(&udf_mutex);
    pthread_cond_destroy(&call->completed);
    free(call);
    return 1;
  }
  if (q->tail != NULL) {
    q->tail->next = call;
  } else {
    q->head = call;
  }
  q->tail = call;
  pthread_cond_signal(&q->wake);
  while (!call->done) {
    pthread_cond_wait(&call->completed, &udf_mutex);
  }
  const int status = call->status;
  release_call_locked(call);
  pthread_mutex_unlock(&udf_mutex);
  return status;
}

// chDB calls this once the function is dropped and nothing uses it any more,
// on any thread. The realm that registered the function forgets it at its next
// TakeDroppedFunctions().
static void destroy_scalar_function(void *user_data) {
  scalar_function *function = user_data;
  // Without memory the realm keeps its entry, which only costs that memory.
  dropped_function *dropped = malloc(sizeof(*dropped));
  if (dropped != NULL) {
    dropped->owner = function->owner;
    dropped->id = function->id;
    pthread_mutex_lock(&udf_mutex);
    dropped->next = dropped_functions;
    dropped_functions = dropped;
    pthread_mutex_unlock(&udf_mutex);
  }
  free(function->name);
  free(function);
}

// Returns a token for a JavaScript realm, the main thread or a Worker: it owns
// the functions it registers and serves their calls in its queries.
int32_t NewOwner(void) {
  pthread_mutex_lock(&udf_mutex);
  const int32_t owner = ++last_owner;
  pthread_mutex_unlock(&udf_mutex);
  return owner;
}

// Registers name as a scalar function that the function id of owner computes.
// types holds argc ClickHouse type names, each NUL-terminated, back to back;
// kinds the result's kind and then the arguments'. The function is
// process-wide, so any connection will do: the open one, or else the one for
// path ("" for the in-memory default). Returns NULL, or an error message for
// FreeString().
char *CreateScalarFunction(int32_t owner, int32_t id, const char *path,
                           const char *name, const char *types, int32_t argc,
                           const char *return_type, uint32_t flags,
                           const int32_t *kinds) {
  if (!has_scalar_function_abi()) {
    return missing_scalar_function_abi();
  }
  if (current_query() != NULL) {
    return strdup("chdb-bun: a scalar function cannot register functions");
  }
  pin_glue();
  scalar_function *function =
      malloc(sizeof(*function) + (argc + 1) * sizeof(int32_t));
  const char **argument_types =
      argc > 0 ? malloc(argc * sizeof(*argument_types)) : NULL;
  char *function_name = strdup(name);
  if (function == NULL || (argc > 0 && argument_types == NULL) ||
      function_name == NULL) {
    free(function);
    free(argument_types);
    free(function_name);
    return strdup("chdb-bun: out of memory");
  }
  function->owner = owner;
  function->id = id;
  function->argc = argc;
  function->name = function_name;
  memcpy(function->kinds, kinds, (argc + 1) * sizeof(int32_t));
  for (int32_t i = 0; i < argc; i++) {
    argument_types[i] = types;
    types += strlen(types) + 1;
  }

  chdb_scalar_function_options options;
  memset(&options, 0, sizeof(options));
  options.struct_size = sizeof(options);
  options.argument_types = argument_types;
  options.argument_count = argc;
  options.return_type = return_type;
  options.flags = flags;
  options.callback = call_scalar_function;
  options.user_data = function;
  options.destroy = destroy_scalar_function;

  char *error = NULL;
  int failed = 1;
  pthread_mutex_lock(&conn_mutex);
  // Any connection will do: the function is process-wide.
  chdb_connection *c =
      conn != NULL ? conn : acquire_conn_locked(path[0] != '\0' ? path : NULL);
  if (c == NULL) {
    error = strdup("chdb-bun: failed to connect");
  } else {
    chdb_result *result = create_scalar_function(*c, name, &options);
    if (result == NULL) {
      // Whether chDB took the function is unknown, so keep its state.
      failed = 0;
      error = strdup("chdb-bun: chdb_create_scalar_function() returned no result");
    } else {
      const char *message = chdb_result_error(result);
      failed = message != NULL;
      error = failed ? strdup(message) : NULL;
      chdb_destroy_query_result(result);
    }
  }
  pthread_mutex_unlock(&conn_mutex);
  free(argument_types);
  // A failed registration leaves the state with us.
  if (failed) {
    free(function->name);
    free(function);
  }
  return error;
}

// Drops a function registered with CreateScalarFunction(). chDB destroys it at
// once, or when the last query or table using it lets go of it, and
// TakeDroppedFunctions() then reports it. Returns NULL, or an error message for
// FreeString().
char *DropScalarFunction(const char *name) {
  if (!has_scalar_function_abi()) {
    return missing_scalar_function_abi();
  }
  if (current_query() != NULL) {
    return strdup("chdb-bun: a scalar function cannot drop functions");
  }
  // Needs no connection: functions outlive them.
  chdb_result *result = drop_scalar_function(NULL, name);
  if (result == NULL) {
    return strdup("chdb-bun: chdb_drop_scalar_function() returned no result");
  }
  const char *message = chdb_result_error(result);
  char *error = message != NULL ? strdup(message) : NULL;
  chdb_destroy_query_result(result);
  return error;
}

// Moves the ids of owner's functions that chDB destroyed into ids, up to
// capacity of them. Returns how many.
int32_t TakeDroppedFunctions(int32_t owner, int32_t *ids, int32_t capacity) {
  int32_t count = 0;
  pthread_mutex_lock(&udf_mutex);
  dropped_function **p = &dropped_functions;
  while (*p != NULL && count < capacity) {
    dropped_function *dropped = *p;
    if (dropped->owner == owner) {
      ids[count++] = dropped->id;
      *p = dropped->next;
      free(dropped);
    } else {
      p = &dropped->next;
    }
  }
  pthread_mutex_unlock(&udf_mutex);
  return count;
}

// The stack of a query's helper thread. The engine parses and plans the query
// on it: give it the 8 MiB a main thread usually has, also where threads get
// less by default (512 KiB on macOS).
#define QUERY_STACK_SIZE (8 << 20)

static void *served_query_thread(void *arg) {
  served_query *q = arg;
  char *output = run_query(q->path, q->query, q->format, q);
  pthread_mutex_lock(&udf_mutex);
  q->output = output;
  q->done = 1;
  pthread_cond_signal(&q->wake);
  const int abandoned = q->abandoned;
  if (abandoned) {
    unlink_query_locked(q);
  }
  pthread_mutex_unlock(&udf_mutex);
  if (abandoned) {
    free_query(q);
  }
  return NULL;
}

// Runs query on a helper thread for owner, whose thread then calls NextCall()
// until it returns 0, and FinishQuery(). Returns 0, or -1 after printing why
// the query could not start.
int32_t StartQuery(int32_t owner, const char *query, const char *format,
                   const char *path) {
  if (current_query() != NULL) {
    fprintf(stderr, "chdb-bun: a scalar function cannot run a query\n");
    return -1;
  }
  pin_glue();
  served_query *q = calloc(1, sizeof(*q));
  if (q != NULL) {
    q->owner = owner;
    q->query = strdup(query);
    q->format = strdup(format);
    q->path = path[0] != '\0' ? strdup(path) : NULL;
  }
  if (!query_key_created || q == NULL || q->query == NULL ||
      q->format == NULL || (path[0] != '\0' && q->path == NULL)) {
    if (q != NULL) {
      free(q->query);
      free(q->format);
      free(q->path);
      free(q);
    }
    fprintf(stderr, "chdb-bun: cannot start the query\n");
    return -1;
  }
  pthread_cond_init(&q->wake, NULL);
  pthread_mutex_lock(&udf_mutex);
  q->next = served_queries;
  served_queries = q;
  pthread_mutex_unlock(&udf_mutex);
  set_current_query(q);

  pthread_attr_t attr;
  pthread_attr_init(&attr);
  pthread_attr_setstacksize(&attr, QUERY_STACK_SIZE);
  const int failed = pthread_create(&q->thread, &attr, served_query_thread, q);
  pthread_attr_destroy(&attr);
  if (failed) {
    set_current_query(NULL);
    pthread_mutex_lock(&udf_mutex);
    unlink_query_locked(q);
    pthread_mutex_unlock(&udf_mutex);
    free_query(q);
    fprintf(stderr, "chdb-bun: cannot start a thread for the query\n");
    return -1;
  }
  return 0;
}

// Waits for a call of one of the owner's functions or for the end of the query.
// For a call, writes the function's id, the number of rows and the size
// CopyArguments() needs into header, and returns 1: the caller answers with
// ReturnResult() or FailCall(). Returns 0 once the query is done.
int32_t NextCall(double *header) {
  served_query *q = current_query();
  if (q == NULL) {
    return -1;
  }
  pthread_mutex_lock(&udf_mutex);
  drop_current_locked(q, no_answer);
  for (;;) {
    while (q->head == NULL && !q->done) {
      pthread_cond_wait(&q->wake, &udf_mutex);
    }
    function_call *call = q->head;
    if (call == NULL) {
      pthread_mutex_unlock(&udf_mutex);
      return 0;
    }
    q->head = call->next;
    if (q->head == NULL) {
      q->tail = NULL;
    }
    const int64_t size = lay_out_arguments(call, NULL, NULL);
    if (size >= 0) {
      q->current = call;
      header[0] = call->function->id;
      header[1] = (double)call->arguments->length;
      header[2] = (double)size;
      pthread_mutex_unlock(&udf_mutex);
      return 1;
    }
    complete_call_locked(call, 1);
    release_call_locked(call);
  }
}

// Copies the arguments of the call NextCall() returned into dest, and where
// they are into layout (see lay_out_arguments()). Returns 0, or 1 if the call
// failed meanwhile and needs no answer.
int32_t CopyArguments(uint8_t *dest, double *layout) {
  served_query *q = current_query();
  int32_t status = -1;
  if (q == NULL) {
    return status;
  }
  pthread_mutex_lock(&udf_mutex);
  if (q->current != NULL && !q->current->done) {
    lay_out_arguments(q->current, layout, dest);
    status = 0;
  } else if (q->current != NULL) {
    // Failed meanwhile (Shutdown()): no one waits for the answer.
    drop_current_locked(q, no_answer);
    status = 1;
  }
  pthread_mutex_unlock(&udf_mutex);
  return status;
}

// Answers the call with what the JavaScript function computed, laid out as
// build_result() describes.
void ReturnResult(const void *values, const int32_t *offsets,
                  const uint8_t *valid) {
  served_query *q = current_query();
  if (q == NULL) {
    return;
  }
  pthread_mutex_lock(&udf_mutex);
  function_call *call = q->current;
  if (call != NULL && !call->done) {
    if (build_result(call, values, offsets, valid) == 0) {
      complete_call_locked(call, 0);
    } else {
      fail_call_locked(call, "chdb-bun: out of memory");
    }
  }
  drop_current_locked(q, no_answer);
  pthread_mutex_unlock(&udf_mutex);
}

// Fails the call: message becomes the query's error.
void FailCall(const char *message) {
  served_query *q = current_query();
  if (q == NULL) {
    return;
  }
  pthread_mutex_lock(&udf_mutex);
  drop_current_locked(q, message != NULL ? message : no_answer);
  pthread_mutex_unlock(&udf_mutex);
}

// Ends the calling thread's query and returns its result as Query() does, for
// FreeString().
char *FinishQuery(void) {
  served_query *q = current_query();
  if (q == NULL) {
    return NULL;
  }
  // Normally the query is done. If NextCall() has not returned 0, the query's
  // calls fail from now on, so that it ends.
  pthread_mutex_lock(&udf_mutex);
  stop_serving_locked(
      q, "chdb-bun: the JavaScript thread stopped serving scalar functions");
  drop_current_locked(q, no_answer);
  pthread_mutex_unlock(&udf_mutex);
  pthread_join(q->thread, NULL);

  pthread_mutex_lock(&udf_mutex);
  unlink_query_locked(q);
  pthread_mutex_unlock(&udf_mutex);
  set_current_query(NULL);
  char *output = q->output;
  q->output = NULL;
  free_query(q);
  return output;
}

// Frees a string returned by CreateScalarFunction(), DropScalarFunction() or
// FinishQuery().
void FreeString(char *s) { free(s); }
