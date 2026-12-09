import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createReadStream } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

class GitHubApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function normalizeSha(value) {
  return String(value ?? "").toLowerCase();
}

function canonicalGitHubAssetName(name) {
  return name.replaceAll(" ", ".");
}

function isSemanticVersion(value) {
  return typeof value === "string" &&
    /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u.test(value);
}

function parseReleaseVersion(tag) {
  if (typeof tag !== "string" || !tag.startsWith("v") || !isSemanticVersion(tag.slice(1))) {
    throw new Error(`Invalid release tag '${tag}' while comparing latest releases.`);
  }
  const match = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u.exec(tag);
  if (!match) throw new Error(`Invalid release tag '${tag}' while comparing latest releases.`);
  return {
    major: BigInt(match[1]),
    minor: BigInt(match[2]),
    patch: BigInt(match[3]),
    prerelease: match[4]?.split(".") ?? [],
  };
}

function isPrereleaseVersion(version) {
  return parseReleaseVersion(`v${version}`).prerelease.length > 0;
}

function compareNumericStrings(a, b) {
  if (a.length !== b.length) return a.length < b.length ? -1 : 1;
  return a === b ? 0 : a < b ? -1 : 1;
}

function compareReleaseTags(leftTag, rightTag) {
  const left = parseReleaseVersion(leftTag);
  const right = parseReleaseVersion(rightTag);
  for (const key of ["major", "minor", "patch"]) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1;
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
    if (aNumeric && bNumeric) return compareNumericStrings(a, b);
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
    return a < b ? -1 : 1;
  }
  return 0;
}

async function hashStream(stream) {
  const hash = crypto.createHash("sha256");
  let size = 0;
  if (Buffer.isBuffer(stream)) {
    hash.update(stream);
    return { sha256: hash.digest("hex"), size: stream.length };
  }
  for await (const chunk of stream) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    hash.update(bytes);
  }
  return { sha256: hash.digest("hex"), size };
}

