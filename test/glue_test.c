// Unit tests of the scalar function code in lib/chdb_bun.c, without the
// engine: test/glue.test.ts compiles this file, which includes the glue to
// reach its internals, and runs it. Each case prints an "ok" or "not ok"
// line; the lines before a "not ok" say which checks failed. The tests play
// chDB's part themselves: they build the Arrow arrays of a call by hand, and
// call the glue's callback from threads of their own.
#include "../lib/chdb_bun.c"

#include <unistd.h>

// The glue's calls into libchdb only have to link: no case reaches them.
const char *chdb_version(void) { return "test"; }
chdb_connection *chdb_connect(int argc, char **argv) {
  (void)argc;
  (void)argv;
  abort();
}
void chdb_close_conn(chdb_connection *c) {
  (void)c;
  abort();
}
chdb_result *chdb_query_n(chdb_connection c, const char *query, size_t query_len,
                          const char *format, size_t format_len) {
  (void)c, (void)query, (void)query_len, (void)format, (void)format_len;
  abort();
}
const char *chdb_result_error(chdb_result *result) {
  (void)result;
  abort();
}
char *chdb_result_buffer(chdb_result *result) {
  (void)result;
  abort();
}
size_t chdb_result_length(chdb_result *result) {
  (void)result;
  abort();
}
void chdb_destroy_query_result(chdb_result *result) {
  (void)result;
  abort();
}
void chdb_set_signal_handlers_enabled(int enabled) {
  (void)enabled;
  abort();
}
chdb_state chdb_shutdown(void) { abort(); }

static int failed_checks;

