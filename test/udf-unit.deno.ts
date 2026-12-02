// Run with `deno test --no-check test/udf-unit.deno.ts` from the repository
// root: the unit tests of udf.ts in test/udf-unit-cases.ts, which need neither
// chdb_bun.so nor libchdb.
import { cases } from "./udf-unit-cases.ts";

for (const [name, run] of cases) Deno.test(name, run);
