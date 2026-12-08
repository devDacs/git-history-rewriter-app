import { execFileSync } from "node:child_process";
import fs from "node:fs";

function git(args) {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function fail(message) {
  console.error(`::error::${message}`);
  process.exit(1);
}

const semver =
  /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;

function parseSemver(tag) {
  const match = semver.exec(tag);
  if (!match) return null;
  const [major, minor, patch] = tag.slice(1).split("-")[0].split("+")[0].split(".").map(BigInt);
  const prerelease = match[4]?.split(".") ?? [];
  return { tag, major, minor, patch, prerelease };
}

function compareNumericStrings(a, b) {
  if (a.length !== b.length) return a.length < b.length ? -1 : 1;
  return a === b ? 0 : a < b ? -1 : 1;
}

function compareIdentifiers(a, b) {
  const aNumeric = /^\d+$/u.test(a);
  const bNumeric = /^\d+$/u.test(b);
  if (aNumeric && bNumeric) return compareNumericStrings(a, b);
  if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
  return a === b ? 0 : a < b ? -1 : 1;
}

function compareSemver(a, b) {
  for (const key of ["major", "minor", "patch"]) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  }
  if (!a.prerelease.length && !b.prerelease.length) return 0;
  if (!a.prerelease.length) return 1;
  if (!b.prerelease.length) return -1;
  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    if (a.prerelease[index] === undefined) return -1;
    if (b.prerelease[index] === undefined) return 1;
    const compared = compareIdentifiers(a.prerelease[index], b.prerelease[index]);
    if (compared !== 0) return compared;
  }
  return 0;
}

function latestUnambiguous(candidates, kind) {
  const sorted = [...candidates].sort(compareSemver);
  const latest = sorted.at(-1);
  if (!latest) return null;
  const tied = sorted.filter((candidate) => compareSemver(candidate, latest) === 0);
  if (new Set(tied.map((candidate) => candidate.tag)).size > 1) {
    fail(`Ambiguous ${kind} release history: ${tied.map((candidate) => candidate.tag).join(", ")} have equal SemVer precedence.`);
  }
  return latest;
}

const tagArg = process.argv.find((arg) => arg.startsWith("--tag="))?.slice("--tag=".length);
const tag = tagArg || process.env.RELEASE_TAG;
if (!tag) fail("A release tag is required.");

const current = parseSemver(tag);
if (!current) fail(`Invalid release tag '${tag}'. Expected vMAJOR.MINOR.PATCH with optional SemVer prerelease.`);

const packageJson = JSON.parse(fs.readFileSync("package.json", "utf8"));
const packageTag = `v${packageJson.version}`;
if (tag !== packageTag) {
  fail(`Tag/package version mismatch: '${tag}' does not match package.json version '${packageJson.version}'.`);
}

const lockJson = JSON.parse(fs.readFileSync("package-lock.json", "utf8"));
const lockVersion = lockJson.packages?.[""]?.version ?? lockJson.version;
if (lockVersion !== packageJson.version) {
  fail(`package-lock.json version '${lockVersion ?? "(missing)"}' does not match package.json version '${packageJson.version}'.`);
}

let tagCommit;
try {
  tagCommit = git(["rev-parse", `${tag}^{commit}`]);
} catch {
  fail(`Tag '${tag}' does not exist in the checked-out repository.`);
}

let mainRef = "refs/remotes/origin/main";
try {
  git(["rev-parse", "--verify", mainRef]);
} catch {
  mainRef = "refs/heads/main";
  try {
    git(["rev-parse", "--verify", mainRef]);
  } catch {
    fail("The main branch could not be resolved.");
  }
}

try {
  execFileSync("git", ["merge-base", "--is-ancestor", tagCommit, mainRef], { stdio: "ignore" });
} catch {
  fail(`Tag '${tag}' points to commit ${tagCommit}, which is not reachable from main.`);
}

const tags = git(["tag", "--merged", mainRef, "--list"])
  .split(/\r?\n/u)
  .filter(Boolean)
  .map(parseSemver)
  .filter(Boolean);
const equalPrecedenceTags = tags.filter((candidate) =>
  candidate.tag !== tag && compareSemver(candidate, current) === 0);
if (equalPrecedenceTags.length) {
  fail(`Tag '${tag}' has equal SemVer precedence with existing tag(s): ${equalPrecedenceTags.map((candidate) => candidate.tag).join(", ")}.`);
}

let previous = null;
if (current.prerelease.length) {
  const sameLinePrereleases = tags
    .filter((candidate) => candidate.prerelease.length &&
      candidate.major === current.major &&
      candidate.minor === current.minor &&
      candidate.patch === current.patch &&
      compareSemver(candidate, current) < 0);
  previous = latestUnambiguous(sameLinePrereleases, "prerelease") ??
    latestUnambiguous(
      tags.filter((candidate) => !candidate.prerelease.length && compareSemver(candidate, current) < 0),
      "stable",
    );
} else {
  previous = latestUnambiguous(
    tags.filter((candidate) => !candidate.prerelease.length && compareSemver(candidate, current) < 0),
    "stable",
  );
}

const prerelease = current.prerelease.length > 0;
const outputs = {
  tag,
  version: packageJson.version,
  commit: tagCommit,
  previous_tag: previous?.tag ?? "",
  is_prerelease: String(prerelease),
  is_initial: String(previous === null),
  branch: "main",
};

for (const [key, value] of Object.entries(outputs)) {
  console.log(`${key}=${value}`);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
}