async function readSmallAsset(api, asset, maxBytes = 1024 * 1024) {
  const stream = await api.readAsset(asset);
  if (Buffer.isBuffer(stream)) {
    assert(stream.length <= maxBytes, `Release asset '${asset.name}' exceeds the ${maxBytes}-byte validation limit.`);
    return stream;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    assert(size <= maxBytes, `Release asset '${asset.name}' exceeds the ${maxBytes}-byte validation limit.`);
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

export function createGitHubReleaseApi({
  token = process.env.GITHUB_TOKEN,
  apiUrl = process.env.GITHUB_API_URL ?? "https://api.github.com",
  fetchImpl = fetch,
} = {}) {
  assert(token, "GITHUB_TOKEN is required for release operations.");
  const base = apiUrl.replace(/\/+$/u, "");
  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": "2022-11-28",
  };

  async function request(url, { method = "GET", body, headers: extraHeaders = {}, retries = 0 } = {}) {
    let lastError;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        const response = await fetchImpl(url, {
          method,
          headers: {
            ...headers,
            ...(body === undefined ? {} : { "Content-Type": "application/json" }),
            ...extraHeaders,
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        if ((response.status === 429 || response.status >= 500) && attempt < retries) {
          await response.body?.cancel();
          await delay(250 * (2 ** attempt));
          continue;
        }
        if (!response.ok) {
          const detail = (await response.text()).slice(0, 1000);
          throw new GitHubApiError(
            response.status,
            `GitHub API ${method} ${url} failed with HTTP ${response.status}: ${detail}`,
          );
        }
        if (response.status === 204) return null;
        const text = await response.text();
        return text ? JSON.parse(text) : null;
      } catch (error) {
        if (error instanceof GitHubApiError) throw error;
        lastError = error;
        if (attempt === retries) break;
        await delay(250 * (2 ** attempt));
      }
    }
    throw new Error(`GitHub API request failed after retries: ${lastError?.message ?? "unknown error"}`);
  }

  function apiPath(pathname) {
    return `${base}/${pathname.replace(/^\/+/u, "")}`;
  }

  async function resolveTagCommit(repository, tag) {
    const ref = await request(apiPath(`repos/${repository}/git/ref/tags/${encodeURIComponent(tag)}`), {
      retries: 2,
    });
    let object = ref.object;
    for (let depth = 0; depth < 8; depth += 1) {
      if (object.type === "commit") return normalizeSha(object.sha);
      if (object.type !== "tag") break;
      const annotated = await request(apiPath(`repos/${repository}/git/tags/${object.sha}`), { retries: 2 });
      object = annotated.object;
    }
    throw new Error(`GitHub tag '${tag}' did not resolve to a commit.`);
  }

  async function getReleaseByTag(repository, tag) {
    try {
      return await request(
        apiPath(`repos/${repository}/releases/tags/${encodeURIComponent(tag)}`),
        { retries: 2 },
      );
    } catch (error) {
      if (error instanceof GitHubApiError && error.status === 404) return null;
      throw error;
    }
  }

  async function listReleases(repository) {
    const all = [];
    for (let page = 1; ; page += 1) {
      const current = await request(
        apiPath(`repos/${repository}/releases?per_page=100&page=${page}`),
        { retries: 2 },
      );
      if (!Array.isArray(current)) throw new Error("GitHub returned an invalid release list.");
      all.push(...current);
      if (current.length < 100) return all;
    }
  }

  async function getLatestRelease(repository) {
    try {
      return await request(apiPath(`repos/${repository}/releases/latest`), { retries: 2 });
    } catch (error) {
      if (error instanceof GitHubApiError && error.status === 404) return null;
      throw error;
    }
  }

  async function listAssets(repository, releaseId) {
    const all = [];
    for (let page = 1; ; page += 1) {
      const current = await request(
        apiPath(`repos/${repository}/releases/${releaseId}/assets?per_page=100&page=${page}`),
        { retries: 2 },
      );
      if (!Array.isArray(current)) throw new Error("GitHub returned an invalid release asset list.");
      all.push(...current);
      if (current.length < 100) return all;
    }
  }

  async function readAsset(asset) {
    const response = await fetchImpl(asset.url, {
      headers: { ...headers, Accept: "application/octet-stream" },
    });
    if (!response.ok || !response.body) {
      const detail = (await response.text()).slice(0, 1000);
      throw new Error(`Could not download release asset '${asset.name}': HTTP ${response.status}: ${detail}`);
    }
    return response.body;
  }

  async function uploadAsset(release, file) {
    const name = canonicalGitHubAssetName(file.name);
    assert(
      name === file.name,
      `Release asset '${file.name}' must use its canonical GitHub filename '${name}'.`,
    );
    const uploadBase = release.upload_url.split("{", 1)[0];
    const url = new URL(uploadBase);
    url.searchParams.set("name", name);
    console.info(`Uploading release asset: releaseId=${release.id}, name=${JSON.stringify(name)}, size=${file.size}.`);
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        ...headers,
        "Content-Type": "application/octet-stream",
        "Content-Length": String(file.size),
      },
      body: createReadStream(file.path),
      duplex: "half",
    });
    console.info(`Release asset upload HTTP response: status=${response.status}, requestedName=${JSON.stringify(name)}.`);
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 1000);
      throw new Error(`Could not upload '${file.name}': HTTP ${response.status}: ${detail}`);
    }
    const asset = await response.json();
    console.info(
      `Release asset upload record: id=${asset?.id ?? "(missing)"}, ` +
        `name=${JSON.stringify(asset?.name)}, size=${asset?.size ?? "(missing)"}, state=${asset?.state ?? "(missing)"}.`,
    );
    assert(asset && asset.id !== undefined && asset.id !== null, `GitHub upload response for '${file.name}' has no asset ID.`);
    assert(asset.name === name, `GitHub upload response name '${asset.name}' does not match '${name}'.`);
    assert(asset.size === file.size, `GitHub upload response size for '${name}' does not match the local file.`);
    return asset;
  }

  return {
    resolveTagCommit,
    getReleaseByTag,
    listReleases,
    getLatestRelease,
    listAssets,
    readAsset,
    async createRelease(repository, payload) {
      return request(apiPath(`repos/${repository}/releases`), {
        method: "POST",
        body: payload,
      });
    },
    async updateRelease(repository, releaseId, payload) {
      return request(apiPath(`repos/${repository}/releases/${releaseId}`), {
        method: "PATCH",
        body: payload,
      });
    },
    uploadAsset,
  };
}

async function findReleaseByTag(api, repository, tag) {
  const published = await api.getReleaseByTag(repository, tag);
  const releases = await api.listReleases(repository);
  if (published) {
    assert(published.tag_name === tag, `GitHub returned a release for the wrong tag while looking up '${tag}'.`);
  }

  const matches = [
    ...(published ? [published] : []),
    ...releases.filter((release) => release.tag_name === tag),
  ];
  const releasesById = new Map();
  for (const release of matches) {
    assert(release.id !== undefined && release.id !== null, `GitHub returned a release without an ID for '${tag}'.`);
    const id = String(release.id);
    const existing = releasesById.get(id);
    if (existing) {
      assert(
        existing.tag_name === release.tag_name &&
          existing.draft === release.draft &&
          existing.target_commitish === release.target_commitish,
        `GitHub returned conflicting records for release ID '${id}'.`,
      );
      continue;
    }
    releasesById.set(id, release);
  }

  const uniqueMatches = [...releasesById.values()];
  const details = uniqueMatches
    .map((release) => {
      const assets = (release.assets ?? []).map(({ id, name }) => ({ id, name }));
      return `ID ${release.id} (${release.draft ? "draft" : "published"}, target '${release.target_commitish ?? "(unspecified)"}', published ${release.published_at ?? "(not published)"}, created ${release.created_at ?? "(unknown)"}, updated ${release.updated_at ?? "(unknown)"}, assets ${JSON.stringify(assets)})`;
    })
    .join("; ");
  assert(
    uniqueMatches.length <= 1,
    `Multiple GitHub releases exist for '${tag}': ${details}; refusing an ambiguous recovery.`,
  );
  return uniqueMatches[0] ?? null;
}

