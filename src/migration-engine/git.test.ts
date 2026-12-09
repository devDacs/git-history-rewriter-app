import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runProcess } from "./process";
import {
  createBundle,
  createWorkingClone,
  createZip,
  inspectRepository,
  rewriteHistory,
  validateDateConfiguration,
  validateIdentityMappings,
  validateRepositoryUrl,
  validateReplacement,
  verifyMigration,
  pushToDestination,
} from "./git";
import { IdentityMapping } from "../shared/contracts";

const temporaryRoots: string[] = [];
let sourceRepository: string;

async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv) {
  const result = await runProcess("git", ["-C", cwd, ...args], { env });
  if (result.exitCode !== 0) throw new Error(result.stderr || `git ${args.join(" ")}`);
  return result.stdout.trim();
}

async function commit(
  cwd: string,
  file: string,
  content: string,
  authorName: string,
  authorEmail: string,
  committerName: string,
  committerEmail: string,
  authorDate: string,
  committerDate: string,
  message: string,
) {
  await fs.promises.writeFile(path.join(cwd, file), content);
  await git(cwd, ["add", file]);
  await git(cwd, [
    "-c", `user.name=${committerName}`, "-c", `user.email=${committerEmail}`,
    "commit", "-m", message, `--author=${authorName} <${authorEmail}>`,
  ], {
    ...process.env,
    GIT_AUTHOR_DATE: authorDate,
    GIT_COMMITTER_DATE: committerDate,
  });
}

async function commitDates(cwd: string): Promise<Map<string, { author: string; committer: string }>> {
  const output = await git(cwd, [
    "log", "--all", "--format=%s%x1f%aI%x1f%cI",
  ]);
  return new Map(output.split(/\r?\n/u).filter(Boolean).map((line) => {
    const [subject, author, committer] = line.split("\x1f");
    return [subject, { author, committer }];
  }));
}

async function createFixture(): Promise<string> {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "git-rewriter-fixture-"));
  temporaryRoots.push(root);
  await git(root, ["init", "-b", "main"]);
  await git(root, ["config", "user.name", "Fixture"]);
  await git(root, ["config", "user.email", "fixture@example.com"]);

  await commit(root, "README.md", "root\n", "Alpha", "alpha@example.com",
    "Build Service", "service@example.com", "2020-01-02T03:04:05+0000",
    "2021-02-03T04:05:06+0000", "root by Alpha");
  await git(root, ["tag", "v-lightweight"]);

  await git(root, ["checkout", "-b", "feature/side"]);
  await commit(root, "feature.txt", "feature\n", "Beta", "beta@example.com",
    "Alpha", "alpha@example.com", "2021-03-04T05:06:07+0000",
    "2023-04-05T06:07:08+0000", "feature by Beta");
  await git(root, ["tag", "-a", "v-annotated", "-m", "annotated release"]);

  await git(root, ["checkout", "main"]);
  await commit(root, "main.txt", "main\n", "Gamma", "gamma@example.com",
    "Build Service", "service@example.com", "2023-05-06T07:08:09+0000",
    "2021-06-07T08:09:10+0000", "main by Gamma");
  await git(root, [
    "-c", "user.name=Merge Bot", "-c", "user.email=merge@example.com",
    "merge", "--no-ff", "feature/side", "-m", "merge side",
  ], { ...process.env, GIT_AUTHOR_DATE: "2024-07-08T09:10:11+0000",
    GIT_COMMITTER_DATE: "2024-07-08T09:10:12+0000" });
  await git(root, ["branch", "release-line"]);
  return root;
}

const mappings: IdentityMapping[] = [
  {
    existingName: "Alpha",
    existingEmail: "alpha@example.com",
    replacementName: "Élodie",
    replacementEmail: "elodie@example.net",
    applyToAuthor: true,
    applyToCommitter: false,
  },
  {
    existingName: "Build Service",
    existingEmail: "service@example.com",
    replacementName: "CI Service",
    replacementEmail: "ci@example.net",
    applyToAuthor: false,
    applyToCommitter: true,
  },
];

beforeAll(async () => {
  const filterRepo = await runProcess("git", ["filter-repo", "--version"], { timeoutMs: 10_000 });
  if (filterRepo.exitCode !== 0) {
    throw new Error("git-filter-repo is required for integration tests. Install it with `python3 -m pip install --user git-filter-repo`.");
  }
  sourceRepository = await createFixture();
}, 60_000);

