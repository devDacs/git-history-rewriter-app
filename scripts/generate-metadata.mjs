import { execFileSync } from "node:child_process";
import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";

const arg = (name) => process.argv.find((item) => item.startsWith(`${name}=`))?.slice(name.length + 1);
const exec = (command, args) => execFileSync(command, args, { encoding: "utf8" }).trim();
const nodeVersion = arg("--node-version");
const npmVersion = arg("--npm-version");
const platform = arg("--platform");
const architecture = arg("--architecture");
const branch = arg("--branch");
const buildTimestampUtc = arg("--timestamp");

for (const [option, value] of [
  ["--node-version", nodeVersion],
  ["--npm-version", npmVersion],
  ["--platform", platform],
  ["--architecture", architecture],
  ["--branch", branch],
  ["--timestamp", buildTimestampUtc],
]) {
  if (!value) throw new Error(`Missing required ${option} metadata argument.`);
}
if (!parseVersion(npmVersion)) {
  throw new Error(`Invalid npm version '${npmVersion}'; expected a semantic version.`);
}
if (!parseVersion(nodeVersion.replace(/^v/u, ""))) {
  throw new Error(`Invalid Node.js version '${nodeVersion}'; expected a semantic version.`);
}
if (!/^[\w.-]+$/u.test(platform) || !/^[\w.-]+$/u.test(architecture)) {
  throw new Error("Platform and architecture metadata must be nonempty identifier values.");
}
if (branch !== "main") {
  throw new Error(`Release metadata branch must be 'main', received '${branch}'.`);
}
if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(buildTimestampUtc) ||
    Number.isNaN(Date.parse(buildTimestampUtc))) {
  throw new Error(`Invalid UTC build timestamp '${buildTimestampUtc}'.`);
}

function parseVersion(value) {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u.exec(value);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4]?.split(".") ?? [],
  };
}

function compareVersions(left, right) {
  for (const key of ["major", "minor", "patch"]) {
    if (left[key] !== right[key]) return left[key] - right[key];
  }
  if (!left.prerelease.length && !right.prerelease.length) return 0;
  if (!left.prerelease.length) return 1;
  if (!right.prerelease.length) return -1;
  for (let index = 0; index < Math.max(left.prerelease.length, right.prerelease.length); index += 1) {
    const a = left.prerelease[index];
    const b = right.prerelease[index];
    if (a === undefined) return -1;
    if (b === undefined) return 1;
    if (a === b) continue;
    const aNumeric = /^\d+$/u.test(a);
    const bNumeric = /^\d+$/u.test(b);
    if (aNumeric && bNumeric) return Number(a) - Number(b);
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
    return a.localeCompare(b);
  }
  return 0;
}

function parseRangeVersion(value, packageName, declaredRange) {
  const parts = value.split(".");
  if (parts.length > 3 || parts.some((part) => !/^(?:0|[1-9]\d*)$/u.test(part))) {
    throw new Error(`Cannot validate ${packageName} declaration '${declaredRange}': unsupported version range syntax.`);
  }
  return {
    version: {
      major: Number(parts[0]),
      minor: Number(parts[1] ?? 0),
      patch: Number(parts[2] ?? 0),
      prerelease: [],
    },
    precision: parts.length,
  };
}

function satisfiesRange(version, declaredRange, packageName) {
  const resolved = parseVersion(version);
  if (!resolved) {
    throw new Error(`Invalid resolved version '${version}' for ${packageName} in package-lock.json.`);
  }

  const alternatives = declaredRange.split("||").map((part) => part.trim());
  for (const alternative of alternatives) {
    const tokens = alternative.split(/\s+/u).filter(Boolean);
    let supported = true;
    let matches = true;
    for (const token of tokens) {
      const match = /^(\^|~|>=|<=|>|<|=)?(.+)$/u.exec(token);
      if (!match) {
        supported = false;
        break;
      }
      const operator = match[1] ?? "";
      const value = match[2];
      if (value === "*" || value.toLowerCase() === "x") continue;
      const parsed = parseRangeVersion(value, packageName, declaredRange);
      const target = parsed.version;
      const comparison = compareVersions(resolved, target);
      if (operator === "^") {
        let upper;
        if (target.major > 0) upper = { major: target.major + 1, minor: 0, patch: 0, prerelease: [] };
        else if (target.minor > 0) upper = { major: 0, minor: target.minor + 1, patch: 0, prerelease: [] };
        else upper = { major: 0, minor: 0, patch: target.patch + 1, prerelease: [] };
        matches &&= compareVersions(resolved, target) >= 0 && compareVersions(resolved, upper) < 0;
      } else if (operator === "~") {
        const upper = parsed.precision === 1
          ? { major: target.major + 1, minor: 0, patch: 0, prerelease: [] }
          : { major: target.major, minor: target.minor + 1, patch: 0, prerelease: [] };
        matches &&= comparison >= 0 && compareVersions(resolved, upper) < 0;
      } else if (operator === ">=") matches &&= comparison >= 0;
      else if (operator === "<=") matches &&= comparison <= 0;
      else if (operator === ">") matches &&= comparison > 0;
      else if (operator === "<") matches &&= comparison < 0;
      else if (operator === "=") matches &&= comparison === 0;
      else matches &&= comparison === 0;
    }
    if (!supported) {
      throw new Error(`Cannot validate ${packageName} declaration '${declaredRange}': unsupported version range syntax.`);
    }
    if (matches) return true;
  }
  return false;
}