export async function validateLocalRelease(directory, {
  tag,
  commit,
  notes,
  sourceDirectory = process.cwd(),
}) {
  assert(typeof tag === "string" && tag.startsWith("v") && isSemanticVersion(tag.slice(1)),
    `Invalid release tag '${tag}'.`);
  assert(/^[a-f\d]{40,64}$/iu.test(commit), "Expected a full commit SHA for the release.");
  assert(typeof notes === "string" && notes.trim(), "Release notes are empty.");

  const metadataPath = path.join(directory, "build-metadata.json");
  const checksumPath = path.join(directory, "SHA256SUMS.txt");
  const metadata = JSON.parse(await fs.promises.readFile(metadataPath, "utf8"));
  const packageJson = JSON.parse(await fs.promises.readFile(path.join(sourceDirectory, "package.json"), "utf8"));
  const lockBytes = await fs.promises.readFile(path.join(sourceDirectory, "package-lock.json"));
  const lockJson = JSON.parse(lockBytes.toString("utf8"));
  const lockRoot = lockJson.packages?.[""];
  assert(metadata && typeof metadata === "object" && !Array.isArray(metadata), "Build metadata must contain a JSON object.");
  assert(metadata.gitTag === tag, "Build metadata tag does not match the requested release tag.");
  assert(normalizeSha(metadata.commitSha) === normalizeSha(commit), "Build metadata commit does not match the release commit.");
  assert(metadata.applicationVersion === tag.slice(1), "Build metadata application version does not match the release tag.");
  assert(packageJson.version === metadata.applicationVersion, "Release source package.json version does not match build metadata.");
  assert((lockRoot?.version ?? lockJson.version) === packageJson.version, "Release source package-lock.json version does not match package.json.");
  assert(typeof metadata.applicationName === "string" && metadata.applicationName.trim(), "Build metadata is missing the application name.");
  assert(metadata.applicationName === packageJson.build?.productName, "Build metadata application name does not match package.json.");
  assert(metadata.branch === "main", "Build metadata does not identify main as the build branch.");
  assert(metadata.platform === "win32" && metadata.architecture === "x64", "Build metadata is not for Windows x64.");
  const nodeVersion = typeof metadata.nodeVersion === "string" ? metadata.nodeVersion.replace(/^v/u, "") : "";
  assert(isSemanticVersion(nodeVersion), "Build metadata has an invalid Node.js version.");
  assert(isSemanticVersion(metadata.npmVersion), "Build metadata has an invalid npm version.");
  assert(metadata.packageManager === "npm", "Build metadata does not identify npm as the package manager.");
  assert(metadata.lockfile?.name === "package-lock.json", "Build metadata does not identify package-lock.json.");
  assert(/^[a-f\d]{64}$/iu.test(metadata.lockfile.sha256 ?? ""), "Build metadata lockfile SHA-256 is invalid.");
  assert(
    metadata.lockfile.sha256 === crypto.createHash("sha256").update(lockBytes).digest("hex"),
    "Build metadata lockfile SHA-256 does not match the release source.",
  );
  for (const [dependency, metadataField] of [
    ["electron", "electronVersion"],
    ["electron-builder", "electronBuilderVersion"],
  ]) {
    let declared = false;
    for (const section of ["dependencies", "devDependencies"]) {
      const packageRange = packageJson[section]?.[dependency];
      const lockRange = lockRoot?.[section]?.[dependency];
      assert(packageRange === lockRange, `${dependency} declaration differs between package.json and package-lock.json.`);
      if (typeof packageRange === "string") declared = true;
    }
    assert(declared, `${dependency} is not declared by the release source.`);
    const resolved = lockJson.packages?.[`node_modules/${dependency}`]?.version;
    assert(isSemanticVersion(resolved), `${dependency} has no valid resolved version in package-lock.json.`);
    assert(metadata[metadataField] === resolved, `Build metadata ${metadataField} does not match package-lock.json.`);
  }
  assert(/^\d+$/u.test(metadata.githubWorkflowRunId ?? ""), "Build metadata has an invalid GitHub workflow run ID.");
  assert(/^\d+$/u.test(metadata.githubWorkflowRunAttempt ?? ""), "Build metadata has an invalid GitHub workflow run attempt.");
  assert(
    typeof metadata.buildTimestampUtc === "string" &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(metadata.buildTimestampUtc) &&
      !Number.isNaN(Date.parse(metadata.buildTimestampUtc)),
    "Build metadata has an invalid UTC build timestamp.",
  );
  assert(Array.isArray(metadata.artifacts), "Build metadata artifacts must be an array.");
  assert(metadata.artifacts.every((name) => typeof name === "string"), "Build metadata artifact names must be strings.");
  assert(new Set(metadata.artifacts).size === metadata.artifacts.length, "Build metadata contains duplicate artifact names.");
  assert(metadata.artifacts.includes("SHA256SUMS.txt"), "Build metadata does not list SHA256SUMS.txt.");

  const executableNames = metadata.artifacts.filter((name) => /\.exe$/iu.test(name));
  assert(executableNames.length === 2, "Build metadata must list exactly two Windows executable assets.");
  assert(executableNames.some((name) => /Setup.*\.exe$/iu.test(name)), "NSIS installer is not listed in build metadata.");
  assert(executableNames.some((name) => /Portable.*\.exe$/iu.test(name)), "Portable executable is not listed in build metadata.");
  const canonicalApplicationName = canonicalGitHubAssetName(metadata.applicationName);
  assert(
    executableNames.includes(`${canonicalApplicationName}-Setup-${metadata.applicationVersion}.exe`),
    "The NSIS installer filename does not match the application name and release version.",
  );
  assert(
    executableNames.includes(`${canonicalApplicationName}-Portable-${metadata.applicationVersion}.exe`),
    "The portable executable filename does not match the application name and release version.",
  );
  assert(metadata.artifacts.length === 3, "Build metadata must list exactly the two executables and checksum file.");
  for (const name of metadata.artifacts) {
    assert(path.basename(name) === name && !name.includes("\\"), `Invalid release asset name '${name}'.`);
  }

  const expectedNames = [...metadata.artifacts, "build-metadata.json"].sort((a, b) => a.localeCompare(b));
  const directoryEntries = await fs.promises.readdir(directory, { withFileTypes: true });
  assert(directoryEntries.every((entry) => entry.isFile()), "Release artifact directory contains a non-file entry.");
  const actualNames = directoryEntries.filter((entry) => entry.isFile()).map((entry) => entry.name).sort((a, b) => a.localeCompare(b));
  assert(
    JSON.stringify(actualNames) === JSON.stringify(expectedNames),
    `Unexpected release asset inventory. Expected [${expectedNames.join(", ")}], found [${actualNames.join(", ")}].`,
  );

  const files = [];
  for (const name of expectedNames) {
    const filePath = path.join(directory, name);
    const { size, sha256 } = await hashStream(createReadStream(filePath));
    if (name !== "build-metadata.json") {
      assert(metadata.sha256?.[name] === sha256, `Metadata SHA-256 mismatch for '${name}'.`);
      assert(metadata.artifactSizes?.[name] === size, `Metadata size mismatch for '${name}'.`);
    }
    files.push({ name, path: filePath, size, sha256 });
  }

  const checksumText = await fs.promises.readFile(checksumPath, "utf8");
  const checksumLines = checksumText.trim().split(/\r?\n/u);
  const expectedChecksums = new Map(executableNames.map((name) => {
    const file = files.find((candidate) => candidate.name === name);
    return [name, file.sha256];
  }));
  const parsedChecksums = new Map();
  for (const line of checksumLines) {
    const match = /^([a-f\d]{64})  (.+)$/iu.exec(line);
    assert(match, `Invalid SHA256SUMS.txt line: '${line}'.`);
    assert(!parsedChecksums.has(match[2]), `Duplicate checksum entry for '${match[2]}'.`);
    parsedChecksums.set(match[2], match[1].toLowerCase());
  }
  assert(parsedChecksums.size === expectedChecksums.size, "SHA256SUMS.txt must cover only the two executable assets.");
  for (const [name, hash] of expectedChecksums) {
    assert(parsedChecksums.get(name) === hash, `SHA256SUMS.txt checksum mismatch for '${name}'.`);
  }

  return {
    tag,
    commit: normalizeSha(commit),
    notes,
    metadata,
    files: files.map((file) => ({ ...file, isExecutable: executableNames.includes(file.name) })),
  };
}