afterAll(async () => {
  await Promise.all(temporaryRoots.map((root) => fs.promises.rm(root, { recursive: true, force: true })));
});

describe("input validation", () => {
  it("accepts only GitHub HTTPS or SSH URLs and rejects embedded credentials", () => {
    expect(validateRepositoryUrl("https://github.com/example/project.git")).toBeUndefined();
    expect(validateRepositoryUrl("git@github.com:example/project.git")).toBeUndefined();
    expect(validateRepositoryUrl("git@other.example:example/project.git")).toBeDefined();
    expect(validateRepositoryUrl("https://user:token@github.com/example/project.git")).toContain("Credentials");
    expect(validateRepositoryUrl("file:///tmp/repo")).toBeDefined();
    expect(validateRepositoryUrl("https://example.com/repo.git")).toBeDefined();
  });

  it("validates replacement identities and date modes", () => {
    expect(validateReplacement(mappings[0])).toBeUndefined();
    expect(validateReplacement({
      ...mappings[0], replacementName: "", replacementEmail: "invalid",
      applyToAuthor: false, applyToCommitter: false,
    })).toBeDefined();
    expect(validateIdentityMappings([
      mappings[0],
      { ...mappings[1], replacementName: "Élodie", replacementEmail: "elodie@example.net" },
    ])).toContain("same replacement identity");
    expect(validateDateConfiguration({ mode: "preserve", author: true, committer: true })).toBeUndefined();
    expect(validateDateConfiguration({
      mode: "older-than", cutoffDate: "2022-01-01T00:00:00Z",
      targetDate: "2025-01-01T10:00:00+05:30", author: true, committer: true,
    })).toBeUndefined();
  });
});

