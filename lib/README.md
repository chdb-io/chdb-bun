## libchdb `Query` function binding

```bash
# install dependencies
./update_libchdb.sh

# build the dynamic library

./build.sh
```

On Windows, `bun run lib/build.ts` (or `deno run -A lib/build.ts`) from the
repository root does both. It builds with the `libchdb.dll`, `libchdb.dll.a`
and `chdb.h` in this directory if a `libchdb.dll` is there, instead of
downloading them.
