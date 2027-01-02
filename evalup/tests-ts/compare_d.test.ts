// #317: what `evalup compare` knows is sealed, and a run whose files list a case twice or hold no k; then the first lines
// of pairs where no case went between pass and fail, or an edited one did. compare_c.test.ts holds the same over
// generated pairs; the runs are real (support/compare_runs.ts).
import { describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { type JsonValue, type PyDict, dumps, loads } from "../scripts/_pyjson.ts";
import { sealedIdHash } from "../scripts/_unchanged.ts";
import { AFTER, BEFORE, LATER, compare, compareRuns, fresh, gate, ids, ran, row, stats } from "./support/compare_runs.ts";
import { cli, run } from "./support/proc.ts";
import { SCRIPTS, at } from "./twins.ts";

compareRuns();

type Dict = PyDict<JsonValue>;
const edit = (dir: string, file: string, change: (doc: Dict) => void): void => {
  const doc = loads(readFileSync(join(dir, file), "utf8")) as Dict;
  change(doc);
  writeFileSync(join(dir, file), dumps(doc));
};
const seals = (id: string) => ({ extra: { sealed_case_id_sha256: [sealedIdHash(id)] } });
const four = (letters: string): Record<string, string> => Object.fromEntries(["c-a", "c-b", "c-c", "c-d"].map((id) => [id, letters]));

describe("what is sealed", () => {
  test("is read from every run beside the two: a newer one that holds no manifest, or is no run, hides nothing", async () => {
    const state = fresh();
    const [then, now] = await Promise.all([ran(state, { "c-a": "P", "c-secret": "P" }), ran(state, { "c-a": "P", "c-secret": "F" }, { id: AFTER, says: { "c-secret": { F: "no c-secret" } } }),
      ran(state, { "c-a": "P" }, { id: LATER, ...seals("c-secret") })]);
    const reports = join(state, "reports");
    const newer: (() => void)[] = [
      () => mkdirSync(join(reports, "regression-20260904T120000Z")),
      () => writeFileSync(join(reports, "regression-20260905T120000Z"), "no run"),
      () => {
        mkdirSync(join(reports, "regression-20260906T120000Z"));
        writeFileSync(join(reports, "regression-20260906T120000Z", "manifest.yaml"), "{");
      },
      // A later run of a suite that was unsealed: what was sealed once is not shown either.
      () => {
        cpSync(now, join(reports, "regression-20260907T120000Z"), { recursive: true });
      },
    ];
    for (const add of newer) {
      add();
      await Promise.all(([[now, then], [then, now]] as const).map(async (pair) => {
        const got = await compare(...pair);
        expect([got.rc, at(got.doc, "sealed_since"), ids(got.doc, "broken"), ids(got.doc, "fixed")]).toEqual([0, 1, [], []]);
        expect(got.text + got.out).not.toContain("c-secret");
      }));
    }
  });

  test("is known from both sides before any error, whatever path was typed", async () => {
    const [state, other] = [fresh(), fresh()];
    const [then, now] = await Promise.all([ran(state, { "c-a": "P" }), ran(state, { "c-a": "P" }, { id: AFTER, ...seals("c-secret") })]);
    const elsewhere = await ran(other, { "c-a": "P", "c-secret": "P" });
    writeFileSync(join(other, "c-secret.json"), "{");
    const typed: [string, string][] = [[join(other, "c-secret"), then], [then, join(other, "c-secret")], [elsewhere, join(state, "c-secret")],
      [join(elsewhere, "cases", "c-secret"), now], [then, join(other, "c-secret.json")], [join(now, "cases", "c-secret"), elsewhere]];
    await Promise.all(typed.map(async (argv) => {
      const got = await compare(...argv);
      expect([argv, got.rc, got.text.includes("c-secret"), got.text.includes("the reason names a case sealed in the holdout since")]).toEqual([argv, 2, false, true]);
    }));
    // One run named, inside a run that is beside the one with the seal.
    const inside = await compare(join(then, "cases", "c-secret"));
    expect([inside.rc, inside.text.includes("c-secret")]).toEqual([2, false]);
    expect((await compare(join(other, "c-other"), then)).text).toContain("c-other: not a run directory");
  });
});

describe("no message names it, whichever way the two were typed", () => {
  const names = "the reason names a case sealed in the holdout since";
  const unread = "which cases are sealed in the holdout cannot be read beside both runs, so no more is shown here";

  test("the seal is found through a pointer, and every link between what was typed and the run", async () => {
    const [state, links, hop] = [fresh(), fresh(), fresh()];
    const [then] = await Promise.all([ran(state, { "c-a": "P" }), ran(state, { "c-a": "P" }, { id: LATER, ...seals("c-secret") })]);
    const id = basename(then);
    const at_ = (dir: string): string => join(dir, "reports", id);
    symlinkSync(then, at_(links));
    const pointer = join(links, "reports", "baseline.json");
    writeFileSync(pointer, dumps({ run_id: id }));
    symlinkSync(pointer, join(hop, "pinned"));
    // The seal is beside a link in the middle: neither beside what is typed nor beside the run.
    const [far, middle, near] = [fresh(), fresh(), fresh()];
    await Promise.all([ran(far, { "c-a": "P" }), ran(middle, { "c-a": "P" }, { id: LATER, ...seals("c-secret") })]);
    symlinkSync(at_(far), at_(middle));
    symlinkSync(at_(middle), at_(near));
    const bad = join(links, "c-secret");
    await Promise.all([[bad, then], [bad, pointer], [bad, join(hop, "pinned")], [at_(links), bad], [join(links, "reports", "c-secret")], [bad, at_(near)]].map(async (argv) => {
      const got = await compare(...argv);
      expect([argv, got.rc, (got.text + got.out).includes("c-secret"), got.text.includes(names)]).toEqual([argv, 2, false, true]);
    }));
  });

  test("where no seal can be read beside a path, or one beside it cannot, the message holds nothing that was typed", async () => {
    const [state, bare, torn] = [fresh(), fresh(), fresh()];
    const [good] = await Promise.all([ran(state, { "c-a": "P" }), ran(torn, { "c-a": "P" }), ran(torn, { "c-a": "P" }, { id: LATER, ...seals("c-secret") })]);
    writeFileSync(join(torn, "reports", LATER, "manifest.yaml"), "{");
    mkdirSync(join(bare, "c-secret"));
    const neither = "not a run directory or a baseline.json pointer";
    const cases: [string[], string][] = [[[join(bare, "no", "c-secret"), good], "RUN: not a run directory (a run is reports/<run-id>)"],
      [[good, join(bare, "no", "c-secret")], `BEFORE: ${neither}`], [[join(bare, "c-secret"), good], "RUN: holds no results.json"],
      [[good, join(bare, "c-secret")], "BEFORE holds no results.json"], [[join(torn, "c-secret"), good], "RUN: not a run directory"], [[good, join(torn, "c-secret")], `BEFORE: ${neither}`]];
    await Promise.all(cases.map(async ([argv, said]) => {
      const got = await compare(...argv);
      const error = String(at(got.doc, "error"));
      expect([argv, got.rc, error.startsWith(`bad input: ${said}`), error.endsWith(`; ${unread}`), (got.text + got.out).includes("c-secret")]).toEqual([argv, 2, true, true, false]);
    }));
  });

  test("a usage error, and a case file that gate alone refuses, are no way past it", async () => {
    const state = fresh();
    const [then, now] = await Promise.all([ran(state, { "c-a": "P", "c-secret": "P" }), ran(state, { "c-a": "P", "c-secret": "P" }, { id: AFTER }),
      ran(state, { "c-a": "P" }, { id: LATER, ...seals("c-secret") })]);
    for (const [argv, said] of [[[now, then, "c-secret"], "the arguments are not RUN [BEFORE] [--json]"], [["--json=c-secret", now], "the arguments are not RUN [BEFORE] [--json]"],
      [[now, then, join(state, "c-other")], `unrecognized arguments: ${join(state, "c-other")}`], [[], "the following arguments are required: RUN"]] as [string[], string][]) {
      const got = await run([...cli(join(SCRIPTS, "compare")), ...argv]);
      expect([argv, got.code, got.stdout, got.stderr.includes(said), got.stderr.includes("c-secret")]).toEqual([argv, 2, "", true, false]);
    }
    const file = join(then, "cases", "c-secret", "verdict.json");
    writeFileSync(file, `{"x": NaN, ${readFileSync(file, "utf8").slice(1)}`); // slice(1): past the opening brace
    const got = await compare(now, then);
    expect([got.rc, (got.text + got.out).includes("c-secret"), got.text.includes(names)]).toEqual([2, false, true]);
    // With no run that says it is sealed, the file is named.
    renameSync(join(state, "reports", LATER), join(state, LATER));
    expect((await compare(now, then)).text).toContain(`${file}: NaN is not JSON`);
  });
});

test("a path named - is read for what is sealed beside it, as the parser takes it for a path", async () => {
  const [left, right, cwd] = [fresh(), fresh(), fresh()];
  const [then] = await Promise.all([ran(left, { "c-a": "P" }), ran(left, { "c-a": "P" }, { id: LATER, ...seals("c-secret") }), ran(right, { "c-a": "P" }, { id: AFTER })]);
  symlinkSync(then, join(cwd, "-"));
  const bad = join(right, "reports", "c-secret");
  await Promise.all([[bad, "-"], ["-", bad], ["--", bad, "-"]].map(async (argv) => {
    const got = await run([...cli(join(SCRIPTS, "compare")), ...argv], { cwd });
    expect([argv, got.code, got.stdout.includes("names a case sealed in the holdout since"), got.stdout.includes("c-secret")]).toEqual([argv, 2, true, false]);
  }));
});

test("a usage error names the bad word, whatever it stands beside, and a sealed case among the paths is withheld", async () => {
  const [state, cwd, linked] = [fresh(), fresh(), fresh()];
  const [then, now] = await Promise.all([ran(state, { "c-a": "P" }), ran(state, { "c-a": "P" }, { id: AFTER }), ran(state, { "c-a": "P" }, { id: LATER, ...seals("c-secret") })]);
  for (const name of ["-", "-5", "-a b"]) symlinkSync(then, join(linked, name));
  const surplus = join(state, "reports", "c-other");
  const bad = join(state, "reports", "c-secret");
  const [ignored, unknown] = ["ignored explicit argument 'true'", "unrecognized arguments: --jsno"];
  const withheld = "the reason names a case sealed in the holdout since";
  // The working directory holds no run, so a word wrongly read as a path there hides the message.
  const table: [string[], string, string?][] = [
    [[now, then, "--json=true"], ignored], [[now, "--json=true"], ignored], [["--json=true", "--", now, then], ignored],
    [["--jsno", "--", now, then], unknown], [["--jsno", now], unknown], [[now, then, "--jsno"], unknown],
    [[now, then, surplus], `unrecognized arguments: ${surplus}`], [["--", now, then, surplus], `unrecognized arguments: ${surplus}`],
    [["--jsno", now, "-"], unknown, linked], [["--jsno", "--", now, "-"], unknown, linked],
    [[now, then, bad], withheld], [["--jsno", "--", now, then, bad], withheld], [["--json=c-secret", "--", now, then], withheld],
    // Only the word that starts with a dash leads to what is sealed.
    ...["-", "-5", "-a b"].map((word): [string[], string, string] => [["--json=c-secret", word], withheld, linked]),
    [["--json=c-secret", "--", "-5"], withheld, linked],
  ];
  await Promise.all(table.map(async ([argv, said, from = cwd]) => {
    const got = await run([...cli(join(SCRIPTS, "compare")), ...argv], { cwd: from });
    expect([argv, got.code, got.stdout, got.stderr.includes(said) ? said : got.stderr, got.stderr.includes("c-secret")]).toEqual([argv, 2, "", said, false]);
  }));
});

test("--json gives the same comparison before, between and after the two paths, and no other word moves", async () => {
  const [state, cwd] = [fresh(), fresh()];
  const [then, now] = await Promise.all([ran(state, { "c-a": "F", "c-b": "P" }), ran(state, { "c-a": "P", "c-b": "P" }, { id: AFTER })]);
  symlinkSync(then, join(cwd, "-"));
  const said = async (argv: string[]) => {
    const { code, stdout, stderr } = await run([...cli(join(SCRIPTS, "compare")), ...argv], { cwd });
    return { code, stdout, stderr };
  };
  const extra = join(state, "reports", "c-other");
  const moved = [["--json", now, then], [now, "--json", then], [now, "--json", "--", then], ["--json", now, "--json", then]];
  const wrong: [string[], string][] = [[[now, "--json", then, extra], extra], [[now, then, extra, "--jsno", "--json"], `${extra} --jsno`],
    [[now, then, "--", "--json"], "--json"], [[now, "--jsno", then], `--jsno ${then}`]];
  const [last, dash, dashMoved, same, refused] = await Promise.all([said([now, then, "--json"]), said([now, "-", "--json"]), said([now, "--json", "-"]),
    Promise.all(moved.map(said)), Promise.all(wrong.map(([argv]) => said(argv)))]);
  expect([last.code, last.stderr, ids(loads(last.stdout) as Dict, "fixed")]).toEqual([0, "", ["c-a"]]);
  expect(moved.map((argv, n) => [argv, same[n]])).toEqual(moved.map((argv) => [argv, last]));
  // The output names a run as it was typed.
  expect([dash.code, dashMoved]).toEqual([0, dash]);
  for (const [n, [argv, words]] of wrong.entries()) {
    const got = refused[n] as typeof last;
    expect([argv, got.code, got.stdout, got.stderr.endsWith(`error: unrecognized arguments: ${words}\n`) || got.stderr]).toEqual([argv, 2, "", true]);
  }
});

test("a usage error withholds a case whose seal only the pinned run leads to, however many paths were typed", async () => {
  const [state, linked, cwd] = [fresh(), fresh(), fresh()];
  const [then, now] = await Promise.all([ran(state, { "c-a": "P" }), ran(state, { "c-a": "P" }, { id: AFTER }), ran(linked, { "c-a": "P" }, { id: LATER, ...seals("c-secret") })]);
  const pointer = join(linked, "reports", "baseline.json");
  writeFileSync(pointer, dumps({ run_id: LATER }));
  symlinkSync(pointer, join(state, "reports", "baseline.json"));
  const bad = join(state, "reports", "c-secret");
  await Promise.all([[now, "--jsno", bad], [now, then, bad], [now, "--json", then, bad], ["--json=c-secret", now, then]].map(async (argv) => {
    const got = await run([...cli(join(SCRIPTS, "compare")), ...argv], { cwd });
    expect([argv, got.code, got.stdout, got.stderr.includes("the reason names a case sealed in the holdout since"), got.stderr.includes("c-secret")]).toEqual([argv, 2, "", true, false]);
  }));
});

test("a named pipe where a run, a manifest or a baseline.json should be is exit 2, and is never opened", async () => {
  const state = fresh();
  const [then, now] = await Promise.all([ran(state, { "c-a": "P" }), ran(state, { "c-a": "P" }, { id: AFTER })]);
  const pipe = async (path: string): Promise<string> => {
    expect((await run(["mkfifo", path])).code).toBe(0);
    return path;
  };
  const ends = async (argv: string[], said: string): Promise<void> => {
    const got = await run([...cli(join(SCRIPTS, "compare")), ...argv], { timeoutS: 20 });
    expect([argv, got.code, got.stdout.includes(said)]).toEqual([argv, 2, true]);
  };
  const typed = await pipe(join(state, "reports", "pipe"));
  await ends([typed, then], "pipe: not a run directory (a run is reports/<run-id>)");
  await ends([now, typed], "pipe: not a run directory or a baseline.json pointer");
  const pointer = await pipe(join(state, "reports", "baseline.json"));
  await ends([now], "has no baseline.json (no run is pinned)");
  await ends([now, pointer], "baseline.json: not a run directory or a baseline.json pointer");
  // The manifest of either run, and of a third beside them, which then cannot say what is sealed.
  for (const dir of [now, then]) {
    renameSync(join(dir, "manifest.yaml"), join(dir, "kept"));
    await pipe(join(dir, "manifest.yaml"));
    await ends([now, then], `${dir === now ? "RUN" : "BEFORE"} has no manifest.yaml that can be read`);
    renameSync(join(dir, "kept"), join(dir, "manifest.yaml"));
  }
  mkdirSync(join(state, "reports", LATER));
  await pipe(join(state, "reports", LATER, "manifest.yaml"));
  await ends([join(state, "reports", "no"), then], "which cases are sealed in the holdout cannot be read beside both runs");
});

describe("files that disagree with themselves", () => {
  test("a case listed twice is exit 2 on either side, by name unless it is sealed, and gate says what it said", async () => {
    const state = fresh();
    const [then, now] = await Promise.all([ran(state, { "c-a": "P", "c-b": "F" }), ran(state, { "c-a": "F", "c-b": "F" }, { id: AFTER })]);
    const was = await gate(now, then);
    const twice = (file: string, change: (copy: Dict) => void) => (doc: Dict): void => {
      const cases = doc.get("cases") as JsonValue[];
      const copy = loads(dumps(cases.find((c) => at(c, file === "results.json" ? "case_id" : "id") === "c-a"))) as Dict;
      change(copy);
      cases.push(copy);
    };
    for (const [file, change] of [["results.json", (): void => {}], ["results.json", (copy: Dict): void => void copy.set("gating", false)],
      ["manifest.yaml", (copy: Dict): void => void copy.set("content_sha256", "0")]] as const) {
      const text = readFileSync(join(now, file), "utf8");
      edit(now, file, twice(file, change));
      for (const pair of [[now, then], [then, now]] as const) {
        const got = await compare(...pair);
        expect([got.rc, at(got.doc, "error")]).toEqual([2, `bad input: ${join(now, file)}: lists 1 case more than once, which no run writes, so it cannot be compared: c-a`]);
      }
      if (file === "results.json") expect((await gate(now, then)).rc).toBe(was.rc);
      await ran(state, { "c-b": "P" }, { id: LATER, ...seals("c-a") });
      const hidden = await compare(now, then);
      expect([hidden.rc, hidden.text.includes("more than once"), hidden.text.includes("c-a")]).toEqual([2, true, false]);
      edit(join(state, "reports", LATER), "manifest.yaml", (doc) => void doc.set("sealed_case_id_sha256", []));
      writeFileSync(join(now, file), text);
      if (file === "results.json") await Bun.$`rm -r ${join(state, "reports", LATER)}`.quiet();
    }
  });

  test("a run that does not say its k is never said to have tried each case once", async () => {
    const state = fresh();
    const [then, now] = await Promise.all([ran(state, { "c-a": "PPP" }), ran(state, { "c-a": "FFF" }, { id: AFTER })]);
    edit(then, "manifest.yaml", (doc) => void doc.delete("k"));
    for (const pair of [[now, then], [then, now]] as const) {
      const got = await compare(...pair);
      expect([got.rc, at(got.doc, "error")]).toEqual([2, `bad input: ${join(then, "manifest.yaml")}: does not say how many times each case was tried (no k), and the ` +
        "cases hold more than one try, so the run is not as evalup wrote it"]);
    }
    const one = fresh();
    const [a, b] = await Promise.all([ran(one, { "c-a": "P" }), ran(one, { "c-a": "F" }, { id: AFTER })]);
    edit(a, "manifest.yaml", (doc) => void doc.delete("k"));
    const got = await compare(b, a);
    expect(got.first).toBe("Cannot conclude: a manifest.yaml does not say how many times its run tried each case. Listed below: 0 fixed, 1 broken.");
    expect(got.text).toContain(`before: ${BEFORE} (tries not recorded)`);
  });
});

describe("the first line", () => {
  test("names the tries that moved where no verdict did, and a check that no longer fails", async () => {
    const [state, many, checks] = [fresh(), fresh(), fresh()];
    const how = { invocation: { route_from_response: "domain" }, cases: { "c-check": { expect: { route: "billing", answer: { must_contain: ["ok"] } } } } };
    const [then, now, b, a, both, route] = await Promise.all([ran(state, { "c-f": "FPP", "c-1": "PPP" }), ran(state, { "c-f": "FFP", "c-1": "PPP" }, { id: AFTER }),
      ran(many, { "c-f": "FPP", "c-g": "FFF", "c-h": "FFF" }), ran(many, { "c-f": "FFP", "c-g": "PFF", "c-h": "FIF" }, { id: AFTER }),
      ran(checks, { "c-check": "RFR" }, how), ran(checks, { "c-check": "RRR" }, { ...how, id: AFTER })]);
    const [down, up, several, fewer] = await Promise.all([compare(now, then), compare(then, now), compare(a, b), compare(route, both)]);
    expect(down.first).toBe("Cannot conclude: all 2 compared cases got the same result as before, but 1 still fails and passes fewer of its tries (2 of 3 -> 1 of 3), which can be chance.");
    expect(up.first).toEndWith("but 1 still fails and passes more of its tries (1 of 3 -> 2 of 3), which can be chance.");
    expect(down.text).toContain("0 fixed, 0 broken, 1 unchanged (1 passing, 0 failing)");
    expect([ids(down.doc, "flaky_no_clear_change"), at(down.doc, "conclusion", "verdict")]).toEqual([["c-f"], "cannot_conclude"]);
    expect(several.first).toBe("Cannot conclude: all 3 compared cases got the same result as before, but 2 still fail and pass another share of their tries " +
      "(1 more, 1 fewer), which can be chance. 1 still fails, but not on the same checks or tries.");
    // Failing on the route and the answer, then on the route alone: what reads as a new check the other way round.
    expect([at(fewer.doc, "conclusion", "verdict"), ids(fewer.doc, "unchanged")]).toEqual(["cannot_conclude", []]);
    expect(fewer.text).toContain("c-check (");
    expect(fewer.text).toContain("no longer fails answer");
  });

  test("a case edited since that lost its pass undoes a better at one dataset_version, as stats has it, and only there", async () => {
    const other = { expect: { answer: { must_contain: ["okay"] } } };
    await Promise.all(([["U", "1 that passed before got no result now"], ["F", "1 that passed before and failed now is not the same question in both runs"]] as const).flatMap(([is, said]) =>
      [1, 2].map(async (version) => {
        const state = fresh();
        const [then, now] = await Promise.all([ran(state, { ...four("F"), "c-e": "P" }), ran(state, { ...four("P"), "c-e": is }, { id: AFTER, version, cases: { "c-e": other } })]);
        const got = await compare(now, then);
        if (version === 1) {
          expect(got.first).toBe(`Cannot conclude: 4 fixed and 0 broken of 4 compared cases, but ${said}, and counting it the other way undoes it.`);
          expect(at(await stats(then, now), "keep")).toBe(false);
          const back = await compare(then, now);
          expect(back.first).toStartWith(`Cannot conclude: 0 fixed and 4 broken of 4 compared cases, but ${is === "U" ? "1 that passed now had no result before"
            : "1 that failed before and passed now is not the same question in both runs"}, and counting it the other way undoes it.`);
        } else {
          expect(got.first).toStartWith("Better: 4 fixed and 0 broken of 4 compared cases, ");
          expect(got.first).toEndWith(is === "U" ? " 1 that passed before got no result now." : " 1 case fails now and is not the same question as before (edited).");
        }
      })));
  });

  test("a case that undoes a better or a worse is counted there and nowhere else on the line", async () => {
    const state = fresh();
    const [then, now] = await Promise.all([ran(state, { ...four("F"), "c-e": "P", "c-old": "P" }), ran(state, { ...four("P"), "c-e": "U" }, { id: AFTER })]);
    const [got, back] = await Promise.all([compare(now, then), compare(then, now)]);
    expect(got.first).toBe("Cannot conclude: 4 fixed and 0 broken of 4 compared cases, but 1 that passed before got no result now, and counting it the other " +
      "way undoes it. 1 case is not compared: only in the run before.");
    expect(back.first).toBe("Cannot conclude: 0 fixed and 4 broken of 4 compared cases, but 1 that passed now had no result before, and counting it the other " +
      "way undoes it. 1 case is not compared: with no earlier result.");
  });

  test("with unequal tries it counts the cases whose tries moved, as with equal ones", async () => {
    const state = fresh();
    const [then, now] = await Promise.all([ran(state, { "c-f": "FPP", "c-b": "PPP", "c-s": "PPP" }), ran(state, { "c-f": "FP", "c-b": "FF", "c-s": "PP" }, { id: AFTER })]);
    const [got, back] = await Promise.all([compare(now, then), compare(then, now)]);
    expect(got.first).toStartWith("Cannot conclude: this run tried each case 2 times, the run before 3 times, and more tries find more failures. " +
      "Listed below: 0 fixed, 1 broken. Run the app again with ");
    expect(got.first).toEndWith(" 1 still fails and passes fewer of its tries (2 of 3 -> 1 of 2), which can be chance.");
    expect(back.first).toContain("Listed below: 1 fixed, 0 broken.");
    expect(back.first).toEndWith(" 1 still fails and passes more of its tries (1 of 2 -> 2 of 3), which can be chance.");
  });

  test("a case that passes under a stricter setting is named with it, both ways round, and is not unchanged", async () => {
    const both = { expect: { route: "billing", answer: { must_contain: ["ok"] } } };
    const how = { cases: { "c-a": both, "c-s": { expect: { route: "billing" } } }, invocation: { route_from_response: "domain" } };
    const loose = { plan: { capability_matrix: { routing: { enabled: true }, trajectory: { enabled: false, blocked_by: "x" }, answer_quality: { enabled: false, blocked_by: "y" } } } };
    for (const version of [1, 2]) {
      const state = fresh();
      const [then, now] = await Promise.all([ran(state, { "c-a": "P", "c-s": "P" }, { ...how, ...loose }), ran(state, { "c-a": "P", "c-s": "P" }, { ...how, id: AFTER, version })]);
      const [got, back] = await Promise.all([compare(now, then), compare(then, now)]);
      expect(got.first).toBe("Cannot conclude: all 2 compared cases got the same result as before, but 1 is scored another way now, more strictly " +
        "(answer_quality switched off in the run before).");
      expect([ids(got.doc, "unchanged"), ids(got.doc, "scored_more_strictly"), at(got.doc, "conclusion", "compared")]).toEqual([["c-s"], ["c-a"], 2]);
      expect(at(row(got.doc, "scored_more_strictly", "c-a"), "notes")).toEqual(["scored more strictly now: answer_quality switched off in the run before"]);
      expect(got.text).toContain("0 fixed, 0 broken, 1 unchanged (1 passing, 0 failing)");
      expect(got.text).toContain("1 with the same result but scored another way now, so not counted as unchanged: c-a (pass -> pass; scored more strictly now: " +
        "answer_quality switched off in the run before)");
      expect(back.first).toBe("Cannot conclude: the one compared case got the same result as before, but 1 case is not compared: not the same question in both " +
        "runs (scored another way now: answer_quality switched off).");
    }
  });

  test("a new case that passes and a removed one that passed do not hedge no change; any other new or removed one does", async () => {
    const state = fresh();
    const steady = { "c-1": "P", "c-2": "P" };
    const [then, now, more] = await Promise.all([ran(state, { ...steady, "c-old": "P" }), ran(state, { ...steady, "c-new": "P" }, { id: AFTER }),
      ran(state, { ...steady, "c-new": "P", "c-old": "P", "c-x": "P" }, { id: LATER })]);
    const same = "No change: all 2 compared cases got the same result as before.";
    const [got, grown, closed] = await Promise.all([compare(now, then), compare(more, then), gate(now, then)]);
    expect(got.first).toBe(`${same} 1 new case passes. 1 case that passed before is not in this run.`);
    expect([closed.rc, at(got.doc, "conclusion", "verdict"), ids(got.doc, "only_now"), ids(got.doc, "only_before")]).toEqual([0, "no_change", ["c-new"], ["c-old"]]);
    expect(got.text).toContain("1 only in the run before: c-old (pass)");
    expect(grown.first).toBe("No change: all 3 compared cases got the same result as before. 2 new cases pass.");
    expect((await compare(then, more)).first).toBe("No change: all 3 compared cases got the same result as before. 2 cases that passed before are not in this run.");

    const other = fresh();
    const [failed, plain] = await Promise.all([ran(other, { ...steady, "c-x": "F" }), ran(other, steady, { id: AFTER })]);
    const but = "Cannot conclude: all 2 compared cases got the same result as before, but 1 case";
    expect((await compare(plain, failed)).first).toBe(`${but} is not compared: only in the run before.`);
    expect((await compare(failed, plain)).first).toBe(`${but} fails now and has no earlier result to compare.`);
  });

  test("beside a case with no result in either run, a new one and a removed one do not read as no change", async () => {
    const state = fresh();
    const [then, now] = await Promise.all([ran(state, { "c-1": "P", "c-u": "U", "c-old": "P" }), ran(state, { "c-1": "P", "c-u": "I", "c-new": "P" }, { id: AFTER })]);
    expect((await compare(now, then)).first).toBe("Cannot conclude: the one compared case got the same result as before, but 3 cases are not compared: " +
      "1 with no earlier result, 1 with no result in either run, 1 only in the run before.");
    // A verdict that neither run gave, for the same reason and with tries that passed in both, was not lost.
    const shaky = fresh();
    const [b, a] = await Promise.all([ran(shaky, { "c-1": "PPP", "c-i": "PIP" }), ran(shaky, { "c-1": "PPP", "c-i": "IPP" }, { id: AFTER })]);
    const got = await compare(a, b);
    expect([got.first.includes("that passed before got no result"), ids(got.doc, "no_result_in_either")]).toEqual([false, ["c-i"]]);
  });
});

test("the README's example is a command a shell takes, with the names of two runs", () => {
  const readme = readFileSync(join(dirname(import.meta.dir), "..", "README.md"), "utf8");
  const line = readme.split("\n").find((l) => l.startsWith("bin/evalup compare ")) as string;
  expect(line).toMatch(/^bin\/evalup compare( [\w./-]+\/regression-\d{8}T\d{6}Z){2}$/);
});