function getResolvedDependencyVersion(packageJson, lockJson, packageName) {
  const declarations = [];
  const lockRoot = lockJson.packages?.[""];
  for (const section of ["dependencies", "devDependencies"]) {
    const declaration = packageJson[section]?.[packageName];
    const lockDeclaration = lockRoot?.[section]?.[packageName];
    if (declaration !== lockDeclaration) {
      throw new Error(
        `${packageName} ${section} declaration mismatch: package.json has ` +
        `'${declaration ?? "(missing)"}', but package-lock.json has '${lockDeclaration ?? "(missing)"}'.`,
      );
    }
    if (typeof declaration === "string") declarations.push(declaration);
  }
  if (declarations.length === 0) {
    throw new Error(`${packageName} is missing from package.json dependencies and devDependencies.`);
  }

  const version = lockJson.packages?.[`node_modules/${packageName}`]?.version;
  if (typeof version !== "string" || !version) {
    throw new Error(`${packageName} resolved version is missing from package-lock.json at packages["node_modules/${packageName}"].version.`);
  }
  for (const declaration of declarations) {
    if (!satisfiesRange(version, declaration, packageName)) {
      throw new Error(
        `${packageName} lockfile version '${version}' does not satisfy package.json declaration '${declaration}'.`,
      );
    }
  }
  return version;
}

const directory = path.resolve(arg("--directory") ?? "release");
const packageJson = JSON.parse(fs.readFileSync("package.json", "utf8"));
const lock = fs.readFileSync("package-lock.json");
const lockJson = JSON.parse(lock.toString("utf8"));
const electronBuilderVersion = getResolvedDependencyVersion(packageJson, lockJson, "electron-builder");
const electronVersion = getResolvedDependencyVersion(packageJson, lockJson, "electron");

const artifacts = fs.readdirSync(directory)
  .filter((name) => /\.(exe|txt|json)$/iu.test(name))
  .filter((name) => !/latest|blockmap|nupkg|7z/iu.test(name))
  .sort((a, b) => a.localeCompare(b));
const checksums = Object.fromEntries(artifacts.map((name) => {
  if (!/\.(exe)$/iu.test(name)) return [name, crypto.createHash("sha256").update(fs.readFileSync(path.join(directory, name))).digest("hex")];
  return [name, crypto.createHash("sha256").update(fs.readFileSync(path.join(directory, name))).digest("hex")];
}));
const artifactSizes = Object.fromEntries(artifacts.map((name) => [
  name,
  fs.statSync(path.join(directory, name)).size,
]));

const metadata = {
  applicationName: packageJson.build.productName,
  applicationVersion: packageJson.version,
  gitTag: arg("--tag") ?? "",
  commitSha: arg("--commit") ?? exec("git", ["rev-parse", "HEAD"]),
  branch,
  platform,
  architecture,
  nodeVersion,
  npmVersion,
  packageManager: "npm",
  lockfile: {
    name: "package-lock.json",
    sha256: crypto.createHash("sha256").update(lock).digest("hex"),
  },
  electronBuilderVersion,
  electronVersion,
  githubWorkflowRunId: arg("--run-id") ?? "",
  githubWorkflowRunAttempt: arg("--run-attempt") ?? "",
  buildTimestampUtc,
  artifacts,
  artifactSizes,
  sha256: checksums,
};

fs.writeFileSync(path.join(directory, "build-metadata.json"), `${JSON.stringify(metadata, null, 2)}\n`);
