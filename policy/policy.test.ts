import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig } from "./policy.ts";

const SCRIPT = join(import.meta.dir, "policy.ts");
const REAL_CONFIG = join(import.meta.dir, "policy.jsonc");
const BUN = process.execPath;
const NOREPLY = "50637199+baronunread@users.noreply.github.com";
const EM_DASH = String.fromCodePoint(0x2014);

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type CommitOptions = {
  authorEmail?: string;
  committerEmail?: string;
  authorName?: string;
  committerName?: string;
};

function git(repo: string, args: string[], env: Record<string, string> = {}) {
  const result = spawnSync("git", ["-c", "commit.gpgsign=false", ...args], {
    cwd: repo,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", ...env },
  });
  return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function cloneConfig(): any {
  return loadConfig(REAL_CONFIG);
}

function makeRepo(config: any = cloneConfig()) {
  const dir = mkdtempSync(join(tmpdir(), "sproutboat-policy-test-"));
  tempDirs.push(dir);
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const init = git(repo, ["init", "-q", "-b", "main"]);
  if (init.status !== 0) throw new Error(`git init failed: ${init.stderr}`);
  const configPath = join(dir, "policy.jsonc");
  writeFileSync(configPath, JSON.stringify(config, null, 2));
  return { dir, repo, configPath, config };
}

function writeFiles(repo: string, files: Record<string, string>) {
  for (const [path, content] of Object.entries(files)) {
    const full = join(repo, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

function commit(
  repo: string,
  message: string,
  files: Record<string, string> = {},
  options: CommitOptions = {},
): string {
  writeFiles(repo, files);
  const add = git(repo, ["add", "-A"]);
  if (add.status !== 0) throw new Error(`git add failed: ${add.stderr}`);
  const authorEmail = options.authorEmail ?? NOREPLY;
  const committerEmail = options.committerEmail ?? NOREPLY;
  const result = git(repo, ["commit", "--quiet", "--allow-empty", "-m", message], {
    GIT_AUTHOR_NAME: options.authorName ?? "Test",
    GIT_AUTHOR_EMAIL: authorEmail,
    GIT_COMMITTER_NAME: options.committerName ?? "Test",
    GIT_COMMITTER_EMAIL: committerEmail,
  });
  if (result.status !== 0) throw new Error(`git commit failed: ${result.stderr}`);
  return git(repo, ["rev-parse", "HEAD"]).stdout.trim();
}

const UPSTREAM_REVISION = "6d538555cb151d4121ed51a27db81890eacf8ae9";

type TsStackOptions = {
  packageJson?: Record<string, string | null>;
  rulesCount?: number;
  skipProvenance?: boolean;
  provenance?: string;
  infraPackage?: any;
  skipInfra?: boolean;
};

function tsStackFiles(
  config: any,
  repoName: string,
  options: TsStackOptions = {},
): Record<string, string> {
  const files: Record<string, string> = {};
  const ts = config.tsStack;
  const short = repoName.slice(repoName.lastIndexOf("/") + 1);
  const scopedKey = ts.repos.includes(repoName) ? repoName : ts.repos.includes(short) ? short : null;
  if (scopedKey) {
    const deps: Record<string, string> = { ...ts.pins };
    for (const [dep, value] of Object.entries(options.packageJson ?? {})) {
      if (value === null) delete deps[dep];
      else deps[dep] = value;
    }
    files["package.json"] = JSON.stringify(
      { name: "fixture", private: true, devDependencies: deps },
      null,
      2,
    );
  }
  const anti = ts.antiSlop.repos[repoName] ?? ts.antiSlop.repos[short];
  if (anti) {
    const pluginPath = anti.pluginPath ?? ts.antiSlop.pluginPath;
    files[`${pluginPath}/index.ts`] = "export default {};\n";
    if (!options.skipProvenance) {
      files[`${pluginPath}/${ts.antiSlop.provenanceFile}`] =
        options.provenance ?? `# Provenance\n\n- Revision: \`${UPSTREAM_REVISION}\`\n`;
    }
    const count = options.rulesCount ?? anti.minRules;
    const rules: Record<string, string> = {};
    for (let i = 0; i < count; i++) rules[`anti-slop/rule-${i}`] = "error";
    if (anti.config.endsWith(".json")) {
      files[anti.config] = JSON.stringify({ rules }, null, 2);
    } else {
      const entries = Object.entries(rules)
        .map(([key, value]) => `    "${key}": "${value}",`)
        .join("\n");
      files[anti.config] = `export default {\n  rules: {\n${entries}\n  },\n};\n`;
    }
  }
  const effectVersions = ts.effect.versions[repoName] ?? ts.effect.versions[short];
  if (effectVersions && !options.skipInfra) {
    files[effectVersions.manifest] = JSON.stringify(
      options.infraPackage ?? {
        name: "fixture-infra",
        private: true,
        dependencies: {
          "@alchemy.run/aws": "2.0.0-beta.88",
          "@effect/platform-bun": "4.2.0",
          alchemy: "2.0.0-beta.88",
          effect: "4.2.0",
        },
      },
      null,
      2,
    );
  }
  return files;
}

function runPolicy(
  repo: string,
  configPath: string,
  args: string[],
  options: { repoName?: string; env?: Record<string, string> } = {},
) {
  const result = spawnSync(
    BUN,
    [SCRIPT, "--config", configPath, "--repo", options.repoName ?? "sproutboat/test-fixture", ...args],
    {
      cwd: repo,
      encoding: "utf8",
      env: { ...process.env, GITHUB_REPOSITORY: "", ...(options.env ?? {}) },
    },
  );
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  return { status: result.status ?? 1, stdout, stderr, output: `${stdout}\n${stderr}` };
}

describe("commit-trailers", () => {
  test("passes a clean commit message", () => {
    const { repo, configPath } = makeRepo();
    const base = commit(repo, "chore: base");
    commit(repo, "feat: add a clean thing\n\nBody without trailers.");
    const result = runPolicy(repo, configPath, ["--range", `${base}..HEAD`]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("PASS commit-trailers");
  });

  test("fails a Co-Authored-By trailer", () => {
    const { repo, configPath } = makeRepo();
    const base = commit(repo, "chore: base");
    const sha = commit(repo, "feat: thing\n\nCo-Authored-By: Helper <helper@example.com>");
    const result = runPolicy(repo, configPath, ["--range", `${base}..HEAD`]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("FAIL commit-trailers");
    expect(result.stdout).toContain(sha);
    expect(result.stdout).toContain("Co-Authored-By trailer");
    expect(result.stdout).not.toContain("helper@example.com");
  });

  test("fails a Generated with line", () => {
    const { repo, configPath } = makeRepo();
    const base = commit(repo, "chore: base");
    commit(repo, "feat: thing\n\nGenerated with an assistant");
    const result = runPolicy(repo, configPath, ["--range", `${base}..HEAD`]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("FAIL commit-trailers");
    expect(result.stdout).toContain("Generated with");
  });

  test("commit-msg mode passes and fails one message file", () => {
    const { repo, configPath } = makeRepo();
    commit(repo, "chore: base");
    const good = join(repo, "..", "good-msg.txt");
    writeFileSync(good, "feat: clean message\n");
    const goodResult = runPolicy(repo, configPath, ["--commit-msg", good]);
    expect(goodResult.status).toBe(0);
    expect(goodResult.stdout).toContain("PASS commit-trailers");

    const bad = join(repo, "..", "bad-msg.txt");
    writeFileSync(bad, "feat: bad\n\nCo-Authored-By: Someone <someone@example.com>\n");
    const badResult = runPolicy(repo, configPath, ["--commit-msg", bad]);
    expect(badResult.status).toBe(1);
    expect(badResult.stdout).toContain("FAIL commit-trailers");
  });
});

describe("commit-emails", () => {
  test("passes noreply addresses and allowlisted bots", () => {
    const { repo, configPath } = makeRepo();
    const base = commit(repo, "chore: base");
    commit(repo, "feat: noreply commit", {}, {
      authorEmail: "50637199+someone@users.noreply.github.com",
      committerEmail: "noreply@github.com",
    });
    commit(repo, "feat: bot commit", {}, {
      authorEmail: "12345+mybot[bot]@users.noreply.github.com",
      committerEmail: "github-actions[bot]@users.noreply.github.com",
    });
    commit(repo, "feat: dependabot commit", {}, {
      authorEmail: "dependabot[bot]@users.noreply.github.com",
      committerEmail: "49699333+dependabot[bot]@users.noreply.github.com",
    });
    const result = runPolicy(repo, configPath, ["--range", `${base}..HEAD`]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("PASS commit-emails");
  });

  test("fails a non-noreply author and never prints it", () => {
    const { repo, configPath } = makeRepo();
    const base = commit(repo, "chore: base");
    const sha = commit(repo, "feat: bad author", {}, {
      authorEmail: "private.person@example.com",
      committerEmail: NOREPLY,
    });
    const result = runPolicy(repo, configPath, ["--range", `${base}..HEAD`]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("FAIL commit-emails");
    expect(result.stdout).toContain(sha);
    expect(result.stdout).toContain("author address is a non-noreply address");
    expect(result.output).not.toContain("private.person@example.com");
  });

  test("fails a non-noreply committer and never prints it", () => {
    const { repo, configPath } = makeRepo();
    const base = commit(repo, "chore: base");
    const sha = commit(repo, "feat: bad committer", {}, {
      authorEmail: NOREPLY,
      committerEmail: "other.private@example.com",
    });
    const result = runPolicy(repo, configPath, ["--range", `${base}..HEAD`]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("FAIL commit-emails");
    expect(result.stdout).toContain(sha);
    expect(result.stdout).toContain("committer address is a non-noreply address");
    expect(result.output).not.toContain("other.private@example.com");
  });
});

describe("em-dash", () => {
  test("passes added lines without U+2014", () => {
    const { repo, configPath } = makeRepo();
    const base = commit(repo, "chore: base", { "docs/guide.md": "clean\n" });
    commit(repo, "docs: edit", { "docs/guide.md": "clean\nstill clean\n" });
    const result = runPolicy(repo, configPath, ["--range", `${base}..HEAD`]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("PASS em-dash");
  });

  test("fails an added line with U+2014 in a doc", () => {
    const { repo, configPath } = makeRepo();
    const base = commit(repo, "chore: base", { "docs/guide.md": "line one\n" });
    commit(repo, "docs: bad", { "docs/guide.md": `line one\nbad ${EM_DASH} dash\n` });
    const result = runPolicy(repo, configPath, ["--range", `${base}..HEAD`]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("FAIL em-dash");
    expect(result.stdout).toContain("docs/guide.md:2");
    expect(result.stdout).toContain("U+2014");
  });

  test("fails U+2014 in a commit message", () => {
    const { repo, configPath } = makeRepo();
    const base = commit(repo, "chore: base");
    const sha = commit(repo, `feat: bad ${EM_DASH} subject`);
    const result = runPolicy(repo, configPath, ["--range", `${base}..HEAD`]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("FAIL em-dash");
    expect(result.stdout).toContain(`${sha}:1`);
  });

  test("commit-msg mode fails U+2014", () => {
    const { repo, configPath } = makeRepo();
    commit(repo, "chore: base");
    const file = join(repo, "..", "dash-msg.txt");
    writeFileSync(file, `feat: bad ${EM_DASH} subject\n`);
    const result = runPolicy(repo, configPath, ["--commit-msg", file]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("FAIL em-dash");
  });

  test("ignores lockfiles", () => {
    const { repo, configPath } = makeRepo();
    const base = commit(repo, "chore: base");
    commit(repo, "chore: lock", { "bun.lock": `# ${EM_DASH}\n` });
    const result = runPolicy(repo, configPath, ["--range", `${base}..HEAD`]);
    expect(result.status).toBe(0);
  });

  test("allows a lone em dash in a table cell for site", () => {
    const { repo, configPath } = makeRepo();
    const base = commit(repo, "chore: base", { "docs/table.md": "| a | b |\n" });
    commit(repo, "docs: table", {
      "docs/table.md": `| a | b |\n| yes | ${EM_DASH} |\n`,
    });
    const ok = runPolicy(repo, configPath, ["--range", `${base}..HEAD`], {
      repoName: "sproutboat/site",
    });
    expect(ok.status).toBe(0);

    const badBase = ok.status === 0 ? git(repo, ["rev-parse", "HEAD"]).stdout.trim() : base;
    commit(repo, "docs: prose dash", {
      "docs/table.md": `| a | b |\n| yes | ${EM_DASH} |\nprose ${EM_DASH} dash\n`,
    });
    const bad = runPolicy(repo, configPath, ["--range", `${badBase}..HEAD`], {
      repoName: "sproutboat/site",
    });
    expect(bad.status).toBe(1);
    expect(bad.stdout).toContain("docs/table.md:3");
  });

  test("allows cli test assertions and fails other cli lines", () => {
    const { repo, configPath, config } = makeRepo();
    config.emDash.repoExceptions["sproutboat/test-cli"] =
      config.emDash.repoExceptions["sproutboat/cli"];
    writeFileSync(configPath, JSON.stringify(config, null, 2));
    const base = commit(repo, "chore: base");
    commit(repo, "test: assertion", {
      "src/banner.test.ts": `expect(text).not.toMatch(/\\p{Extended_Pictographic}|${EM_DASH}|\\u2013/u);\n`,
    });
    const ok = runPolicy(repo, configPath, ["--range", `${base}..HEAD`], {
      repoName: "sproutboat/test-cli",
    });
    expect(ok.status).toBe(0);

    const badBase = git(repo, ["rev-parse", "HEAD"]).stdout.trim();
    commit(repo, "docs: bad", { "src/message.ts": `// bad ${EM_DASH} comment\n` });
    const bad = runPolicy(repo, configPath, ["--range", `${badBase}..HEAD`], {
      repoName: "sproutboat/test-cli",
    });
    expect(bad.status).toBe(1);
    expect(bad.stdout).toContain("src/message.ts:1");
  });
});

describe("python", () => {
  test("fails a new .py file in the range", () => {
    const { repo, configPath } = makeRepo();
    const base = commit(repo, "chore: base", { "README.md": "base\n" });
    commit(repo, "feat: python", { "tools/new-tool.py": "print('hi')\n" });
    const result = runPolicy(repo, configPath, ["--range", `${base}..HEAD`]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("FAIL python");
    expect(result.stdout).toContain("tools/new-tool.py:1");
  });

  test("passes a modified existing .py file and allowlisted vendor paths", () => {
    const { repo, configPath } = makeRepo();
    const base = commit(repo, "chore: base", { "old.py": "print('old')\n" });
    commit(repo, "chore: edit old", { "old.py": "print('old2')\n" });
    commit(repo, "chore: vendor", { "vendor/lib/helper.py": "x = 1\n" });
    const result = runPolicy(repo, configPath, ["--range", `${base}..HEAD`]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("PASS python");
  });

  test("passes grandfathered sproutd files and fails new ones", () => {
    const { repo, configPath } = makeRepo();
    const base = commit(repo, "chore: base");
    commit(repo, "test: keep legacy", { "test/a21-heap-pages.py": "# existing\n" });
    const ok = runPolicy(repo, configPath, ["--range", `${base}..HEAD`], {
      repoName: "sproutboat/sproutd",
    });
    expect(ok.status).toBe(0);

    const badBase = git(repo, ["rev-parse", "HEAD"]).stdout.trim();
    commit(repo, "test: new python", { "test/new-probe.py": "x = 1\n" });
    const bad = runPolicy(repo, configPath, ["--range", `${badBase}..HEAD`], {
      repoName: "sproutboat/sproutd",
    });
    expect(bad.status).toBe(1);
    expect(bad.stdout).toContain("test/new-probe.py:1");
  });

  test("tree mode fails an existing .py file", () => {
    const { repo, configPath } = makeRepo();
    commit(repo, "chore: base", { "script.py": "print(1)\n" });
    const result = runPolicy(repo, configPath, ["--tree"]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("FAIL python");
    expect(result.stdout).toContain("script.py:1");
  });
});

describe("bun-pin", () => {
  test("passes matching workflow pins and packageManager", () => {
    const { repo, configPath } = makeRepo();
    commit(repo, "chore: base", {
      ".github/workflows/ci.yml": "steps:\n  - uses: oven-sh/setup-bun@v2\n    with:\n      bun-version: 1.4.5\n",
      "package.json": JSON.stringify({ name: "fixture", packageManager: "bun@1.4.5" }, null, 2),
    });
    const result = runPolicy(repo, configPath, ["--tree"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("PASS bun-pin");
  });

  test("ignores a wrapper action that forwards bun-version as an input expression", () => {
    const { repo, configPath } = makeRepo();
    commit(repo, "chore: base", {
      ".github/actions/setup-bun/action.yml":
        "inputs:\n  bun-version:\n    required: true\nruns:\n  steps:\n    - uses: oven-sh/setup-bun@v2\n      with:\n        bun-version: ${{ inputs.bun-version }}\n",
    });
    const result = runPolicy(repo, configPath, ["--tree"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("PASS bun-pin");
  });

  test("fails a workflow pin mismatch", () => {
    const { repo, configPath } = makeRepo();
    commit(repo, "chore: base", {
      ".github/workflows/ci.yml": "steps:\n  - uses: oven-sh/setup-bun@v2\n    with:\n      bun-version: 1.4.4\n",
    });
    const result = runPolicy(repo, configPath, ["--tree"]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("FAIL bun-pin");
    expect(result.stdout).toContain(".github/workflows/ci.yml:4");
  });

  test("fails a packageManager mismatch", () => {
    const { repo, configPath } = makeRepo();
    commit(repo, "chore: base", {
      "package.json": JSON.stringify({ name: "fixture", packageManager: "bun@1.4.4" }, null, 2),
    });
    const result = runPolicy(repo, configPath, ["--tree"]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("FAIL bun-pin");
    expect(result.stdout).toContain("package.json");
    expect(result.stdout).toContain("bun@1.4.4");
  });
});

describe("public config hygiene", () => {
  test("the public policy.jsonc carries no hosts or guard sections (owner 12-15)", () => {
    const config = cloneConfig();
    expect(config.hosts).toBeUndefined();
    expect(config.guard).toBeUndefined();
  });
});

describe("secrets", () => {
  const FAKE_KEY_VALUE = "Zx9Qw3Er7Ty1Ui5Op2As4Df6Gh8Jk0Lm";
  const fakeKeyLine = `api_key = "${FAKE_KEY_VALUE}"\n`;
  const hasGitleaks = spawnSync("gitleaks", ["version"], { encoding: "utf8" }).status === 0;

  test("fails a synthetic key in the range and never prints the value", () => {
    if (!hasGitleaks) return;
    const { repo, configPath } = makeRepo();
    const base = commit(repo, "chore: base", { "README.md": "base\n" });
    commit(repo, "feat: add key", { "src/config.ts": fakeKeyLine });
    const result = runPolicy(repo, configPath, ["--range", `${base}..HEAD`]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("FAIL secrets");
    expect(result.stdout).toContain("src/config.ts:1");
    expect(result.stdout).toContain("secret detected");
    expect(result.output).not.toContain(FAKE_KEY_VALUE);
  });

  test("passes a clean range", () => {
    if (!hasGitleaks) return;
    const { repo, configPath } = makeRepo();
    const base = commit(repo, "chore: base", { "README.md": "base\n" });
    commit(repo, "docs: clean", { "README.md": "still clean\n" });
    const result = runPolicy(repo, configPath, ["--range", `${base}..HEAD`]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("PASS secrets");
  });

  test("cli test files are allowlisted for secret scanning", () => {
    if (!hasGitleaks) return;
    const { repo, configPath, config } = makeRepo();
    config.secrets.repoExceptions["sproutboat/test-cli"] =
      config.secrets.repoExceptions["sproutboat/cli"];
    writeFileSync(configPath, JSON.stringify(config, null, 2));
    const base = commit(repo, "chore: base", { "README.md": "base\n" });
    commit(repo, "test: fixture key", { "src/example.test.ts": fakeKeyLine });
    const result = runPolicy(repo, configPath, ["--range", `${base}..HEAD`], {
      repoName: "sproutboat/test-cli",
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("PASS secrets");
  });

  test("fails a gitleaks version mismatch", () => {
    const { repo, configPath } = makeRepo();
    commit(repo, "chore: base");
    const bin = join(repo, "..", "fake-bin");
    mkdirSync(bin, { recursive: true });
    const fake = join(bin, "gitleaks");
    writeFileSync(fake, "#!/bin/sh\necho 8.30.0\n");
    chmodSync(fake, 0o755);
    const result = runPolicy(repo, configPath, ["--tree"], {
      env: { PATH: `${bin}:${process.env.PATH ?? ""}` },
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("FAIL secrets");
    expect(result.stdout).toContain("does not match pinned 8.30.1");
  });

  test("fails when gitleaks is missing", () => {
    const { repo, configPath } = makeRepo();
    commit(repo, "chore: base");
    const result = runPolicy(repo, configPath, ["--tree"], { env: { PATH: "" } });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("FAIL secrets");
    expect(result.stdout).toContain("gitleaks is not installed");
  });
});

describe("toolchain-pins", () => {
  test("passes matching pins", () => {
    const { repo, configPath, config } = makeRepo();
    commit(repo, "chore: base", tsStackFiles(config, "sproutboat/cli"));
    const result = runPolicy(repo, configPath, ["--tree"], { repoName: "sproutboat/cli" });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("PASS toolchain-pins");
  });

  test("fails a caret typescript range with a fix message", () => {
    const { repo, configPath, config } = makeRepo();
    const files = tsStackFiles(config, "sproutboat/cli", {
      packageJson: { typescript: "^7.0.2" },
    });
    commit(repo, "chore: base", files);
    const result = runPolicy(repo, configPath, ["--tree"], { repoName: "sproutboat/cli" });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("FAIL toolchain-pins");
    expect(result.stdout).toContain("typescript is");
    expect(result.stdout).toContain("set typescript to 7.0.2 in package.json (repo pin)");
  });

  test("fails ikada oxfmt drift with a fix message", () => {
    const { repo, configPath, config } = makeRepo();
    const files = tsStackFiles(config, "sproutboat/ikada", {
      packageJson: { oxfmt: "0.66.0" },
    });
    commit(repo, "chore: base", files);
    const result = runPolicy(repo, configPath, ["--tree"], { repoName: "sproutboat/ikada" });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("FAIL toolchain-pins");
    expect(result.stdout).toContain("set oxfmt to 0.70.0 in package.json (repo pin)");
  });

  test("applies dated exceptions for packages oxlint and cloud oxfmt", () => {
    const packages = makeRepo();
    commit(
      packages.repo,
      "chore: base",
      tsStackFiles(packages.config, "sproutboat/packages", {
        packageJson: {
          typescript: "7.0.2",
          oxlint: "1.82.0",
          "@oxlint/plugins": "1.82.0",
        },
      }),
    );
    const packagesResult = runPolicy(packages.repo, packages.configPath, ["--tree"], {
      repoName: "sproutboat/packages",
    });
    expect(packagesResult.status).toBe(0);
    expect(packagesResult.stdout).toContain("PASS toolchain-pins");
    expect(packagesResult.stdout).not.toContain("FAIL toolchain-pins");

    const cloud = makeRepo();
    commit(
      cloud.repo,
      "chore: base",
      tsStackFiles(cloud.config, "sproutboat/cloud", { packageJson: { oxfmt: null } }),
    );
    const cloudResult = runPolicy(cloud.repo, cloud.configPath, ["--tree"], {
      repoName: "sproutboat/cloud",
    });
    expect(cloudResult.status).toBe(0);
    expect(cloudResult.stdout).toContain("PASS toolchain-pins");
    expect(cloudResult.stdout).not.toContain("FAIL toolchain-pins");
  });

  test("fails a missing pin outside the exceptions", () => {
    const { repo, configPath, config } = makeRepo();
    const files = tsStackFiles(config, "sproutboat/cli", { packageJson: { oxfmt: null } });
    commit(repo, "chore: base", files);
    const result = runPolicy(repo, configPath, ["--tree"], { repoName: "sproutboat/cli" });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("FAIL toolchain-pins");
    expect(result.stdout).toContain(
      'add "oxfmt": "0.70.0" to devDependencies in package.json (repo pin)',
    );
  });
});

describe("anti-slop", () => {
  test("passes with provenance and the floor count", () => {
    const { repo, configPath, config } = makeRepo();
    commit(repo, "chore: base", tsStackFiles(config, "sproutboat/cli"));
    const result = runPolicy(repo, configPath, ["--tree"], { repoName: "sproutboat/cli" });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("PASS anti-slop");
  });

  test("passes a count above the floor", () => {
    const { repo, configPath, config } = makeRepo();
    const files = tsStackFiles(config, "sproutboat/cli", { rulesCount: 16 });
    commit(repo, "chore: base", files);
    const result = runPolicy(repo, configPath, ["--tree"], { repoName: "sproutboat/cli" });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("PASS anti-slop");
  });

  test("fails missing PROVENANCE with a fix message", () => {
    const { repo, configPath, config } = makeRepo();
    const files = tsStackFiles(config, "sproutboat/cli", { skipProvenance: true });
    commit(repo, "chore: base", files);
    const result = runPolicy(repo, configPath, ["--tree"], { repoName: "sproutboat/cli" });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("FAIL anti-slop");
    expect(result.stdout).toContain(
      "add tools/oxlint/anti-slop/PROVENANCE.md naming the upstream anti-slop commit",
    );
  });

  test("fails PROVENANCE without a 40-char commit", () => {
    const { repo, configPath, config } = makeRepo();
    const files = tsStackFiles(config, "sproutboat/cli", {
      provenance: "# Provenance\n\n- Revision: 1234567\n",
    });
    commit(repo, "chore: base", files);
    const result = runPolicy(repo, configPath, ["--tree"], { repoName: "sproutboat/cli" });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("FAIL anti-slop");
    expect(result.stdout).toContain("40 hex characters");
  });

  test("fails a count below the floor with a fix message", () => {
    const { repo, configPath, config } = makeRepo();
    const files = tsStackFiles(config, "sproutboat/cli", { rulesCount: 14 });
    commit(repo, "chore: base", files);
    const result = runPolicy(repo, configPath, ["--tree"], { repoName: "sproutboat/cli" });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("FAIL anti-slop");
    expect(result.stdout).toContain(
      "14 anti-slop rules enabled, floor is 15; enable 1 more anti-slop rule in .oxlintrc.json",
    );
  });
});

describe("effect-imports", () => {
  test("allows cloud infra and the effect-island pilot module", () => {
    const { repo, configPath, config } = makeRepo();
    const files = {
      ...tsStackFiles(config, "sproutboat/cloud"),
      "infra/stack.ts": 'import { Effect } from "effect";\n',
      "dashboard/src/effect-island/logs.ts": 'import { Schema } from "@effect/platform-bun";\n',
    };
    commit(repo, "chore: base", files);
    const result = runPolicy(repo, configPath, ["--tree"], { repoName: "sproutboat/cloud" });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("PASS effect-imports");
  });

  test("fails a cloud effect import outside the allowed paths and names spike 026", () => {
    const { repo, configPath, config } = makeRepo();
    const files = {
      ...tsStackFiles(config, "sproutboat/cloud"),
      "dashboard/src/other.ts": 'import { Effect } from "effect";\n',
    };
    commit(repo, "chore: base", files);
    const result = runPolicy(repo, configPath, ["--tree"], { repoName: "sproutboat/cloud" });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("FAIL effect-imports");
    expect(result.stdout).toContain("dashboard/src/other.ts:1");
    expect(result.stdout).toContain("spike 026 (3 shims, F4, +99 functions, 1.5 GB compile)");
    expect(result.stdout).toContain("remove it from dashboard/src/other.ts");
  });

  test("allows the sproutd Bun benchmark Alchemy stacks and keeps other sproutd paths forbidden", () => {
    const { repo, configPath } = makeRepo();
    commit(repo, "chore: base", {
      "benchmarks/release/alchemy/stack.ts": 'import * as Effect from "effect/Effect";\n',
      "benchmarks/release/alchemy/rivet-stack.ts": 'import * as Schedule from "effect/Schedule";\n',
    });
    const ok = runPolicy(repo, configPath, ["--tree"], { repoName: "sproutboat/sproutd" });
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain("PASS effect-imports");

    const badBase = git(repo, ["rev-parse", "HEAD"]).stdout.trim();
    commit(repo, "chore: leak", { "src/daemon.ts": 'import { Effect } from "effect";\n' });
    const bad = runPolicy(repo, configPath, ["--range", `${badBase}..HEAD`], { repoName: "sproutboat/sproutd" });
    expect(bad.status).toBe(1);
    expect(bad.stdout).toContain("FAIL effect-imports");
    expect(bad.stdout).toContain("src/daemon.ts:1");
  });

  test("ignores the packages emit fixture that bundles Effect for tests", () => {
    const { repo, configPath, config } = makeRepo();
    const files = {
      ...tsStackFiles(config, "sproutboat/packages"),
      "packages/emit/test/fixtures/alchemy-v2/Api.js": 'const e = require("effect");\n',
    };
    commit(repo, "chore: base", files);
    const result = runPolicy(repo, configPath, ["--tree"], { repoName: "sproutboat/packages" });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("PASS effect-imports");
  });

  test("fails an effect import in packages runtime prelude", () => {
    const { repo, configPath, config } = makeRepo();
    const files = {
      ...tsStackFiles(config, "sproutboat/packages"),
      "packages/runtime/src/native-fetch-prelude.js": 'const e = require("effect");\n',
    };
    commit(repo, "chore: base", files);
    const result = runPolicy(repo, configPath, ["--tree"], { repoName: "sproutboat/packages" });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("FAIL effect-imports");
    expect(result.stdout).toContain("packages/runtime/src/native-fetch-prelude.js:1");
    expect(result.stdout).toContain("Porffor-compiled code");
    expect(result.stdout).toContain("spike 026 (3 shims, F4, +99 functions, 1.5 GB compile)");
  });
});

describe("effect-versions", () => {
  test("passes matching cloud infra effect and alchemy pins", () => {
    const { repo, configPath, config } = makeRepo();
    commit(repo, "chore: base", tsStackFiles(config, "sproutboat/cloud"));
    const result = runPolicy(repo, configPath, ["--tree"], { repoName: "sproutboat/cloud" });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("PASS effect-versions");
  });

  test("fails mismatched effect and alchemy versions with fix messages", () => {
    const { repo, configPath, config } = makeRepo();
    const files = tsStackFiles(config, "sproutboat/cloud", {
      infraPackage: {
        name: "fixture-infra",
        private: true,
        dependencies: {
          "@alchemy.run/aws": "2.0.0-beta.87",
          "@effect/platform-bun": "4.1.4",
          alchemy: "2.0.0-beta.87",
          effect: "4.1.4",
        },
      },
    });
    commit(repo, "chore: base", files);
    const result = runPolicy(repo, configPath, ["--tree"], { repoName: "sproutboat/cloud" });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("FAIL effect-versions");
    expect(result.stdout).toContain("set effect to ~4.2.0 in infra/package.json to match the fork");
    expect(result.stdout).toContain("set alchemy to 2.0.0-beta.88 in infra/package.json to match the fork");
  });

  test("fails a missing cloud infra manifest", () => {
    const { repo, configPath, config } = makeRepo();
    const files = tsStackFiles(config, "sproutboat/cloud", { skipInfra: true });
    commit(repo, "chore: base", files);
    const result = runPolicy(repo, configPath, ["--tree"], { repoName: "sproutboat/cloud" });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("FAIL effect-versions");
    expect(result.stdout).toContain("add infra/package.json with effect ~4.2.x and alchemy 2.0.0-beta.88");
  });
});

describe("staged and report-only modes", () => {
  test("staged mode catches a staged em dash before commit", () => {
    const { repo, configPath } = makeRepo();
    commit(repo, "chore: base", { "docs/a.md": "clean\n" });
    writeFiles(repo, { "docs/a.md": `clean\nbad ${EM_DASH}\n` });
    git(repo, ["add", "-A"]);
    const result = runPolicy(repo, configPath, ["--staged"]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("FAIL em-dash");
    expect(result.stdout).toContain("docs/a.md:2");
  });

  test("staged mode passes a clean staged change", () => {
    const { repo, configPath } = makeRepo();
    commit(repo, "chore: base", { "docs/a.md": "clean\n" });
    writeFiles(repo, { "docs/a.md": "clean\nstill clean\n" });
    git(repo, ["add", "-A"]);
    const result = runPolicy(repo, configPath, ["--staged"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("PASS em-dash");
  });

  test("report-only exits 0 with findings", () => {
    const { repo, configPath } = makeRepo();
    const base = commit(repo, "chore: base", { "docs/a.md": "clean\n" });
    commit(repo, "docs: bad", { "docs/a.md": `clean\nbad ${EM_DASH}\n` });
    const result = runPolicy(repo, configPath, ["--range", `${base}..HEAD`, "--report-only"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("FAIL em-dash");
    expect(result.stdout).toContain("Report only; exit 0.");
  });
});