describe("real Git history rewriting", () => {
  it("rewrites selected author and committer fields independently while preserving other identities, refs, and dates", async () => {
    const sourceHead = await git(sourceRepository, ["rev-parse", "HEAD"]);
    const sourceBranches = await git(sourceRepository, ["branch", "--format=%(refname:short)"]);
    const sourceTags = await git(sourceRepository, ["tag", "--list"]);
    const originalDates = await commitDates(sourceRepository);
    const workingCopy = await createWorkingClone({ kind: "local", path: sourceRepository });
    temporaryRoots.push(path.dirname(workingCopy));

    await rewriteHistory(workingCopy, mappings, { mode: "preserve", author: true, committer: true });

    const inspection = await inspectRepository(workingCopy);
    expect(inspection.authorIdentities.some((identity) => identity.name === "Élodie")).toBe(true);
    expect(inspection.authorIdentities.some((identity) => identity.name === "Alpha")).toBe(false);
    expect(inspection.committerIdentities.some((identity) => identity.name === "Alpha")).toBe(true);
    expect(inspection.committerIdentities.some((identity) => identity.name === "CI Service")).toBe(true);
    expect(inspection.committerIdentities.some((identity) => identity.name === "Build Service")).toBe(false);
    expect(inspection.authorIdentities.some((identity) => identity.name === "Gamma")).toBe(true);
    expect(inspection.authorIdentities.some((identity) => identity.name === "Beta")).toBe(true);

    const afterDates = await commitDates(workingCopy);
    for (const [subject, dates] of originalDates) expect(afterDates.get(subject)).toEqual(dates);
    expect((await git(workingCopy, ["branch", "--format=%(refname:short)"])).split("\n"))
      .toEqual(expect.arrayContaining(sourceBranches.split("\n")));
    expect((await git(workingCopy, ["tag", "--list"])).split("\n"))
      .toEqual(expect.arrayContaining(sourceTags.split("\n")));
    expect(await git(workingCopy, ["cat-file", "-t", "refs/tags/v-annotated"])).toBe("tag");
    expect((await git(workingCopy, ["rev-list", "--parents", "--all"])).split("\n")
      .some((line) => line.split(" ").length === 3)).toBe(true);

    const verification = await verifyMigration(workingCopy, await inspectRepository(sourceRepository), mappings);
    expect(verification.fsckPassed).toBe(true);
    expect(verification.errors).toEqual([]);
    expect(await git(sourceRepository, ["rev-parse", "HEAD"])).toBe(sourceHead);
    expect((await git(sourceRepository, ["branch", "--format=%(refname:short)"]))).toBe(sourceBranches);
    expect((await git(sourceRepository, ["tag", "--list"]))).toBe(sourceTags);
  }, 15_000);

  it("rewrites dates independently by field and cutoff while preserving timezone offsets", async () => {
    const workingCopy = await createWorkingClone({ kind: "local", path: sourceRepository });
    temporaryRoots.push(path.dirname(workingCopy));
    const original = await commitDates(workingCopy);
    await rewriteHistory(workingCopy, [], {
      mode: "older-than",
      cutoffDate: "2022-01-01T00:00:00Z",
      targetDate: "2025-01-01T10:00:00+05:30",
      author: true,
      committer: true,
    });
    const rewritten = await commitDates(workingCopy);
    const target = "2025-01-01T10:00:00+05:30";
    expect(rewritten.get("root by Alpha")?.author).toBe(target);
    expect(rewritten.get("root by Alpha")?.committer).toBe(target);
    expect(rewritten.get("feature by Beta")?.author).toBe(target);
    expect(rewritten.get("feature by Beta")?.committer).toBe(original.get("feature by Beta")?.committer);
    expect(rewritten.get("main by Gamma")?.author).toBe(original.get("main by Gamma")?.author);
    expect(rewritten.get("main by Gamma")?.committer).toBe(target);
    expect(rewritten.get("merge side")).toEqual(original.get("merge side"));
  });

  it("supports rewriting only all author dates without changing committer dates", async () => {
    const workingCopy = await createWorkingClone({ kind: "local", path: sourceRepository });
    temporaryRoots.push(path.dirname(workingCopy));
    const original = await commitDates(workingCopy);
    await rewriteHistory(workingCopy, [], {
      mode: "rewrite-all",
      targetDate: "2025-01-01T10:00:00+05:30",
      author: true,
      committer: false,
    });
    const rewritten = await commitDates(workingCopy);
    for (const [subject, dates] of original) {
      expect(rewritten.get(subject)?.author).toBe("2025-01-01T10:00:00+05:30");
      expect(rewritten.get(subject)?.committer).toBe(dates.committer);
    }
  });

  it("does not mutate source repositories when a rewrite is rejected or cancelled before execution", async () => {
    const sourceHead = await git(sourceRepository, ["rev-parse", "HEAD"]);
    const workingCopy = await createWorkingClone({ kind: "local", path: sourceRepository });
    temporaryRoots.push(path.dirname(workingCopy));
    await expect(rewriteHistory(workingCopy, mappings, {
      mode: "older-than", cutoffDate: "bad-date", targetDate: "2025-01-01",
      author: true, committer: true,
    })).rejects.toThrow("cutoff date is invalid");
    await expect(rewriteHistory(workingCopy, [{
      ...mappings[0], replacementName: "Beta", replacementEmail: "beta@example.com",
    }], { mode: "preserve", author: true, committer: true }))
      .rejects.toThrow("Replacement author identity already exists");
    expect(await git(sourceRepository, ["rev-parse", "HEAD"])).toBe(sourceHead);

    const controller = new AbortController();
    controller.abort();
    const tempBefore = (await fs.promises.readdir(os.tmpdir()))
      .filter((name) => name.startsWith("git-history-rewriter-")).length;
    await expect(createWorkingClone({ kind: "local", path: sourceRepository }, controller.signal))
      .rejects.toThrow("cancelled");
    const tempAfter = (await fs.promises.readdir(os.tmpdir()))
      .filter((name) => name.startsWith("git-history-rewriter-")).length;
    expect(tempAfter).toBe(tempBefore);
    expect(await git(sourceRepository, ["rev-parse", "HEAD"])).toBe(sourceHead);
  });
});