async function remoteAssetHash(api, asset) {
  const stream = await api.readAsset(asset);
  return hashStream(stream);
}

async function listAssetsForVerification(api, release, expected) {
  const expectedNames = expected.files.map((file) => file.name);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const assets = await api.listAssets(expected.repository, release.id);
    const missing = expectedNames.filter((name) => !assets.some((asset) => asset.name === name));
    const uploading = expectedNames.filter((name) =>
      assets.some((asset) => asset.name === name && asset.state !== "uploaded"));
    if (missing.length === 0 && uploading.length === 0) return assets;
    if (attempt === 3) return assets;

    console.warn(
      `Release ${release.id} asset listing is incomplete; missing=${JSON.stringify(missing)}, ` +
        `notUploaded=${JSON.stringify(uploading)}. Retrying verification (${attempt + 1}/3).`,
    );
    await delay(250 * (2 ** attempt));
  }
  throw new Error(`Could not verify release assets for release ID ${release.id}.`);
}

async function verifyRelease(api, release, expected, { mustBePublished }) {
  assert(release, "GitHub release does not exist.");
  assert(release.tag_name === expected.tag, "GitHub release tag does not match the requested tag.");
  assert(release.name === expected.tag, "GitHub release title does not match the requested tag.");
  assert(release.prerelease === expected.metadata.isPrerelease, "GitHub release prerelease status does not match build metadata.");
  assert(release.body === expected.notes, "GitHub release notes do not match the validated release notes.");
  assert(release.draft === !mustBePublished, mustBePublished
    ? "GitHub release is still a draft."
    : "GitHub release is not a draft.");

  const tagCommit = await api.resolveTagCommit(expected.repository, expected.tag);
  assert(tagCommit === expected.commit, `Remote tag resolves to ${tagCommit}, not expected commit ${expected.commit}.`);

  const assets = await listAssetsForVerification(api, release, expected);
  console.info(
    `Release ${release.id} verification inventory: ${JSON.stringify(
      assets.map(({ id, name, size, state }) => ({ id, name, size, state })),
    )}.`,
  );
  const expectedByName = new Map(expected.files.map((file) => [file.name, file]));
  const actualByName = new Map();
  for (const asset of assets) {
    assert(!actualByName.has(asset.name), `Release contains duplicate asset '${asset.name}'.`);
    actualByName.set(asset.name, asset);
  }
  const missing = [...expectedByName.keys()].filter((name) => !actualByName.has(name));
  assert(missing.length === 0, `GitHub release is missing asset '${missing[0]}'.`);
  assert(actualByName.size === expectedByName.size, "GitHub release contains missing or unexpected assets.");
  for (const [name, file] of expectedByName) {
    const remote = actualByName.get(name);
    assert(remote.state === "uploaded", `GitHub asset '${name}' is not fully uploaded.`);
    assert(remote.size === file.size, `GitHub asset '${name}' size does not match the staged file.`);
    const hash = await remoteAssetHash(api, remote);
    assert(hash.size === file.size && hash.sha256 === file.sha256, `GitHub asset '${name}' content does not match the staged file.`);
    console.info(`Verified release asset: releaseId=${release.id}, id=${remote.id}, name=${JSON.stringify(name)}, size=${hash.size}, sha256=${hash.sha256}.`);
  }
  return { url: release.html_url, alreadyPublished: !release.draft };
}