#define CHECK(condition)                                                       \
  do {                                                                         \
    if (!(condition)) {                                                        \
      printf("# %s:%d: %s\n", __FILE__, __LINE__, #condition);                 \
      failed_checks++;                                                         \
    }                                                                          \
  } while (0)

// One argument column, with the buffers its array points to.
typedef struct {
  struct ArrowSchema schema;
  struct ArrowArray array;
  const void *buffers[3];
} column;

static void make_column(column *c, const char *format, int64_t n_buffers,
                        int64_t length, int64_t offset, int64_t null_count,
                        const void *validity, const void *data,
                        const void *more) {
  memset(c, 0, sizeof(*c));
  c->schema.format = format;
  c->buffers[0] = validity;
  c->buffers[1] = data;
  c->buffers[2] = more;
  c->array.length = length;
  c->array.offset = offset;
  c->array.null_count = null_count;
  c->array.n_buffers = n_buffers;
  c->array.buffers = c->buffers;
}

// The struct array of a call's arguments.
typedef struct {
  struct ArrowSchema schema;
  struct ArrowArray array;
  struct ArrowSchema *schema_children[8];
  struct ArrowArray *array_children[8];
} arguments;

static void make_arguments(arguments *a, int64_t rows, int64_t offset,
                           column *columns, int n) {
  memset(a, 0, sizeof(*a));
  for (int i = 0; i < n; i++) {
    a->schema_children[i] = &columns[i].schema;
    a->array_children[i] = &columns[i].array;
  }
  a->schema.format = "+s";
  a->schema.n_children = n;
  a->schema.children = a->schema_children;
  a->array.length = rows;
  a->array.offset = offset;
  a->array.n_buffers = 1;
  a->array.n_children = n;
  a->array.children = a->array_children;
}

// A function as CreateScalarFunction() makes it: kinds are the result's,
// then the arguments'.
static scalar_function *make_function(int32_t owner, int32_t id,
                                      const char *name, int argc,
                                      const int32_t *kinds) {
  scalar_function *function =
      malloc(sizeof(*function) + (argc + 1) * sizeof(int32_t));
  function->owner = owner;
  function->id = id;
  function->argc = argc;
  function->name = strdup(name);
  memcpy(function->kinds, kinds, (argc + 1) * sizeof(int32_t));
  return function;
}

static void free_function(scalar_function *function) {
  free(function->name);
  free(function);
}

static function_call make_call(const scalar_function *function, arguments *a,
                               char *error, size_t error_size) {
  function_call call;
  memset(&call, 0, sizeof(call));
  call.function = function;
  call.argument_schema = &a->schema;
  call.arguments = &a->array;
  call.error = error;
  call.error_size = error_size;
  return call;
}

static void lays_out_sliced_arguments(void) {
  // Three rows from row 1 of the struct; each column has an offset of its own.
  int32_t ints[] = {9, 9, 9, 10, 11, 12, 13};
  uint8_t int_valid[] = {(uint8_t)~(1 << 4)};   // index 2 + 1 + 1 is NULL
  int32_t string_offsets[] = {0, 1, 2, 4, 4, 7, 8};
  const char *strings = "xyabcdez";             // "ab", "", "cde"
  uint8_t bool_bits[] = {0x70};                 // indexes 4, 5, 6: 1 1 1
  uint8_t bool_bytes[] = {9, 0, 7, 0};          // a UInt8 for a Bool
  uint8_t byte_bits[] = {0x0a};                 // a Bool for a UInt8
  const char *fixed = "aaabbbcccddd";
  int32_t days[] = {5, 0, 19782, -1};
  int64_t micros[] = {0, -1500, 2500, 7};
  column columns[8];
  make_column(&columns[0], "i", 2, 5, 2, 1, int_valid, ints, NULL);
  make_column(&columns[1], "u", 3, 5, 1, 0, NULL, string_offsets, strings);
  make_column(&columns[2], "b", 2, 5, 3, 0, NULL, bool_bits, NULL);
  make_column(&columns[3], "C", 2, 4, 0, 0, NULL, bool_bytes, NULL);
  make_column(&columns[4], "b", 2, 4, 0, 0, NULL, byte_bits, NULL);
  make_column(&columns[5], "w:3", 2, 4, 0, 0, NULL, fixed, NULL);
  make_column(&columns[6], "tdD", 2, 4, 0, 0, NULL, days, NULL);
  make_column(&columns[7], "tsu:Asia/Shanghai", 2, 4, 0, 0, NULL, micros, NULL);
  arguments a;
  make_arguments(&a, 3, 1, columns, 8);
  const int32_t kinds[] = {KIND_INT64,        KIND_INT32, KIND_STRING,
                           KIND_BOOL,         KIND_BOOL,  KIND_UINT8,
                           KIND_FIXED_STRING, KIND_DATE,  KIND_DATETIME};
  scalar_function *function = make_function(1, 1, "f", 8, kinds);
  char error[64] = "";
  function_call call = make_call(function, &a, error, sizeof(error));

  const int64_t size = lay_out_arguments(&call, NULL, NULL);
  CHECK(size > 0);
  double layout[32];
  uint8_t *dest = calloc(1, size);
  CHECK(lay_out_arguments(&call, layout, dest) == size);
  CHECK(error[0] == '\0');
  for (int i = 0; i < 32; i++) {
    CHECK(layout[i] < 0 || (int64_t)layout[i] % 8 == 0 || i % 4 == 3);
  }
  // Only the Int32 column has NULLs, only the String one offsets.
  for (int i = 0; i < 8; i++) {
    CHECK((layout[4 * i + 1] >= 0) == (i == 0));
    CHECK((layout[4 * i + 2] >= 0) == (i == 1));
    CHECK(layout[4 * i + 3] == (i == 5 ? 3 : 0));
  }
  const int32_t *int_values = (const int32_t *)(dest + (int64_t)layout[0]);
  const uint8_t *int_nulls = dest + (int64_t)layout[1];
  CHECK(int_values[0] == 10 && int_values[2] == 12);
  CHECK(int_nulls[0] == 1 && int_nulls[1] == 0 && int_nulls[2] == 1);
  const int32_t *offsets = (const int32_t *)(dest + (int64_t)layout[6]);
  CHECK(offsets[0] == 0 && offsets[1] == 2 && offsets[2] == 2 &&
        offsets[3] == 5);
  CHECK(memcmp(dest + (int64_t)layout[4], "abcde", 5) == 0);
  const uint8_t *bools = dest + (int64_t)layout[8];
  CHECK(bools[0] == 1 && bools[1] == 1 && bools[2] == 1);
  const uint8_t *from_bytes = dest + (int64_t)layout[12];
  CHECK(from_bytes[0] == 0 && from_bytes[1] == 1 && from_bytes[2] == 0);
  const uint8_t *from_bits = dest + (int64_t)layout[16];
  CHECK(from_bits[0] == 1 && from_bits[1] == 0 && from_bits[2] == 1);
  CHECK(memcmp(dest + (int64_t)layout[20], "bbbcccddd", 9) == 0);
  const double *dates = (const double *)(dest + (int64_t)layout[24]);
  CHECK(dates[0] == 0 && dates[1] == 19782 * 86400000.0 &&
        dates[2] == -86400000.0);
  // Microseconds round down to a millisecond, also before 1970.
  const double *times = (const double *)(dest + (int64_t)layout[28]);
  CHECK(times[0] == -2 && times[1] == 2 && times[2] == 0);
  free(dest);
  free_function(function);
}

static void converts_every_time_unit(void) {
  int64_t seconds[] = {-1, 2}, millis[] = {-1, 5}, nanos[] = {-1, 1999999};
  column columns[3];
  make_column(&columns[0], "tss:UTC", 2, 2, 0, 0, NULL, seconds, NULL);
  make_column(&columns[1], "tsm:Etc/UTC", 2, 2, 0, 0, NULL, millis, NULL);
  make_column(&columns[2], "tsn:", 2, 2, 0, 0, NULL, nanos, NULL);
  arguments a;
  make_arguments(&a, 2, 0, columns, 3);
  const int32_t kinds[] = {KIND_UINT8, KIND_DATETIME, KIND_DATETIME,
                           KIND_DATETIME};
  scalar_function *function = make_function(1, 1, "f", 3, kinds);
  char error[64] = "";
  function_call call = make_call(function, &a, error, sizeof(error));
  double layout[12];
  double dest[6];
  CHECK(lay_out_arguments(&call, layout, (uint8_t *)dest) == 48);
  CHECK(dest[0] == -1000 && dest[1] == 2000);
  CHECK(dest[2] == -1 && dest[3] == 5);
  CHECK(dest[4] == -1 && dest[5] == 1);
  free_function(function);
}

// Lays out one column declared as kind, and returns the error, "" if none.
static const char *lay_out_one(int32_t kind, column *c, int64_t rows) {
  static char error[256];
  error[0] = '\0';
  arguments a;
  make_arguments(&a, rows, 0, c, 1);
  const int32_t kinds[] = {KIND_UINT8, kind};
  scalar_function *function = make_function(1, 1, "f", 1, kinds);
  function_call call = make_call(function, &a, error, sizeof(error));
  const int64_t size = lay_out_arguments(&call, NULL, NULL);
  CHECK((size < 0) == (error[0] != '\0'));
  free_function(function);
  return error;
}

static void refuses_unexpected_arguments(void) {
  int64_t values[2] = {1, 2};
  int32_t offsets[3] = {0, 1, 2};
  column c;
  const char *wrong_format =
      "chdb-bun: chDB passed argument 1 in Arrow format 'i', which its "
      "declared type does not explain";
  make_column(&c, "i", 2, 2, 0, 0, NULL, values, NULL);
  CHECK(strcmp(lay_out_one(KIND_INT64, &c, 2), wrong_format) == 0);
  CHECK(strcmp(lay_out_one(KIND_INT32, &c, 2), "") == 0);
  make_column(&c, "U", 3, 2, 0, 0, NULL, offsets, "ab");
  CHECK(strstr(lay_out_one(KIND_STRING, &c, 2), "format 'U'") != NULL);
  make_column(&c, "u", 2, 2, 0, 0, NULL, offsets, NULL);
  CHECK(strstr(lay_out_one(KIND_STRING, &c, 2), "format 'u'") != NULL);
  const char *times[] = {"t", "ts", "tsx:UTC", "tsm", "tdD", "tdm"};
  for (int i = 0; i < 6; i++) {
    make_column(&c, times[i], 2, 2, 0, 0, NULL, values, NULL);
    CHECK(lay_out_one(KIND_DATETIME, &c, 2)[0] != '\0');
  }
  make_column(&c, "tdm", 2, 2, 0, 0, NULL, values, NULL);
  CHECK(lay_out_one(KIND_DATE, &c, 2)[0] != '\0');
  make_column(&c, "w:0", 2, 2, 0, 0, NULL, values, NULL);
  CHECK(lay_out_one(KIND_FIXED_STRING, &c, 2)[0] != '\0');
  make_column(&c, "w:", 2, 2, 0, 0, NULL, values, NULL);
  CHECK(lay_out_one(KIND_FIXED_STRING, &c, 2)[0] != '\0');
  // A column shorter than the rows, or without data
  make_column(&c, "l", 2, 1, 0, 0, NULL, values, NULL);
  CHECK(lay_out_one(KIND_INT64, &c, 2)[0] != '\0');
  make_column(&c, "l", 2, 2, 0, 0, NULL, NULL, NULL);
  CHECK(lay_out_one(KIND_INT64, &c, 2)[0] != '\0');

  // Arguments that are not one struct with a child per argument
  make_column(&c, "l", 2, 2, 0, 0, NULL, values, NULL);
  arguments a;
  make_arguments(&a, 2, 0, &c, 1);
  const int32_t kinds[] = {KIND_UINT8, KIND_INT64, KIND_INT64};
  scalar_function *function = make_function(1, 1, "f", 2, kinds);
  char error[128] = "";
  function_call call = make_call(function, &a, error, sizeof(error));
  CHECK(lay_out_arguments(&call, NULL, NULL) == -1);
  CHECK(strcmp(error,
               "chdb-bun: chDB passed the arguments in an unexpected form") ==
        0);
  free_function(function);
}

static void lays_out_empty_calls(void) {
  // No rows: nothing is read, not even the buffers, and a String still gets
  // its one offset.
  column columns[2];
  make_column(&columns[0], "u", 3, 0, 0, 0, NULL, NULL, NULL);
  make_column(&columns[1], "l", 2, 0, 0, 0, NULL, NULL, NULL);
  arguments a;
  make_arguments(&a, 0, 0, columns, 2);
  const int32_t kinds[] = {KIND_INT64, KIND_STRING, KIND_INT64};
  scalar_function *function = make_function(1, 1, "f", 2, kinds);
  char error[64] = "";
  function_call call = make_call(function, &a, error, sizeof(error));
  double layout[8];
  int32_t dest[2] = {-1, -1};
  CHECK(lay_out_arguments(&call, layout, (uint8_t *)dest) == 8);
  CHECK(dest[0] == 0 && layout[2] == 0);
  free_function(function);

  // No arguments: only the number of rows
  make_arguments(&a, 5, 0, NULL, 0);
  const int32_t no_arguments[] = {KIND_INT64};
  function = make_function(1, 1, "f", 0, no_arguments);
  call = make_call(function, &a, error, sizeof(error));
  CHECK(lay_out_arguments(&call, NULL, NULL) == 0);
  free_function(function);
}

// Builds the result of a call of rows rows for a function returning kind.
static int build(int32_t kind, int64_t rows, const void *values,
                 const int32_t *offsets, const uint8_t *valid,
                 struct ArrowSchema *schema, struct ArrowArray *array) {
  arguments a;
  make_arguments(&a, rows, 0, NULL, 0);
  scalar_function *function = make_function(1, 1, "f", 0, &kind);
  char error[64] = "";
  function_call call = make_call(function, &a, error, sizeof(error));
  memset(schema, 0, sizeof(*schema));
  memset(array, 0, sizeof(*array));
  call.result_schema = schema;
  call.result = array;
  const int status = build_result(&call, values, offsets, valid);
  free_function(function);
  return status;
}

static int aligned(const void *p) { return (uintptr_t)p % 8 == 0; }

static void release(struct ArrowSchema *schema, struct ArrowArray *array) {
  schema->release(schema);
  array->release(array);
  CHECK(schema->release == NULL && array->release == NULL);
}

static void builds_every_result(void) {
  struct ArrowSchema schema;
  struct ArrowArray array;

  // Bool from one byte per row, with a NULL
  const uint8_t bools[9] = {1, 0, 1, 1, 0, 0, 0, 0, 1};
  const uint8_t valid[9] = {1, 1, 0, 1, 1, 1, 1, 1, 1};
  CHECK(build(KIND_BOOL, 9, bools, NULL, valid, &schema, &array) == 0);
  CHECK(strcmp(schema.format, "b") == 0 && array.length == 9);
  CHECK(array.null_count == 1 && array.n_buffers == 2);
  const uint8_t *bitmap = array.buffers[0], *bits = array.buffers[1];
  CHECK(bitmap[0] == 0xfb && (bitmap[1] & 1) == 1);
  CHECK(bits[0] == 0x0d && (bits[1] & 1) == 1);
  release(&schema, &array);

  // 64-bit integers as they are, without a validity bitmap
  const int64_t ints[3] = {INT64_MIN, -1, INT64_MAX};
  CHECK(build(KIND_INT64, 3, ints, NULL, NULL, &schema, &array) == 0);
  CHECK(strcmp(schema.format, "l") == 0 && array.null_count == 0);
  CHECK(array.buffers[0] == NULL && aligned(array.buffers[1]));
  CHECK(memcmp(array.buffers[1], ints, sizeof(ints)) == 0);
  release(&schema, &array);
  const uint64_t uints[2] = {0, UINT64_MAX};
  CHECK(build(KIND_UINT64, 2, uints, NULL, NULL, &schema, &array) == 0);
  CHECK(strcmp(schema.format, "L") == 0);
  CHECK(memcmp(array.buffers[1], uints, sizeof(uints)) == 0);
  release(&schema, &array);

  // Narrower numbers and floats as doubles, which chDB converts
  const double doubles[2] = {1.5, -2};
  CHECK(build(KIND_INT32, 2, doubles, NULL, NULL, &schema, &array) == 0);
  CHECK(strcmp(schema.format, "g") == 0);
  CHECK(memcmp(array.buffers[1], doubles, sizeof(doubles)) == 0);
  release(&schema, &array);

  // Strings as binary with their offsets, also for a FixedString
  const int32_t offsets[4] = {0, 1, 1, 3};
  const uint8_t string_valid[3] = {1, 0, 1};
  for (int32_t kind = KIND_STRING; kind <= KIND_FIXED_STRING; kind++) {
    CHECK(build(kind, 3, "abc", offsets, string_valid, &schema, &array) == 0);
    CHECK(strcmp(schema.format, "z") == 0 && array.n_buffers == 3);
    CHECK(array.null_count == 1 && ((const uint8_t *)array.buffers[0])[0] == 5);
    CHECK(memcmp(array.buffers[1], offsets, sizeof(offsets)) == 0);
    CHECK(memcmp(array.buffers[2], "abc", 3) == 0);
    CHECK(aligned(array.buffers[1]));
    release(&schema, &array);
  }

  // Dates and times as timestamps in milliseconds
  const double milliseconds[3] = {-1, 0, 1704164645678.0};
  for (int32_t kind = KIND_DATE; kind <= KIND_DATETIME; kind++) {
    CHECK(build(kind, 3, milliseconds, NULL, NULL, &schema, &array) == 0);
    CHECK(strcmp(schema.format, "tsm:UTC") == 0);
    const int64_t *ticks = array.buffers[1];
    CHECK(ticks[0] == -1 && ticks[1] == 0 && ticks[2] == 1704164645678);
    release(&schema, &array);
  }

  // No rows: a String still has its offset, and no buffer is NULL but the
  // validity one.
  const int32_t no_offsets[1] = {0};
  CHECK(build(KIND_STRING, 0, NULL, no_offsets, NULL, &schema, &array) == 0);
  CHECK(array.length == 0 && array.buffers[1] != NULL &&
        array.buffers[2] != NULL);
  CHECK(((const int32_t *)array.buffers[1])[0] == 0);
  release(&schema, &array);
}

static void truncates_error_messages(void) {
  char small[8] = "unset";
  set_error(small, sizeof(small), "chdb-bun: a long message");
  CHECK(strcmp(small, "chdb-bu") == 0);
  set_error(small, 1, "x");
  CHECK(small[0] == '\0');
  strcpy(small, "kept");
  set_error(small, 0, "x");
  set_error(NULL, 8, "x");
  CHECK(strcmp(small, "kept") == 0);
  // A cut never splits a UTF-8 character.
  set_error(small, 7, "abcde\xc3\xa9");
  CHECK(strcmp(small, "abcde") == 0);
  set_error(small, 8, "abcde\xc3\xa9");
  CHECK(strcmp(small, "abcde\xc3\xa9") == 0);
  set_error(small, 8, "abcde\xc3\xa9x");
  CHECK(strcmp(small, "abcde\xc3\xa9") == 0);
  for (size_t size = 3; size <= 5; size++) {
    set_error(small, size, "ab\xe2\x82\xac");
    CHECK(strcmp(small, "ab") == 0);
  }
  set_error(small, 4, "a\xf0\x9f\x98\x80");
  CHECK(strcmp(small, "a") == 0);
  set_error(small, 6, "a\xf0\x9f\x98\x80");
  CHECK(strcmp(small, "a\xf0\x9f\x98\x80") == 0);

  // The callback's own refusal fits the engine's buffer as well.
  arguments a;
  make_arguments(&a, 1, 0, NULL, 0);
  const int32_t kinds[] = {KIND_INT64};
  scalar_function *function = make_function(1, 1, "f", 0, kinds);
  struct ArrowSchema schema;
  struct ArrowArray array;
  memset(&schema, 0, sizeof(schema));
  memset(&array, 0, sizeof(array));
  char error[24];
  CHECK(call_scalar_function(function, (chdb_arrow_schema)&a.schema,
                             (chdb_arrow_array)&a.array,
                             (chdb_arrow_schema)&schema,
                             (chdb_arrow_array)&array, error,
                             sizeof(error)) == 1);
  CHECK(strcmp(error, "chdb-bun: scalar functi") == 0);
  CHECK(schema.release == NULL && array.release == NULL);
  free_function(function);
}

// chDB's side of a call: an engine thread that calls the callback and waits.
typedef struct {
  scalar_function *function;
  arguments *args;
  struct ArrowSchema result_schema;
  struct ArrowArray result;
  char error[32];
  int status;
  pthread_t thread;
} engine_call;

static void *engine_thread(void *arg) {
  engine_call *c = arg;
  c->status = call_scalar_function(
      c->function, (chdb_arrow_schema)&c->args->schema,
      (chdb_arrow_array)&c->args->array, (chdb_arrow_schema)&c->result_schema,
      (chdb_arrow_array)&c->result, c->error, sizeof(c->error));
  return NULL;
}

static void start_engine_call(engine_call *c, scalar_function *function,
                              arguments *args) {
  memset(c, 0, sizeof(*c));
  c->function = function;
  c->args = args;
  pthread_create(&c->thread, NULL, engine_thread, c);
}

static void *no_work(void *arg) { return arg; }

// A query as StartQuery() starts it, with a helper thread that runs nothing:
// the test plays the query.
static served_query *start_test_query(int32_t owner) {
  served_query *q = calloc(1, sizeof(*q));
  q->owner = owner;
  pthread_cond_init(&q->wake, NULL);
  pthread_create(&q->thread, NULL, no_work, NULL);
  pthread_mutex_lock(&udf_mutex);
  q->next = served_queries;
  served_queries = q;
  active_query = q;
  pthread_mutex_unlock(&udf_mutex);
  return q;
}

// The calling thread serves q's calls.
static void serve(served_query *q) {
  (void)current_query();
  set_current_query(q);
}

// Ends q as its helper thread does when the query is done.
static void end_test_query(served_query *q) {
  pthread_mutex_lock(&udf_mutex);
  if (active_query == q) {
    active_query = NULL;
  }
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
}

static int64_t answered[2] = {6, 7};

static void hands_calls_to_the_javascript_thread(void) {
  int64_t values[2] = {5, 6};
  column c;
  make_column(&c, "l", 2, 2, 0, 0, NULL, values, NULL);
  arguments a;
  make_arguments(&a, 2, 0, &c, 1);
  const int32_t kinds[] = {KIND_INT64, KIND_INT64};
  scalar_function *mine = make_function(7, 3, "mine", 1, kinds);
  scalar_function *theirs = make_function(8, 3, "theirs", 1, kinds);
  served_query *q = start_test_query(7);
  serve(q);

  // A call is answered with what the JavaScript function computed.
  engine_call call;
  start_engine_call(&call, mine, &a);
  double header[3];
  CHECK(NextCall(header) == 1);
  CHECK(header[0] == 3 && header[1] == 2 && header[2] == 16);
  double layout[4];
  int64_t copy[2] = {0, 0};
  CHECK(CopyArguments((uint8_t *)copy, layout) == 0);
  CHECK(copy[0] == 5 && copy[1] == 6 && layout[0] == 0);
  ReturnResult(answered, NULL, NULL);
  pthread_join(call.thread, NULL);
  CHECK(call.status == 0 && call.result.length == 2);
  CHECK(strcmp(call.result_schema.format, "l") == 0);
  CHECK(memcmp(call.result.buffers[1], answered, sizeof(answered)) == 0);
  release(&call.result_schema, &call.result);

  // A failed call carries the message, cut to the engine's buffer.
  start_engine_call(&call, mine, &a);
  CHECK(NextCall(header) == 1);
  FailCall("Error: the JavaScript function failed, at length");
  pthread_join(call.thread, NULL);
  CHECK(call.status == 1);
  CHECK(strcmp(call.error, "Error: the JavaScript function ") == 0);
  CHECK(call.result.release == NULL);

  // A function of another thread is refused at once.
  start_engine_call(&call, theirs, &a);
  pthread_join(call.thread, NULL);
  CHECK(call.status == 1 && strncmp(call.error, "chdb-bun: scalar", 16) == 0);

  end_test_query(q);
  CHECK(NextCall(header) == 0);
  CHECK(FinishQuery() == NULL);
  CHECK(current_query() == NULL && served_queries == NULL);
  free_function(mine);
  free_function(theirs);
}

static void fails_a_call_whose_query_stops(void) {
  int64_t values[1] = {1};
  column c;
  make_column(&c, "l", 2, 1, 0, 0, NULL, values, NULL);
  arguments a;
  make_arguments(&a, 1, 0, &c, 1);
  const int32_t kinds[] = {KIND_INT64, KIND_INT64};
  scalar_function *function = make_function(7, 4, "f", 1, kinds);
  served_query *q = start_test_query(7);
  serve(q);

  // The query stops while the JavaScript thread computes: the engine thread
  // gets the reason at once, and the late answer goes nowhere.
  engine_call call;
  start_engine_call(&call, function, &a);
  double header[3];
  CHECK(NextCall(header) == 1);
  pthread_mutex_lock(&udf_mutex);
  stop_serving_locked(q, "stopped by the test");
  pthread_mutex_unlock(&udf_mutex);
  pthread_join(call.thread, NULL);
  CHECK(call.status == 1 && strcmp(call.error, "stopped by the test") == 0);
  int64_t copy[1];
  double layout[4];
  CHECK(CopyArguments((uint8_t *)copy, layout) == 1);
  ReturnResult(answered, NULL, NULL);
  CHECK(call.result.release == NULL);

  // Later calls are refused with the same reason.
  start_engine_call(&call, function, &a);
  pthread_join(call.thread, NULL);
  CHECK(call.status == 1 && strcmp(call.error, "stopped by the test") == 0);

  end_test_query(q);
  CHECK(NextCall(header) == 0);
  CHECK(FinishQuery() == NULL);
  free_function(function);
}

// A JavaScript thread that takes a call and ends without answering it.
static void *thread_that_leaves(void *arg) {
  double header[3];
  serve(arg);
  return (void *)(intptr_t)NextCall(header);
}

static void fails_the_calls_of_a_thread_that_ends(void) {
  int64_t values[1] = {1};
  column c;
  make_column(&c, "l", 2, 1, 0, 0, NULL, values, NULL);
  arguments a;
  make_arguments(&a, 1, 0, &c, 1);
  const int32_t kinds[] = {KIND_INT64, KIND_INT64};
  scalar_function *function = make_function(9, 5, "f", 1, kinds);
  served_query *q = start_test_query(9);

  engine_call call;
  start_engine_call(&call, function, &a);
  pthread_t javascript;
  void *took = NULL;
  pthread_create(&javascript, NULL, thread_that_leaves, q);
  pthread_join(javascript, &took);
  CHECK((intptr_t)took == 1);
  // The destructor of the ended thread's key failed the call.
  pthread_join(call.thread, NULL);
  CHECK(call.status == 1 &&
        strcmp(call.error, "chdb-bun: the JavaScript thread") == 0);
  CHECK(q->abandoned);
  // The helper thread frees the query once it is done.
  end_test_query(q);
  CHECK(served_queries == NULL);
  free_function(function);
}

// A JavaScript thread that ends after its query.
static void *thread_that_finishes(void *arg) {
  served_query *q = start_test_query(9);
  serve(q);
  end_test_query(q);
  CHECK(FinishQuery() == NULL);
  return arg;
}

static void lets_a_thread_end_after_its_query(void) {
  pthread_t javascript;
  pthread_create(&javascript, NULL, thread_that_finishes, NULL);
  pthread_join(javascript, NULL);
  CHECK(served_queries == NULL);
  CHECK(pthread_mutex_trylock(&udf_mutex) == 0);
  pthread_mutex_unlock(&udf_mutex);
}

static char *query_output, *session_output;
static int32_t started;

static void use_chdb_while_serving(void) {
  query_output = Query("SELECT 1", "CSV");
  session_output = QuerySession("SELECT 1", "CSV", "/nowhere");
  started = StartQuery(1, "SELECT 1", "CSV", "");
  CloseSession("/nowhere");
  CloseConnection();
}

// What the glue printed on stderr while run() ran.
static const char *stderr_of(void (*run)(void)) {
  static char text[1024];
  FILE *file = tmpfile();
  const int saved = dup(2);
  fflush(stderr);
  dup2(fileno(file), 2);
  run();
  fflush(stderr);
  dup2(saved, 2);
  close(saved);
  rewind(file);
  text[fread(text, 1, sizeof(text) - 1, file)] = '\0';
  fclose(file);
  return text;
}

static int count(const char *text, const char *fragment) {
  int n = 0;
  for (const char *p = strstr(text, fragment); p != NULL;
       p = strstr(p + 1, fragment)) {
    n++;
  }
  return n;
}

static void refuses_chdb_while_serving(void) {
  // These would reach the engine stubs, which abort, if they did not refuse.
  served_query *q = start_test_query(10);
  serve(q);
  const char *printed = stderr_of(use_chdb_while_serving);
  CHECK(query_output == NULL && session_output == NULL && started == -1);
  CHECK(count(printed, "chdb-bun: a scalar function cannot run a query\n") ==
        3);
  CHECK(count(printed, "chdb-bun: a scalar function cannot close a session\n") ==
        1);
  CHECK(count(printed,
              "chdb-bun: a scalar function cannot close the connection\n") ==
        1);
  end_test_query(q);
  CHECK(FinishQuery() == NULL);

  // Registering and dropping need chdb_create_scalar_function(), which this
  // program, like an older libchdb, lacks.
  const char *missing = "chdb-bun: this libchdb (test) lacks the scalar "
                        "function ABI (needs v26.11.2-rc.3 or later)";
  const int32_t kinds[] = {KIND_INT64, KIND_INT64};
  char *error = CreateScalarFunction(1, 1, "", "f", "Int64", 1, "Int64", 0,
                                     kinds);
  CHECK(error != NULL && strcmp(error, missing) == 0);
  FreeString(error);
  error = DropScalarFunction("f");
  CHECK(error != NULL && strcmp(error, missing) == 0);
  FreeString(error);
}

static void reports_dropped_functions_to_their_owner(void) {
  const int32_t first = NewOwner(), second = NewOwner();
  CHECK(second == first + 1);
  const int32_t kinds[] = {KIND_INT64};
  for (int32_t id = 1; id <= 3; id++) {
    destroy_scalar_function(make_function(first, id, "f", 0, kinds));
  }
  destroy_scalar_function(make_function(second, 9, "g", 0, kinds));
  int32_t ids[2];
  CHECK(TakeDroppedFunctions(first, ids, 2) == 2);
  CHECK(ids[0] == 3 && ids[1] == 2);
  CHECK(TakeDroppedFunctions(first, ids, 2) == 1 && ids[0] == 1);
  CHECK(TakeDroppedFunctions(first, ids, 2) == 0);
  CHECK(TakeDroppedFunctions(second, ids, 2) == 1 && ids[0] == 9);
  CHECK(dropped_functions == NULL);
}

// Last: Shutdown() fails every later call.
static void shutdown_fails_the_calls_it_finds(void) {
  int64_t values[1] = {1};
  column c;
  make_column(&c, "l", 2, 1, 0, 0, NULL, values, NULL);
  arguments a;
  make_arguments(&a, 1, 0, &c, 1);
  const int32_t kinds[] = {KIND_INT64, KIND_INT64};
  scalar_function *function = make_function(11, 6, "f", 1, kinds);
  served_query *q = start_test_query(11);
  serve(q);

  // The process exits from inside the function: Shutdown() runs on the
  // thread that took the call, and abandons its query.
  engine_call call;
  start_engine_call(&call, function, &a);
  double header[3];
  CHECK(NextCall(header) == 1);
  Shutdown();
  pthread_join(call.thread, NULL);
  CHECK(call.status == 1 &&
        strcmp(call.error, "chdb-bun: chDB is shutting down") == 0);
  CHECK(current_query() == NULL && q->abandoned);
  end_test_query(q);
  CHECK(served_queries == NULL);

  q = start_test_query(11);
  start_engine_call(&call, function, &a);
  pthread_join(call.thread, NULL);
  CHECK(call.status == 1 &&
        strcmp(call.error, "chdb-bun: chDB is shutting down") == 0);
  serve(q);
  end_test_query(q);
  CHECK(FinishQuery() == NULL);
  free_function(function);
}

int main(void) {
  static const struct {
    const char *name;
    void (*run)(void);
  } cases[] = {
      {"lays out sliced arguments, NULLs, packed and byte Bools",
       lays_out_sliced_arguments},
      {"converts seconds to nanoseconds to milliseconds, rounding down",
       converts_every_time_unit},
      {"refuses arguments its declared types do not explain",
       refuses_unexpected_arguments},
      {"lays out calls without rows or arguments", lays_out_empty_calls},
      {"builds the result of every kind of type", builds_every_result},
      {"truncates error messages to the engine's buffer",
       truncates_error_messages},
      {"hands calls to the JavaScript thread and its answers back",
       hands_calls_to_the_javascript_thread},
      {"fails a call whose query stops serving", fails_a_call_whose_query_stops},
      {"fails the calls of a JavaScript thread that ends",
       fails_the_calls_of_a_thread_that_ends},
      {"lets a thread end after its query", lets_a_thread_end_after_its_query},
      {"refuses chDB calls while the thread serves a query",
       refuses_chdb_while_serving},
      {"reports dropped functions to their owner only",
       reports_dropped_functions_to_their_owner},
      {"Shutdown() fails the calls it finds and every later one",
       shutdown_fails_the_calls_it_finds},
  };
  setvbuf(stdout, NULL, _IOLBF, 0);
  int failed_cases = 0;
  for (size_t i = 0; i < sizeof(cases) / sizeof(cases[0]); i++) {
    failed_checks = 0;
    cases[i].run();
    printf("%s - %s\n", failed_checks ? "not ok" : "ok", cases[i].name);
    failed_cases += failed_checks != 0;
  }
  printf("done\n");
  return failed_cases != 0;
}
