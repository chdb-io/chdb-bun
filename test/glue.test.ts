// Run with `bun test` from the repository root: builds test/glue_test.c, the
// unit tests of the scalar function code in lib/chdb_bun.c, which need
// neither the engine nor libchdb, and reports each of its cases as a test.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const dir = mkdtempSync(join(tmpdir(), "chdb-bun-glue-"));
const windows = process.platform === "win32";
const binary = join(dir, windows ? "glue_test.exe" : "glue_test");
// Undefined behaviour traps, which needs no sanitizer runtime.
const build = Bun.spawnSync([
  windows ? "gcc" : "clang", "-std=c11", "-O1", "-Wall", "-Wextra",
  "-fsanitize=undefined", "-fsanitize-trap=undefined",
  "-pthread", "-o", binary, "test/glue_test.c",
  // CHDB_BUILDING_LIBRARY: the stubs of libchdb are not imported from a DLL.
  ...(windows ? ["-static", "-DCHDB_BUILDING_LIBRARY"] : ["-ldl"]),
]);
const run = build.exitCode === 0 ? Bun.spawnSync([binary], { stdout: "pipe", timeout: 60_000 }) : null;
rmSync(dir, { recursive: true });
const output = run === null ? "" : run.stdout.toString().replaceAll("\r\n", "\n");

test("test/glue_test.c builds", () => {
  if (build.exitCode !== 0) throw new Error(build.stderr.toString());
});

// A case's failed checks come before its "not ok" line.
let failedChecks: string[] = [];
for (const line of output.split("\n")) {
  const result = /^(ok|not ok) - (.+)$/.exec(line);
  if (line.startsWith("# ")) {
    failedChecks.push(line.slice(2));
  } else if (result !== null) {
    const checks = failedChecks;
    failedChecks = [];
    test(result[2], () => expect(checks).toEqual([]));
  }
}

test("test/glue_test.c runs every case", () => {
  expect(failedChecks).toEqual([]);
  expect(output.endsWith("done\n")).toBe(true);
  expect(run?.exitCode).toBe(0);
});