async function verifyExistingPublishedRelease(api, release, expected) {
  assert(release, "GitHub release does not exist.");
  assert(release.tag_name === expected.tag, "GitHub release tag does not match the requested tag.");
  assert(release.name === expected.tag, "GitHub release title does not match the requested tag.");
  assert(release.prerelease === expected.metadata.isPrerelease, "GitHub release prerelease status does not match build metadata.");
  assert(release.body === expected.notes, "GitHub release notes do not match the validated release notes.");
  assert(!release.draft, "GitHub release is still a draft.");

  const tagCommit = await api.resolveTagCommit(expected.repository, expected.tag);
  assert(tagCommit === expected.commit, `Remote tag resolves to ${tagCommit}, not expected commit ${expected.commit}.`);

  const assets = await api.listAssets(expected.repository, release.id);
  const expectedNames = expected.files.map((file) => file.name).sort((a, b) => a.localeCompare(b));
  const assetsByName = new Map();
  for (const asset of assets) {
    assert(!assetsByName.has(asset.name), `Release contains duplicate asset '${asset.name}'.`);
    assetsByName.set(asset.name, asset);
  }
  assert(
    JSON.stringify([...assetsByName.keys()].sort((a, b) => a.localeCompare(b))) === JSON.stringify(expectedNames),
    "GitHub release contains missing or unexpected assets.",
  );

  const remoteHashes = new Map();
  const remoteSizes = new Map();
  let metadata;
  let checksumText;
  for (const expectedFile of expected.files) {
    const asset = assetsByName.get(expectedFile.name);
    assert(asset.state === "uploaded", `GitHub asset '${asset.name}' is not fully uploaded.`);
    const result = asset.name === "build-metadata.json" || asset.name === "SHA256SUMS.txt"
      ? await (async () => {
        const bytes = await readSmallAsset(api, asset);
        return { sha256: crypto.createHash("sha256").update(bytes).digest("hex"), size: bytes.length, bytes };
      })()
      : await remoteAssetHash(api, asset);
    assert(result.size === asset.size && result.size > 0, `GitHub asset '${asset.name}' has an invalid size.`);
    remoteHashes.set(asset.name, result.sha256);
    remoteSizes.set(asset.name, result.size);
    if (asset.name === "build-metadata.json") {
      try {
        metadata = JSON.parse(result.bytes.toString("utf8"));
      } catch {
        throw new Error("Published build-metadata.json is not valid JSON.");
      }
    } else if (asset.name === "SHA256SUMS.txt") {
      checksumText = result.bytes.toString("utf8");
    }
  }

  assert(metadata && typeof metadata === "object" && !Array.isArray(metadata), "Published build metadata must contain a JSON object.");
  assert(metadata.gitTag === expected.tag, "Published metadata tag does not match the release tag.");
  assert(normalizeSha(metadata.commitSha) === expected.commit, "Published metadata commit does not match the release commit.");
  assert(metadata.applicationName === expected.metadata.applicationName, "Published metadata application name does not match.");
  assert(metadata.applicationVersion === expected.metadata.applicationVersion, "Published metadata application version does not match.");
  assert(metadata.branch === "main" && metadata.platform === "win32" && metadata.architecture === "x64",
    "Published metadata does not identify a Windows x64 build from main.");
  assert(metadata.nodeVersion?.startsWith("v") && isSemanticVersion(metadata.nodeVersion.slice(1)),
    "Published metadata has an invalid Node.js version.");
  assert(isSemanticVersion(metadata.npmVersion), "Published metadata has an invalid npm version.");
  assert(metadata.packageManager === "npm", "Published metadata has an unsupported package manager.");
  assert(metadata.lockfile?.name === "package-lock.json", "Published metadata has an invalid lockfile name.");
  assert(metadata.electronVersion === expected.metadata.electronVersion, "Published metadata Electron version does not match package-lock.json.");
  assert(metadata.electronBuilderVersion === expected.metadata.electronBuilderVersion,
    "Published metadata electron-builder version does not match package-lock.json.");
  assert(metadata.lockfile?.sha256 === expected.metadata.lockfile.sha256,
    "Published metadata lockfile hash does not match the release source.");
  assert(/^\d+$/u.test(metadata.githubWorkflowRunId ?? ""), "Published metadata has an invalid GitHub workflow run ID.");
  assert(/^\d+$/u.test(metadata.githubWorkflowRunAttempt ?? ""), "Published metadata has an invalid GitHub workflow run attempt.");
  assert(
    typeof metadata.buildTimestampUtc === "string" &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(metadata.buildTimestampUtc) &&
      !Number.isNaN(Date.parse(metadata.buildTimestampUtc)),
    "Published metadata has an invalid UTC build timestamp.",
  );
  assert(Array.isArray(metadata.artifacts), "Published metadata artifacts must be an array.");
  assert(new Set(metadata.artifacts).size === metadata.artifacts.length, "Published metadata contains duplicate artifacts.");
  assert(metadata.sha256 && typeof metadata.sha256 === "object", "Published metadata SHA-256 values are missing.");
  assert(metadata.artifactSizes && typeof metadata.artifactSizes === "object", "Published metadata artifact sizes are missing.");
  assert(
    JSON.stringify([...metadata.artifacts].sort((a, b) => a.localeCompare(b))) === JSON.stringify([...expected.metadata.artifacts].sort((a, b) => a.localeCompare(b))),
    "Published metadata artifact names do not match the requested release.",
  );

  for (const name of metadata.artifacts) {
    assert(remoteHashes.get(name) === metadata.sha256?.[name], `Published metadata SHA-256 mismatch for '${name}'.`);
    assert(remoteSizes.get(name) === metadata.artifactSizes?.[name], `Published metadata size mismatch for '${name}'.`);
  }

  const binaryNames = metadata.artifacts.filter((name) => /\.exe$/iu.test(name));
  assert(binaryNames.length === 2, "Published metadata must list exactly two executable assets.");
  assert(metadata.artifacts.length === 3 && metadata.artifacts.includes("SHA256SUMS.txt"),
    "Published metadata must list exactly the two executables and checksum file.");
  assert(typeof checksumText === "string", "Published SHA256SUMS.txt is missing.");
  const parsedChecksums = new Map();
  for (const line of checksumText.trim().split(/\r?\n/u)) {
    const match = /^([a-f\d]{64})  (.+)$/iu.exec(line);
    assert(match && !parsedChecksums.has(match[2]), `Invalid or duplicate published checksum line: '${line}'.`);
    parsedChecksums.set(match[2], match[1].toLowerCase());
  }
  assert(parsedChecksums.size === binaryNames.length, "Published SHA256SUMS.txt must cover only the executable assets.");
  for (const name of binaryNames) {
    assert(parsedChecksums.get(name) === remoteHashes.get(name), `Published SHA256SUMS.txt checksum mismatch for '${name}'.`);
  }

  return { url: release.html_url, alreadyPublished: true };
}

