import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";

function git(args) {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

const args = new Map(process.argv.slice(2).map((item) => {
  const separator = item.indexOf("=");
  return separator >= 0 ? [item.slice(0, separator), item.slice(separator + 1)] : [item, "true"];
}));
const tag = String(args.get("--tag") ?? "");
const previous = String(args.get("--previous") ?? "");
const repository = process.env.GITHUB_REPOSITORY ?? "";

const range = previous ? `${previous}..${tag}` : tag;
let commits = "";
try {
  commits = git(["log", "--reverse", "--date=iso-strict", "--format=%H%x1f%an%x1f%ae%x1f%s%x1f%b%x00", range]);
} catch (error) {
  console.error(`Unable to analyze git range '${range}'.`);
  throw error;
}

const records = commits ? commits.split("\0").filter(Boolean).map((line) => {
  const [sha, author, email, subject, body] = line.split("\x1f");
  return { sha, author, email, subject, body: body ?? "" };
}) : [];

const categories = {
  breaking: [],
  features: [],
  fixes: [],
  performance: [],
  security: [],
  contributors: new Map(),
};

let generatedPrNumbers = null;
if (repository && previous) {
  const generated = spawnSync("gh", [
    "api",
    "--method", "POST",
    `repos/${repository}/releases/generate-notes`,
    "--field", `tag_name=${tag}`,
    ...(previous ? ["--field", `previous_tag_name=${previous}`] : []),
  ], { encoding: "utf8" });
  if (generated.status === 0) {
    try {
      const generatedBody = JSON.parse(generated.stdout || "{}").body ?? "";
      generatedPrNumbers = new Set(
        [
          ...[...generatedBody.matchAll(/\(#(\d+)\)/gu)].map((match) => Number(match[1])),
          ...[...generatedBody.matchAll(/\/pull\/(\d+)\b/gu)].map((match) => Number(match[1])),
        ],
      );
    } catch (error) {
      console.warn(`Could not parse GitHub-generated release notes: ${error.message}`);
    }
  } else {
    console.warn(
      `GitHub-generated release notes unavailable; using Git history and available PR metadata. ` +
      `${generated.stderr?.trim() || "gh api returned no details."}`,
    );
  }
}

for (const commit of records) {
  const text = `${commit.subject}\n${commit.body}`;
  categories.contributors.set(commit.author, commit.email);
  if (/(^|[\r\n])(BREAKING CHANGE|BREAKING-CHANGE):/u.test(text) ||
      /^[a-z]+(?:\([^)]*\))?!:/iu.test(commit.subject)) {
    categories.breaking.push(commit);
  }
  if (/^feat(?:\([^)]*\))?!?:/iu.test(commit.subject)) categories.features.push(commit);
  else if (/^fix(?:\([^)]*\))?!?:/iu.test(commit.subject) ||
           /\bsecurity\b/iu.test(commit.subject) || /\bCVE-\d+-\d+\b/iu.test(commit.subject)) categories.fixes.push(commit);
  if (/^perf(?:\([^)]*\))?!?:/iu.test(commit.subject)) categories.performance.push(commit);
  if (/^sec(?:\([^)]*\))?!?:/iu.test(commit.subject) ||
      /\bsecurity\b/iu.test(commit.subject) || /\bCVE-\d+-\d+\b/iu.test(commit.subject)) categories.security.push(commit);
}

const dedupe = (items) => [...new Map(items.map((item) => [item.sha, item])).values()];
const formatCommit = (item) => `- ${item.subject.replace(/^[a-z]+(?:\([^)]*\))?!?:\s*/iu, "")} (${item.sha.slice(0, 7)})`;
const section = (title, items) => items.length ? `\n### ${title}\n\n${dedupe(items).map(formatCommit).join("\n")}\n` : "";

let markdown = `# ${tag}\n\n`;
markdown += previous
  ? "## Highlights\n\nChanges in this release are summarized from conventional commits and repository history.\n"
  : "## Highlights\n\nInitial release. The following changes are available in this release.\n";

markdown += section("Breaking changes", categories.breaking);
markdown += section("Security fixes", categories.security);
markdown += section("Features", categories.features);
markdown += section("Bug fixes", categories.fixes);
markdown += section("Performance improvements", categories.performance);

const internal = records.filter((item) =>
  /^(?:docs|chore|build|ci|test|refactor)(?:\([^)]*\))?!?:/iu.test(item.subject));
if (records.length === 0) markdown += "\nNo commits were detected in the comparison range.\n";
if (internal.length === 1) markdown += "\nOne internal or documentation-only commit was excluded from the public summary.\n";
if (internal.length > 1) markdown += `\n${internal.length} internal, dependency, test, or documentation-only commits were excluded from the public summary.\n`;

if (categories.contributors.size) {
  markdown += "\n## Contributors\n\n";
  markdown += [...categories.contributors.keys()].sort((a, b) => a.localeCompare(b)).map((name) => `- ${name}`).join("\n");
  markdown += "\n";
}

if (repository) {
  let prs = [];
  if (generatedPrNumbers) {
    for (const number of generatedPrNumbers) {
      const prResult = spawnSync("gh", [
        "pr", "view", String(number), "--repo", repository,
        "--json", "number,title,author,mergeCommit",
      ], { encoding: "utf8" });
      if (prResult.status === 0) {
        prs.push(JSON.parse(prResult.stdout || "{}"));
      } else {
        console.warn(`Could not load merged pull request #${number}: ${prResult.stderr?.trim() || "gh returned no details."}`);
      }
    }
  } else {
    const prResult = spawnSync("gh", [
      "pr", "list", "--repo", repository, "--state", "merged", "--limit", "1000",
      "--json", "number,title,author,mergeCommit",
    ], { encoding: "utf8" });
    if (prResult.status === 0) {
      prs = JSON.parse(prResult.stdout || "[]");
      if (prs.length >= 1000) {
        console.warn("Merged pull request fallback reached its 1000-entry limit; some PR metadata may be omitted.");
      }
    } else {
      console.warn(`Could not list merged pull requests: ${prResult.stderr?.trim() || "gh returned no details."}`);
    }
  }
  if (prs.length) {
    const mergedCommitShas = new Set(records.map((item) => item.sha));
    const relevantPrs = prs
      .filter((pr) => pr.mergeCommit?.oid)
      .filter((pr) => generatedPrNumbers
        ? generatedPrNumbers.has(pr.number)
        : mergedCommitShas.has(pr.mergeCommit.oid) ||
          records.some((item) => pr.title && pr.title.includes(item.subject)));
    const uniquePrs = [...new Map(relevantPrs.map((pr) => [pr.number, pr])).values()];
    if (uniquePrs.length) {
      markdown += "\n## Merged pull requests\n\n";
      markdown += uniquePrs.map((pr) => {
        const author = pr.author?.login ? ` by @${pr.author.login}` : "";
        return `- #${pr.number} ${pr.title}${author}`;
      }).join("\n");
      markdown += "\n";
    }
  }
}

if (repository) {
  const changelogUrl = previous
    ? `https://github.com/${repository}/compare/${previous}...${tag}`
    : `https://github.com/${repository}/tree/${tag}`;
  markdown += `\n## Full changelog\n\n[${previous ? `Compare ${previous} with ${tag}` : `Browse ${tag}`}](${changelogUrl})\n`;
}

fs.writeFileSync("release-notes.md", markdown);
