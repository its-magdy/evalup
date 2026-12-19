// Preloaded (bun --preload) into a prelook_fix child by prelook_fix.test.ts's lock tests (#253): the child's
// EVALUP_TEST_PAUSE_AT-th Bun.spawnSync (each one a convert_suite; the 3rd is the re-read after the writes) first
// creates $EVALUP_TEST_PAUSE_DIR/paused, then blocks until $EVALUP_TEST_PAUSE_DIR/go exists. The child is then held
// at a known point of its apply, as a slow disk or a busy machine would hold it, while the test starts another.
// Nothing in scripts/ knows about it.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.env["EVALUP_TEST_PAUSE_DIR"];
const at = Number(process.env["EVALUP_TEST_PAUSE_AT"] ?? "0");
if (dir !== undefined && at > 0) {
  const real = Bun.spawnSync;
  const tick = new Int32Array(new SharedArrayBuffer(4));
  let calls = 0;
  (Bun as { spawnSync: unknown }).spawnSync = (...args: Parameters<typeof Bun.spawnSync>) => {
    calls += 1;
    if (calls === at) {
      writeFileSync(join(dir, "paused"), String(process.pid));
      // Synchronous, as the apply is: the event loop stays blocked, so a held signal's listener never runs here.
      while (!existsSync(join(dir, "go"))) Atomics.wait(tick, 0, 0, 10);
    }
    return real(...args);
  };
}