async function verifyLatestRelease(api, expected, { expectLatest = false } = {}) {
  const latest = await api.getLatestRelease(expected.repository);
  if (expected.metadata.isPrerelease) {
    assert(!latest || !latest.prerelease, "A prerelease is incorrectly reported as the latest stable release.");
    assert(!latest || latest.tag_name !== expected.tag, "A prerelease must never be the latest release.");
    return;
  }
  assert(latest, "GitHub has no latest stable release after publishing a stable release.");
  const comparison = compareReleaseTags(expected.tag, latest.tag_name);
  assert(comparison <= 0, `Stable release ${expected.tag} is newer than GitHub's latest release ${latest.tag_name}.`);
  if (expectLatest) {
    assert(latest.tag_name === expected.tag, `GitHub's latest stable release is ${latest.tag_name}, not newly published ${expected.tag}.`);
    return;
  }
  if (comparison === 0) {
    assert(latest.tag_name === expected.tag, "A version-equivalent tag is reported instead of the requested stable release.");
  }
}

async function synchronizeDraftAssets(api, release, expected) {
  const expectedByName = new Map(expected.files.map((file) => [file.name, file]));
  const currentAssets = await api.listAssets(expected.repository, release.id);
  console.info(
    `Draft release ${release.id} initial asset inventory: ${JSON.stringify(
      currentAssets.map(({ id, name, size, state }) => ({ id, name, size, state })),
    )}.`,
  );
  console.info(
    `Expected staged release assets: ${JSON.stringify(
      expected.files.map(({ name, size, sha256 }) => ({ name, size, sha256 })),
    )}.`,
  );
  const currentByName = new Map();
  for (const asset of currentAssets) {
    const list = currentByName.get(asset.name) ?? [];
    list.push(asset);
    currentByName.set(asset.name, list);
  }

  for (const asset of currentAssets) {
    assert(
      expectedByName.has(asset.name),
      `Draft release contains unexpected asset '${asset.name}' (ID ${asset.id}); refusing to delete or replace it.`,
    );
  }

  const reusable = new Set();
  for (const file of expected.files) {
    const candidates = currentByName.get(file.name) ?? [];
    assert(
      candidates.length <= 1,
      `Draft release contains multiple assets named '${file.name}'; refusing to choose or delete one.`,
    );
    const asset = candidates[0];
    if (!asset) continue;

    assert(
      asset.state === "uploaded" && asset.size === file.size,
      `Existing draft asset '${file.name}' (ID ${asset.id}) conflicts with the expected size or upload state.`,
    );
    const remote = await remoteAssetHash(api, asset);
    assert(
      remote.size === file.size && remote.sha256 === file.sha256,
      `Existing draft asset '${file.name}' (ID ${asset.id}) has conflicting contents; refusing to overwrite it.`,
    );
    reusable.add(file.name);
    console.info(
      `Reusing validated draft asset: releaseId=${release.id}, id=${asset.id}, name=${JSON.stringify(file.name)}, ` +
        `size=${remote.size}, sha256=${remote.sha256}.`,
    );
  }

  for (const file of expected.files) {
    if (reusable.has(file.name)) continue;

    try {
      const uploaded = await api.uploadAsset(release, file);
      assert(uploaded?.id !== undefined && uploaded?.id !== null, `GitHub did not return an asset ID for '${file.name}'.`);
      assert(uploaded.name === file.name, `GitHub returned asset name '${uploaded.name}' instead of '${file.name}'.`);
      assert(uploaded.size === file.size, `GitHub returned the wrong size for uploaded asset '${file.name}'.`);
      assert(uploaded.state === "uploaded", `GitHub returned asset '${file.name}' in state '${uploaded.state ?? "(missing)"}'.`);
      console.info(
        `Confirmed uploaded release asset: releaseId=${release.id}, id=${uploaded.id}, ` +
          `name=${JSON.stringify(uploaded.name)}, size=${uploaded.size}, state=${uploaded.state}.`,
      );
    } catch (error) {
      console.warn(`Upload response for '${file.name}' was not confirmed (${error.message}); checking GitHub asset state.`);
      let latest;
      try {
        latest = await api.listAssets(expected.repository, release.id);
      } catch (recoveryError) {
        throw new Error(
          `Upload of '${file.name}' failed (${error.message}) and its GitHub state could not be checked (${recoveryError.message}).`,
          { cause: error },
        );
      }

      const matching = latest.filter((asset) => asset.name === file.name);
      assert(
        matching.length <= 1,
        `GitHub contains multiple assets named '${file.name}' after upload; refusing to choose one.`,
      );
      const uploaded = matching[0];
      if (!uploaded || uploaded.state !== "uploaded" || uploaded.size !== file.size) throw error;
      const remote = await remoteAssetHash(api, uploaded);
      if (remote.sha256 !== file.sha256 || remote.size !== file.size) throw error;
      console.warn(
        `Recovered upload after verifying GitHub asset contents: releaseId=${release.id}, id=${uploaded.id}, name=${JSON.stringify(file.name)}.`,
      );
    }
  }
}

