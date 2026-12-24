// Gets libchdb and builds the glue, for `bun run build:lib`. Linux and macOS
// have shell scripts for that; Windows has no shell to run them.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";

const lib = import.meta.dirname!;
const ARCHIVE = "windows-x86_64-libchdb.tar.gz";

function run(command: string, ...args: string[]) {
  const { status, error } = spawnSync(command, args, { cwd: lib, stdio: "inherit" });
  if (error) throw error;
  if (status !== 0) process.exit(status ?? 1);
}

// Puts libchdb.dll, its import library and its header into lib/.
async function updateLibchdb() {
  const script = readFileSync(join(lib, "update_libchdb.sh"), "utf8");
  const version = /^LATEST_RELEASE=(\S+)/m.exec(script)![1];
  const release = `https://github.com/chdb-io/chdb-core/releases/download/${version}`;
  const download = async (name: string) => {
    const response = await fetch(`${release}/${name}`);
    if (!response.ok) throw new Error(`${release}/${name}: HTTP status ${response.status}`);
    return new Uint8Array(await response.arrayBuffer());
  };

  console.log(`Downloading ${ARCHIVE} from ${release}/${ARCHIVE}`);
  const sums = new TextDecoder().decode(await download("SHA256SUMS")).split("\n");
  const expected = sums.find((line) => line.endsWith(`  ${ARCHIVE}`))?.split(" ")[0];
  const archive = await download(ARCHIVE);
  const actual = createHash("sha256").update(archive).digest("hex");
  if (actual !== expected) {
    throw new Error(`${ARCHIVE} has the SHA-256 ${actual}, but SHA256SUMS says ${expected}`);
  }

  const dir = join(lib, "download");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir);
  writeFileSync(join(dir, ARCHIVE), archive);
  run("tar", "-xzf", `download/${ARCHIVE}`, "-C", "download");
  // libchdb.dll last: the next build uses one it finds in lib/.
  for (const file of ["chdb.h", "libchdb.dll.a", "libchdb.dll"]) renameSync(join(dir, file), join(lib, file));
  rmSync(dir, { recursive: true });
}

if (process.platform !== "win32") {
  run("bash", "-c", "./update_libchdb.sh && ./build.sh");
} else {
  if (process.arch !== "x64") {
    throw new Error(`chdb-bun: on Windows, libchdb is only available for x86_64, not for ${process.arch}`);
  }
  if (spawnSync("gcc", ["--version"]).status !== 0) {
    throw new Error("chdb-bun: building the glue needs gcc from MinGW-w64 on the PATH");
  }
  // For a DLL that was put there by hand, or is left from a build that failed.
  // A finished build leaves none, so the next one downloads the pinned release
  // again, as on Linux and macOS.
  if (existsSync(join(lib, "libchdb.dll"))) {
    console.log("Using the libchdb.dll in lib/");
  } else {
    await updateLibchdb();
  }
  // -static keeps winpthreads' DLL out. It also makes -lchdb overlook
  // libchdb.dll.a, so that is named as a file.
  run("gcc", "-O3", "-shared", "-static", "-pthread", "-o", "chdb_bun.dll", "chdb_bun.c", "libchdb.dll.a");
  for (const dll of ["chdb_bun.dll", "libchdb.dll"]) renameSync(join(lib, dll), join(lib, "..", dll));
}