describe("bundle and ZIP exports", () => {
  it("verifies and imports a bundle containing all refs and history", async () => {
    const workingCopy = await createWorkingClone({ kind: "local", path: sourceRepository });
    temporaryRoots.push(path.dirname(workingCopy));
    await rewriteHistory(workingCopy, mappings, { mode: "preserve", author: true, committer: true });
    const bundlePath = path.join(path.dirname(workingCopy), "verified.bundle");
    await createBundle(workingCopy, bundlePath);
    const bundleVerification = await runProcess("git", ["bundle", "verify", bundlePath]);
    expect(bundleVerification.exitCode).toBe(0);

    const importedPath = path.join(path.dirname(workingCopy), "bundle-import");
    const clone = await runProcess("git", ["clone", bundlePath, importedPath]);
    expect(clone.exitCode).toBe(0);
    expect((await git(importedPath, ["branch", "-r", "--format=%(refname:short)"])))
      .toContain("feature/side");
    expect((await git(importedPath, ["tag", "--list"]))).toContain("v-annotated");
    expect(Number(await git(importedPath, ["rev-list", "--all", "--count"]))).toBe(4);
  });

  it("creates a ZIP with project files and no Git metadata", async () => {
    const workingCopy = await createWorkingClone({ kind: "local", path: sourceRepository });
    temporaryRoots.push(path.dirname(workingCopy));
    const zipPath = path.join(path.dirname(workingCopy), "project.zip");
    await createZip(workingCopy, zipPath);
    const python = process.platform === "win32" ? "py" : "python3";
    const listing = await runProcess(python, [
      "-c",
      "import sys, zipfile; print('\\n'.join(zipfile.ZipFile(sys.argv[1]).namelist()))",
      zipPath,
    ]);
    expect(listing.exitCode).toBe(0);
    expect(listing.stdout).toContain("README.md");
    expect(listing.stdout).not.toMatch(/(^|\/)\.git(\/|$)/u);
    const appSource = await fs.promises.readFile(
      path.resolve("src/renderer/src/App.tsx"), "utf8",
    );
    expect(appSource).toContain("A ZIP contains the project files, not the Git history");
  });

  it("pushes to a safe local test destination, rejects existing refs without confirmation, and permits explicit force", async () => {
    const source = await createWorkingClone({ kind: "local", path: sourceRepository });
    temporaryRoots.push(path.dirname(source));
    await rewriteHistory(source, mappings, { mode: "preserve", author: true, committer: true });

    const remotePath = path.join(path.dirname(source), "destination.git");
    await git(path.dirname(source), ["init", "--bare", remotePath]);
    const configKeys = ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"] as const;
    const prior = configKeys.map((key) => process.env[key]);
    process.env.GIT_CONFIG_COUNT = "1";
    process.env.GIT_CONFIG_KEY_0 = `url.file://${remotePath}.insteadOf`;
    process.env.GIT_CONFIG_VALUE_0 = "https://github.com/ghr-test/safe.git";
    const destinationUrl = "https://github.com/ghr-test/safe.git";
    try {
      await pushToDestination(source, destinationUrl, false);
      expect(await git(remotePath, ["rev-parse", "refs/heads/main"])).toBe(
        await git(source, ["rev-parse", "refs/heads/main"]),
      );
      await expect(pushToDestination(source, destinationUrl, false))
        .rejects.toThrow("not empty");

      const competing = path.join(path.dirname(source), "competing");
      await git(path.dirname(source), ["init", "-b", "main", competing]);
      await fs.promises.writeFile(path.join(competing, "different.txt"), "different\n");
      await git(competing, ["add", "different.txt"]);
      await git(competing, [
        "-c", "user.name=Other", "-c", "user.email=other@example.com",
        "commit", "-m", "competing history",
      ]);
      await git(competing, ["push", "--force", remotePath, "main"]);
      await expect(pushToDestination(source, destinationUrl, false))
        .rejects.toThrow("not empty");
      await pushToDestination(source, destinationUrl, true);
      expect(await git(remotePath, ["rev-parse", "refs/heads/main"])).toBe(
        await git(source, ["rev-parse", "refs/heads/main"]),
      );
      expect(await runProcess("git", ["--git-dir", remotePath, "show-ref", "--verify", "refs/heads/feature/side"]))
        .toMatchObject({ exitCode: 0 });

      process.env.GIT_CONFIG_KEY_0 = `url.file://${path.dirname(source)}/.insteadOf`;
      process.env.GIT_CONFIG_VALUE_0 = "https://github.com/ghr-test/";
      await expect(pushToDestination(
        source,
        "https://github.com/ghr-test/missing-destination.git",
        false,
      )).rejects.toThrow("Destination is not accessible");
    } finally {
      configKeys.forEach((key, index) => {
        if (prior[index] === undefined) delete process.env[key];
        else process.env[key] = prior[index];
      });
    }
  });
});