export async function verifyPublishedRelease(api, {
  repository,
  tag,
  commit,
  directory,
  notes,
  sourceDirectory,
  expectLatest = false,
  alreadyPublished = false,
}) {
  const expected = await validateLocalRelease(directory, { tag, commit, notes, sourceDirectory });
  expected.repository = repository;
  expected.metadata.isPrerelease = isPrereleaseVersion(expected.metadata.applicationVersion);
  const release = await api.getReleaseByTag(repository, tag);
  assert(release, `No GitHub Release exists for '${tag}'.`);
  if (alreadyPublished) {
    await verifyExistingPublishedRelease(api, release, expected);
  } else {
    await verifyRelease(api, release, expected, { mustBePublished: true });
  }
  await verifyLatestRelease(api, expected, { expectLatest });
  return { url: release.html_url, tag, status: alreadyPublished ? "already-published" : "published" };
}

export async function publishRelease(api, {
  repository,
  tag,
  commit,
  directory,
  notes,
  sourceDirectory,
}) {
  const expected = await validateLocalRelease(directory, { tag, commit, notes, sourceDirectory });
  expected.repository = repository;
  expected.metadata.isPrerelease = isPrereleaseVersion(expected.metadata.applicationVersion);

  const remoteCommit = await api.resolveTagCommit(repository, tag);
  assert(remoteCommit === expected.commit, `Remote tag resolves to ${remoteCommit}, not expected commit ${expected.commit}.`);

  let release = await findReleaseByTag(api, repository, tag);
  if (release && !release.draft) {
    await verifyExistingPublishedRelease(api, release, expected);
    await verifyLatestRelease(api, expected);
    return { url: release.html_url, tag, status: "already-published" };
  }

  if (!expected.metadata.isPrerelease) {
    const latest = await api.getLatestRelease(repository);
    if (latest && compareReleaseTags(tag, latest.tag_name) <= 0) {
      throw new Error(
        `Refusing to publish stable ${tag}: GitHub already has ${latest.tag_name} as the latest stable release.`,
      );
    }
  }

  if (!release) {
    try {
      release = await api.createRelease(repository, {
        tag_name: tag,
        target_commitish: "main",
        name: tag,
        body: notes,
        draft: true,
        prerelease: expected.metadata.isPrerelease,
        make_latest: "false",
      });
    } catch (error) {
      release = await findReleaseByTag(api, repository, tag);
      if (!release) throw error;
    }
  }

  if (!release.draft) {
    await verifyExistingPublishedRelease(api, release, expected);
    await verifyLatestRelease(api, expected, { expectLatest: true });
    return { url: release.html_url, tag, status: "already-published" };
  }

  assert(release.tag_name === tag && release.draft, "Existing release is not a recoverable draft for this tag.");
  assert(
    release.prerelease === expected.metadata.isPrerelease,
    "Existing draft prerelease classification conflicts with the requested tag; leaving it unchanged.",
  );
  await synchronizeDraftAssets(api, release, expected);
  if (release.body !== notes || release.name !== tag) {
    release = await api.updateRelease(repository, release.id, {
      name: tag,
      body: notes,
    });
  }
  await verifyRelease(api, release, expected, { mustBePublished: false });

  try {
    release = await api.updateRelease(repository, release.id, {
      draft: false,
      prerelease: expected.metadata.isPrerelease,
      make_latest: expected.metadata.isPrerelease ? "false" : "true",
    });
  } catch (error) {
    release = await findReleaseByTag(api, repository, tag);
    if (!release || release.draft) throw error;
  }

  await verifyRelease(api, release, expected, { mustBePublished: true });
  await verifyLatestRelease(api, expected);
  return { url: release.html_url, tag, status: "published" };
}
