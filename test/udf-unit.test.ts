// Run with `bun test` from the repository root: the unit tests of udf.ts in
// test/udf-unit-cases.ts, which need neither chdb_bun.so nor libchdb.
import { test } from "bun:test";
import { cases } from "./udf-unit-cases.ts";

for (const [name, run] of cases) test(name, run);
