import { describe, expect, test } from "bun:test";
import { dispatch, toMcpToolset, type AnyVerbSpec } from "@bounded-systems/verbspec";

import {
  installRegistry,
  selectComponents,
  type Component,
  type InstallDeps,
  type InstallOutput,
  type DoctorOutput,
} from "@bounded-systems/installer";

// Fake seams mirroring the real @bounded-systems/{fs,proc,host,env} contracts.
// The fs seam is read+remove only, so installs run commands through proc; the
// fake's `mkdir` mutates an in-memory fs and tests assert on that state.
function fakeSeams(): { deps: InstallDeps; present: Set<string>; runs: string[] } {
  const present = new Set<string>();
  const runs: string[] = [];
  return {
    present,
    runs,
    deps: {
      fs: {
        statPath: (p) =>
          present.has(p) ? { sizeBytes: 0, mtimeMs: 0, isFile: false, isDirectory: true } : null,
        removeFile: (p) => {
          present.delete(p);
        },
      },
      proc: {
        run: (cmd) => {
          runs.push(cmd.join(" "));
          if (cmd[0] === "mkdir") present.add(cmd[cmd.length - 1] ?? "");
          if (cmd[0] === "git") return { stdout: "git version 2.x", stderr: "", status: 0 };
          return { stdout: "", stderr: "", status: 0 };
        },
      },
      host: { homeDir: () => "/home/test", hostName: () => "testhost" },
      env: { get: () => undefined },
    },
  };
}

const DIR = "/home/test/.local/state/demo";

// state-dir: created by `mkdir -p` via proc. git: read-only presence check.
function catalog(): Component[] {
  return [
    {
      id: "state-dir",
      probe: (d) => d.fs.statPath(`${d.host.homeDir()}/.local/state/demo`)?.isDirectory === true,
      apply: (d) => {
        const r = d.proc.run(["mkdir", "-p", `${d.host.homeDir()}/.local/state/demo`]);
        if (r.status !== 0) throw new Error(r.stderr || "mkdir failed");
      },
    },
    {
      id: "git",
      probe: (d) => d.proc.run(["git", "--version"]).status === 0,
      apply: () => {
        throw new Error("install git via your system package manager");
      },
    },
  ];
}

describe("install verb", () => {
  test("installs unsatisfied via proc, skips satisfied", async () => {
    const f = fakeSeams();
    const reg = installRegistry({ catalog: catalog(), deps: () => f.deps });
    const res = await dispatch(reg, ["install"]);
    expect(res.kind).toBe("ok");
    const out = (res as { output: InstallOutput }).output;
    expect(out.results).toEqual([
      { id: "state-dir", status: "installed" },
      { id: "git", status: "skipped", detail: "already satisfied" },
    ]);
    expect(f.runs).toContain(`mkdir -p ${DIR}`); // effect ran through the proc seam
    expect(f.present.has(DIR)).toBe(true);
  });

  test("--dry-run plans without mutating", async () => {
    const f = fakeSeams();
    const reg = installRegistry({ catalog: catalog(), deps: () => f.deps });
    const res = await dispatch(reg, ["install", "--dry-run"]);
    const out = (res as { output: InstallOutput }).output;
    expect(out.dryRun).toBe(true);
    expect(out.results.map((r) => r.status)).toEqual(["planned", "skipped"]);
    expect(f.runs.some((c) => c.startsWith("mkdir"))).toBe(false); // no mutation
    expect(f.present.has(DIR)).toBe(false);
  });

  test("a failing apply is captured, not thrown", async () => {
    const f = fakeSeams();
    const reg = installRegistry({ catalog: catalog(), deps: () => f.deps });
    const res = await dispatch(reg, ["install", "git", "--force"]);
    const out = (res as { output: InstallOutput }).output;
    expect(out.results).toEqual([
      { id: "git", status: "failed", detail: "install git via your system package manager" },
    ]);
  });
});

