import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { install } from "./install.ts";

const REF = "a".repeat(40);
const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "sproutboat-policy-install-"));
  tempDirs.push(dir);
  mkdirSync(dir, { recursive: true });
  return dir;
}

describe("install", () => {
  test("writes workflow, launcher and lefthook hooks into an empty repo", () => {
    const root = makeRoot();
    const changed = install(root, REF);
    expect(changed).toContain(".github/workflows/policy.yml");
    expect(changed).toContain("scripts/sproutboat-policy.ts");
    expect(changed).toContain("lefthook.yml");

    const workflow = readFileSync(join(root, ".github/workflows/policy.yml"), "utf8");
    expect(workflow).toContain("name: policy");
    expect(workflow).toContain(
      `uses: sproutboat/.github/.github/workflows/policy.yml@${REF}`,
    );

    const launcher = readFileSync(join(root, "scripts/sproutboat-policy.ts"), "utf8");
    expect(launcher).toContain(`const PINNED_REF = "${REF}";`);

    const lefthook = readFileSync(join(root, "lefthook.yml"), "utf8");
    expect(lefthook).toContain("commit-msg:");
    expect(lefthook).toContain("pre-commit:");
    expect(lefthook).toContain("pre-push:");
    expect(lefthook).toContain("bun scripts/sproutboat-policy.ts --commit-msg {1}");
    expect(lefthook).toContain("bun scripts/sproutboat-policy.ts --staged");
    expect(lefthook).toContain("files: git ls-files");
    expect(lefthook).toContain("bun scripts/sproutboat-policy.ts --range origin/main..HEAD");
  });

  test("updates a stale generated pre-push command to the current files list", () => {
    const root = makeRoot();
    writeFileSync(
      join(root, "lefthook.yml"),
      [
        "pre-push:",
        "  commands:",
        "    policy:",
        "      run: bun scripts/sproutboat-policy.ts --range origin/main..HEAD",
        "",
      ].join("\n"),
    );
    install(root, REF);
    const merged = readFileSync(join(root, "lefthook.yml"), "utf8");
    expect(merged).toContain(
      "    policy:\n      files: git ls-files\n      run: bun scripts/sproutboat-policy.ts --range origin/main..HEAD",
    );
    expect(install(root, REF)).toEqual([]);
  });

  test("merges into an existing lefthook.yml without touching other hooks", () => {
    const root = makeRoot();
    const existing = [
      "pre-commit:",
      "  parallel: false",
      "  commands:",
      "    # Keep this comment.",
      "    format:",
      "      glob: \"*.ts\"",
      "      run: bunx oxfmt --write {staged_files}",
      "    lint:",
      "      run: bun run lint",
      "",
    ].join("\n");
    writeFileSync(join(root, "lefthook.yml"), existing);

    install(root, REF);
    const merged = readFileSync(join(root, "lefthook.yml"), "utf8");
    expect(merged).toContain("# Keep this comment.");
    expect(merged).toContain("format:");
    expect(merged).toContain("lint:");
    expect(merged).toContain("    policy:\n      run: bun scripts/sproutboat-policy.ts --staged");
    expect(merged).toContain("commit-msg:\n  commands:\n    policy:");
    expect(merged).toContain("pre-push:\n  commands:\n    policy:");

    const again = install(root, REF);
    expect(again).toEqual([]);
    expect(readFileSync(join(root, "lefthook.yml"), "utf8")).toBe(merged);
  });

  test("cli accepts install --ref --root and rejects an unpinned ref", () => {
    const root = makeRoot();
    const script = join(import.meta.dir, "install.ts");
    const ok = spawnSync(process.execPath, [script, "install", "--ref", REF, "--root", root], {
      encoding: "utf8",
    });
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain("installed at");

    const empty = makeRoot();
    const bad = spawnSync(process.execPath, [script, "install", "--ref", "main", "--root", empty], {
      encoding: "utf8",
    });
    expect(bad.status).toBe(2);
    expect(bad.stderr).toContain("40-character commit SHA");
  });
});
