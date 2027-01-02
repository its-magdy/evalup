// One call of a scripts/_common.ts function in a process of its own, for the tests whose subject is the process:
// exit code, stdout bytes, stderr. Its Python twin made golden/common_process.json
// (`git show cd11fdae:evalup/tests-ts/golden-gen/common_driver.py`). Usage:
//   bun common_driver.ts <function> '<JSON array of arguments>'
// The arguments are read with _pyjson, so "\ud800" in the JSON text is a lone surrogate on both sides.
import { ArgumentParser } from "../../scripts/_argparse.ts";
import * as common from "../../scripts/_common.ts";
import { loads } from "../../scripts/_pyjson.ts";

const [fn, raw] = process.argv.slice(2);
const args = loads(raw ?? "[]") as unknown[];

switch (fn ?? "") {
  case "die":
    common.die(args[0]);
  case "write_output":
    common.writeOutput(args[0] as string | null, args[1] as string);
    break;
  case "load_text":
    common.writeOutput(null, `${common.loadText(args[0] as string) ?? "None"}\n`);
    break;
  case "load_json":
    common.loadJson(args[0] as string);
    break;
  case "require_range":
    common.requireRange(args[0] as string, args[1], { lo: args[2], hi: args[3] });
    break;
  case "version": {
    const ap = common.addVersionFlag(new ArgumentParser({ prog: "x" }));
    ap.parseArgs(args as string[]);
    break;
  }
  case "env":
    common.writeOutput(null, `${process.env["EVALUP_DRIVER_SECRET"] ?? "None"}\n`);
    break;
  default:
    throw new Error(`unknown function ${String(fn)}`);
}
