// evalup-trust: approve what a project's adapter.yaml does, once per change (_trust.ts says why). bin/evalup-trust
// starts it; `evalup` has no subcommand for it, on purpose.
import { isatty } from "node:tty";
import { readSync } from "node:fs";

import { ArgumentParser } from "./_argparse.ts";
import { addVersionFlag, die, osErrorStr, osPath, printStdout, writeStdout } from "./_common.ts";
import { type JsonValue, PyValueError, dumps, get, pyDict } from "./_pyjson.ts";
import { literalSecrets } from "./_secrets.ts";
import { approve, approveCommand, approved, partsOf, reach, revoke, trustFile } from "./_trust.ts";
import { RunnerExit, adapterEnvNames, loadProbeAdapter, utcNowStamp } from "./run_cases.ts";

const DESCRIPTION = [
  "Approve what a project's adapter.yaml does when evalup runs it: the command it starts or the URLs it calls, the",
  "environment variables it passes on, environment.kind and the never-live tools, whether attack cases are sent, and",
  "whether a judge may see production data.",
  "evalup runs or sends nothing for an adapter that is not approved, or where any of these changed since. Approvals are",
  "kept in your own configuration, never in the project.",
  "",
  "  evalup-trust <state>/adapter.yaml               show it and, at a terminal, ask",
  "  evalup-trust <state>/adapter.yaml '<the line>'  approve it, given the line word for word",
  "",
  "The refusal of `evalup run-cases` prints the second form. It approves the command line, not the files the command",
  "runs. In CI, or headless, set EVALUP_TRUST_ADAPTER=1 instead, for a repository you trust.",
].join("\n");

/** One line typed at the terminal, without its newline. */
function readAnswer(): string {
  const buf = new Uint8Array(1024);
  return new TextDecoder().decode(buf.subarray(0, readSync(0, buf))).trim();
}

function main(argv: string[]): number {
  const ap = new ArgumentParser({ prog: "evalup-trust", description: DESCRIPTION });
  addVersionFlag(ap);
  ap.addArgument("adapter", { nargs: "?", help: "the state location's adapter.yaml" });
  ap.addArgument("line", { nargs: "?", help: "what the adapter does, as the refusal printed it" });
  ap.addArgument("--list", { action: "store_true", help: "print what is approved, and exit" });
  ap.addArgument("--revoke", { action: "store_true", help: "forget this adapter's approval; every one with no adapter" });
  const a = ap.parseArgs(argv);
  const [adapterPath, given] = [(a["adapter"] ?? null) as string | null, (a["line"] ?? null) as string | null];
  const out = (doc: Record<string, JsonValue>): void => printStdout(dumps(pyDict(doc), { indent: 2, ensureAscii: false }));
  try {
    if (a["list"] === true) {
      out({ file: trustFile(), approved: [...approved().values()].map((row) => get(row as never, "approved")) });
      return 0;
    }
    if (adapterPath === null) {
      if (a["revoke"] !== true) ap.error("the adapter argument is required (or --list, --revoke)");
      out({ revoked: revoke(null) });
      return 0;
    }
    const adapter = loadProbeAdapter(adapterPath);
    const literal = literalSecrets(adapter);
    if (literal.length > 0) die(`bad input: ${adapterPath}: ${literal.join("; ")}`);
    const line = reach(adapter, osPath.dirname(osPath.abspath(adapterPath)), adapterEnvNames(adapter, true));
    if (line === null) die(`bad input: ${adapterPath}: no complete invocation (mode http or exec) to approve`);
    if (a["revoke"] === true) {
      out({ revoked: revoke(line) });
      return 0;
    }
    if (given === null) {
      if (!isatty(0) || !isatty(1)) {
        die(`nothing was approved. This adapter would: ${line}. To approve exactly that: ${approveCommand(adapterPath, line)}`);
      }
      writeStdout(`${adapterPath} would, when evalup runs it:\n\n  ${partsOf(line).join("\n  ")}\n\nApprove? [y/N] `);
      if (!["y", "yes"].includes(readAnswer().toLowerCase())) die("nothing was approved");
    } else if (given !== line) {
      die(`nothing was approved: that is not what ${adapterPath} does now. It would: ${line}`);
    }
    approve(line, utcNowStamp());
    out({ approved: line, file: trustFile() });
    return 0;
  } catch (e) {
    if (e instanceof RunnerExit) die(e.message);
    if (e instanceof PyValueError) die(`cannot read ${trustFile()}: ${e.message}; mend or delete it`);
    if ((e as { code?: unknown }).code !== undefined) die(`cannot use ${trustFile()}: ${osErrorStr(e)}`);
    throw e;
  }
}

process.exit(main(process.argv.slice(2)));