describe("selectComponents (pure)", () => {
  const ids = (r: { selected: readonly Component[] }) => r.selected.map((c) => c.id);

  test("a known id is selected, nothing unknown", () => {
    const r = selectComponents(catalog(), ["git"]);
    expect(ids(r)).toEqual(["git"]);
    expect(r.unknown).toEqual([]);
  });

  test("an unknown id is reported, not dropped", () => {
    const r = selectComponents(catalog(), ["gti"]);
    expect(ids(r)).toEqual([]);
    expect(r.unknown).toEqual(["gti"]);
  });

  test("an empty request is the whole catalog; an empty-string id is unknown", () => {
    const all = selectComponents(catalog(), []);
    expect(ids(all)).toEqual(["state-dir", "git"]);
    expect(all.unknown).toEqual([]);
    expect(selectComponents(catalog(), [""]).unknown).toEqual([""]);
  });

  test("matching stays case-sensitive: wrong case is unknown", () => {
    const r = selectComponents(catalog(), ["Git"]);
    expect(ids(r)).toEqual([]);
    expect(r.unknown).toEqual(["Git"]);
  });
});

describe("unknown install target", () => {
  test("fails with the valid ids and exit 1, runs nothing", async () => {
    const f = fakeSeams();
    const reg = installRegistry({ catalog: catalog(), deps: () => f.deps });
    const res = await dispatch(reg, ["install", "gti"]);
    const out = (res as { output: InstallOutput }).output;
    expect(out.results).toEqual([
      { id: "gti", status: "failed", detail: "unknown component; valid: state-dir, git" },
    ]);
    const verb = reg.install as AnyVerbSpec;
    expect(verb.exitCode?.(out, (res as { input: unknown }).input)).toBe(1);
    expect(f.runs).toEqual([]);
  });
});

describe("a probe that throws", () => {
  const throwing = (): Component[] => [
    {
      id: "boom",
      probe: () => {
        throw new Error("probe exploded");
      },
      apply: () => {},
    },
    ...catalog(),
  ];

  test("install fails that component and keeps the rest of the report", async () => {
    const f = fakeSeams();
    const reg = installRegistry({ catalog: throwing(), deps: () => f.deps });
    const res = await dispatch(reg, ["install"]);
    expect(res.kind).toBe("ok");
    const out = (res as { output: InstallOutput }).output;
    expect(out.results).toEqual([
      { id: "boom", status: "failed", detail: "probe exploded" },
      { id: "state-dir", status: "installed" },
      { id: "git", status: "skipped", detail: "already satisfied" },
    ]);
  });

  test("doctor counts it not satisfied and checks the rest", async () => {
    const f = fakeSeams();
    const reg = installRegistry({ catalog: throwing(), deps: () => f.deps });
    const res = await dispatch(reg, ["doctor"]);
    expect(res.kind).toBe("ok");
    const out = (res as { output: DoctorOutput }).output;
    expect(out.ok).toBe(false);
    expect(out.checks).toEqual([
      { id: "boom", satisfied: false },
      { id: "state-dir", satisfied: false },
      { id: "git", satisfied: true },
    ]);
  });
});

describe("doctor verb", () => {
  test("reports per-component satisfaction, read-only", async () => {
    const f = fakeSeams();
    const reg = installRegistry({ catalog: catalog(), deps: () => f.deps });
    const res = await dispatch(reg, ["doctor"]);
    const out = (res as { output: DoctorOutput }).output;
    expect(out.ok).toBe(false);
    expect(out.checks).toEqual([
      { id: "state-dir", satisfied: false },
      { id: "git", satisfied: true },
    ]);
    expect(f.present.has(DIR)).toBe(false); // doctor creates nothing
  });
});

describe("surface projection", () => {
  test("the registry projects to an MCP toolset", () => {
    const f = fakeSeams();
    const tools = toMcpToolset(installRegistry({ catalog: catalog(), deps: () => f.deps }));
    expect(tools.map((t) => t.name).sort()).toEqual(["doctor", "install"]);
    for (const t of tools) expect(t.inputSchema).toBeDefined();
  });
});
