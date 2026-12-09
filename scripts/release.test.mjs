import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { createGitHubReleaseApi, publishRelease } from "./release-publisher.mjs";

function run(command, args, options = {}) {
  return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options });
}

function writeLockfile(root, version) {
  fs.writeFileSync(path.join(root, "package-lock.json"), JSON.stringify({
    name: "fixture",
    version,
    lockfileVersion: 3,
    requires: true,
    packages: { "": { name: "fixture", version } },
  }));
}

function createMetadataFixture(context, {
  packageDependencies = { electron: "^39.2.3", "electron-builder": "^26.0.12" },
  lockDependencies = packageDependencies,
  resolvedVersions = { electron: "39.8.10", "electron-builder": "26.18.0" },
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ghr-metadata-"));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const release = path.join(root, "release");
  fs.mkdirSync(release);
  fs.writeFileSync(path.join(release, "App-Setup.exe"), "installer");
  fs.writeFileSync(path.join(release, "App-Portable.exe"), "portable");

  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({
    name: "fixture",
    version: "0.2.0",
    build: { productName: "Fixture App" },
    devDependencies: packageDependencies,
  }));
  const packages = {};
  for (const [name, version] of Object.entries(resolvedVersions)) {
    packages[`node_modules/${name}`] = { version };
  }
  fs.writeFileSync(path.join(root, "package-lock.json"), JSON.stringify({
    name: "fixture",
    lockfileVersion: 3,
    packages: {
      "": { name: "fixture", version: "0.2.0", devDependencies: lockDependencies },
      ...packages,
    },
  }));
  return { root, release };
}

function runMetadata(root, release, {
  npmVersion = "11.6.2",
  includeNpmVersion = true,
  pathValue = process.env.PATH,
} = {}) {
  const script = path.join(process.cwd(), "scripts/generate-metadata.mjs");
  const args = [
    script,
    `--directory=${release}`,
    "--tag=v0.2.0",
    "--commit=abc123",
    "--run-id=123",
    "--run-attempt=1",
    "--timestamp=2026-01-02T03:04:05.000Z",
    "--node-version=v24.22.0",
    "--platform=win32",
    "--architecture=x64",
    "--branch=main",
  ];
  if (includeNpmVersion) args.push(`--npm-version=${npmVersion}`);
  return spawnSync(process.execPath, args, {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, PATH: pathValue },
  });
}

function createPublishFixture(context, {
  tag = "v0.2.0",
  commit = "a".repeat(40),
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ghr-publish-"));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sourceDirectory = path.join(root, "source");
  fs.mkdirSync(sourceDirectory);
  const directory = path.join(root, "public");
  fs.mkdirSync(directory);
  const version = tag.slice(1);
  const dependencies = { electron: "^39.2.3", "electron-builder": "^26.0.12" };
  fs.writeFileSync(path.join(sourceDirectory, "package.json"), JSON.stringify({
    version,
    build: { productName: "Git History Rewriter" },
    devDependencies: dependencies,
  }));
  const lockBytes = Buffer.from(JSON.stringify({
    version,
    lockfileVersion: 3,
    packages: {
      "": { version, devDependencies: dependencies },
      "node_modules/electron": { version: "39.8.10" },
      "node_modules/electron-builder": { version: "26.18.0" },
    },
  }));
  fs.writeFileSync(path.join(sourceDirectory, "package-lock.json"), lockBytes);
  const binaryFiles = [
    [`Git.History.Rewriter-Setup-${version}.exe`, Buffer.from("installer bytes")],
    [`Git.History.Rewriter-Portable-${version}.exe`, Buffer.from("portable bytes")],
  ];
  for (const [name, bytes] of binaryFiles) fs.writeFileSync(path.join(directory, name), bytes);
  const sumLines = binaryFiles
    .map(([name, bytes]) => `${crypto.createHash("sha256").update(bytes).digest("hex")}  ${name}`)
    .sort((a, b) => a.localeCompare(b));
  fs.writeFileSync(path.join(directory, "SHA256SUMS.txt"), `${sumLines.join("\n")}\n`);
  const artifacts = [...binaryFiles.map(([name]) => name), "SHA256SUMS.txt"];
  const sha256 = Object.fromEntries(artifacts.map((name) => [
    name,
    crypto.createHash("sha256").update(fs.readFileSync(path.join(directory, name))).digest("hex"),
  ]));
  const artifactSizes = Object.fromEntries(artifacts.map((name) => [
    name,
    fs.statSync(path.join(directory, name)).size,
  ]));
  fs.writeFileSync(path.join(directory, "build-metadata.json"), JSON.stringify({
    applicationName: "Git History Rewriter",
    applicationVersion: version,
    gitTag: tag,
    commitSha: commit,
    branch: "main",
    platform: "win32",
    architecture: "x64",
    nodeVersion: "v24.0.0",
    npmVersion: "11.0.0",
    packageManager: "npm",
    lockfile: {
      name: "package-lock.json",
      sha256: crypto.createHash("sha256").update(lockBytes).digest("hex"),
    },
    electronBuilderVersion: "26.18.0",
    electronVersion: "39.8.10",
    githubWorkflowRunId: "123",
    githubWorkflowRunAttempt: "1",
    buildTimestampUtc: "2026-01-02T03:04:05.000Z",
    artifacts,
    artifactSizes,
    sha256,
  }, null, 2));
  return {
    directory,
    sourceDirectory,
    commit,
    tag,
    notes: "Release fixture notes\n",
    binaries: binaryFiles,
  };
}

class FakeReleaseApi {
  constructor({
    commit,
    release = null,
    releases = release ? [release] : [],
    releasePages = null,
    latest = null,
    assets = [],
    setLatestOnPublish = true,
  }) {
    this.commit = commit;
    this.release = release;
    this.releases = releases;
    this.releasePages = releasePages;
    this.latest = latest;
    this.assets = assets;
    this.nextAssetId = 100;
    this.updates = 0;
    this.deletes = 0;
    this.uploads = 0;
    this.releaseListCalls = 0;
    this.setLatestOnPublish = setLatestOnPublish;
  }

  async resolveTagCommit() { return this.commit; }
  async getReleaseByTag() { return this.release && !this.release.draft ? this.release : null; }
  async listReleases() {
    this.releaseListCalls += 1;
    return this.releasePages ? this.releasePages.flat() : this.releases;
  }
  async getLatestRelease() { return this.latest; }
  async createRelease(_repository, data) {
    this.release = { id: 1, html_url: "https://example.test/release", ...data };
    this.releases = [this.release];
    this.assets = [];
    return this.release;
  }
  async updateRelease(_repository, _id, data) {
    this.updates += 1;
    Object.assign(this.release, data);
    if (data.draft === false && data.make_latest === "true" && this.setLatestOnPublish) this.latest = this.release;
    return this.release;
  }
  async listAssets() { return this.assets; }
  async readAsset(asset) { return asset.bytes; }
  async deleteAsset(_repository, id) {
    this.deletes += 1;
    this.assets = this.assets.filter((asset) => asset.id !== id);
  }
  async uploadAsset(_release, file) {
    this.uploads += 1;
    const bytes = fs.readFileSync(file.path);
    const asset = {
      id: this.nextAssetId++,
      name: file.name,
      size: bytes.length,
      state: "uploaded",
      bytes,
    };
    this.assets.push(asset);
    return asset;
  }
}

test("release listing includes drafts and paginates", async () => {
  const firstPage = Array.from({ length: 100 }, (_, id) => ({ id, draft: false }));
  const requests = [];
  const api = createGitHubReleaseApi({
    token: "test-token",
    apiUrl: "https://api.example.test",
    fetchImpl: async (url) => {
      requests.push(String(url));
      const releases = requests.length === 1 ? firstPage : [{ id: 101, draft: true }];
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify(releases),
      };
    },
  });

  const releases = await api.listReleases("fixture/project");
  assert.equal(releases.length, 101);
  assert.deepEqual(requests.map((url) => new URL(url).searchParams.get("page")), ["1", "2"]);
  assert.ok(releases.some((release) => release.draft));
});

test("GitHub upload preserves the expected filename and validates the returned asset", async (context) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ghr-upload-"));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bytes = Buffer.from("release metadata fixture");
  const file = { name: "build-metadata.json", path: path.join(root, "build-metadata.json"), size: bytes.length };
  fs.writeFileSync(file.path, bytes);
  let request;
  const api = createGitHubReleaseApi({
    token: "test-token",
    apiUrl: "https://api.example.test",
    fetchImpl: async (url, options) => {
      request = { url: String(url), options };
      const received = [];
      for await (const chunk of options.body) received.push(chunk);
      assert.deepEqual(Buffer.concat(received), bytes);
      return {
        ok: true,
        status: 201,
        json: async () => ({ id: 42, name: file.name, size: file.size, state: "uploaded" }),
      };
    },
  });

  const asset = await api.uploadAsset({
    id: 7,
    upload_url: "https://uploads.github.com/repos/fixture/project/releases/7/assets{?name,label}",
  }, file);
  assert.equal(new URL(request.url).searchParams.get("name"), file.name);
  assert.equal(request.options.method, "POST");
  assert.deepEqual(asset, { id: 42, name: file.name, size: file.size, state: "uploaded" });

  const failingApi = createGitHubReleaseApi({
    token: "test-token",
    apiUrl: "https://api.example.test",
    fetchImpl: async (_url, options) => {
      for await (const _chunk of options.body) {
        // Consume the request stream as a real fetch implementation would.
      }
      return {
        ok: false,
        status: 503,
        text: async () => "temporary upload failure",
      };
    },
  });
  await assert.rejects(
    failingApi.uploadAsset({
      id: 7,
      upload_url: "https://uploads.github.com/repos/fixture/project/releases/7/assets{?name,label}",
    }, file),
    /HTTP 503: temporary upload failure/u,
  );
});

test("GitHub's dot-normalized executable filename is the expected upload response", async (context) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ghr-upload-canonical-"));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bytes = Buffer.from("portable executable fixture");
  const file = {
    name: "Git.History.Rewriter-Portable-0.2.0.exe",
    path: path.join(root, "portable.exe"),
    size: bytes.length,
  };
  fs.writeFileSync(file.path, bytes);
  let requestedName;
  const api = createGitHubReleaseApi({
    token: "test-token",
    apiUrl: "https://api.example.test",
    fetchImpl: async (url, options) => {
      requestedName = new URL(url).searchParams.get("name");
      for await (const _chunk of options.body) {
        // Consume the upload stream as a real fetch implementation would.
      }
      return {
        ok: true,
        status: 201,
        json: async () => ({ id: 43, name: "Git.History.Rewriter-Portable-0.2.0.exe", size: file.size, state: "uploaded" }),
      };
    },
  });

  const asset = await api.uploadAsset({
    id: 7,
    upload_url: "https://uploads.github.com/repos/fixture/project/releases/7/assets{?name,label}",
  }, file);
  assert.equal(requestedName, "Git.History.Rewriter-Portable-0.2.0.exe");
  assert.equal(asset.name, "Git.History.Rewriter-Portable-0.2.0.exe");
});

test("refuses a spaced upload filename before contacting GitHub", async (context) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ghr-upload-spaced-"));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = {
    name: "Git History Rewriter-Portable-0.2.0.exe",
    path: path.join(root, "portable.exe"),
    size: 1,
  };
  fs.writeFileSync(file.path, "x");
  let contactedGitHub = false;
  const api = createGitHubReleaseApi({
    token: "test-token",
    apiUrl: "https://api.example.test",
    fetchImpl: async () => {
      contactedGitHub = true;
      throw new Error("upload should not be attempted");
    },
  });

  await assert.rejects(
    api.uploadAsset({
      id: 7,
      upload_url: "https://uploads.github.com/repos/fixture/project/releases/7/assets{?name,label}",
    }, file),
    /must use its canonical GitHub filename 'Git\.History\.Rewriter-Portable-0\.2\.0\.exe'/u,
  );
  assert.equal(contactedGitHub, false);
});

test("electron-builder configures canonical dotted Windows asset filenames", () => {
  const packageJson = JSON.parse(fs.readFileSync("package.json", "utf8"));
  assert.equal(packageJson.build.win.artifactName, "Git.History.Rewriter-Setup-${version}.${ext}");
  assert.equal(packageJson.build.portable.artifactName, "Git.History.Rewriter-Portable-${version}.${ext}");
});

test("checksum script hashes exactly the two public executable formats", (context) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ghr-checksum-"));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "Git.History.Rewriter-Setup-0.2.0.exe"), "installer");
  fs.writeFileSync(path.join(root, "Git.History.Rewriter-Portable-0.2.0.exe"), "portable");

  run(process.execPath, ["scripts/generate-checksums.mjs", `--directory=${root}`], { cwd: process.cwd() });
  const sums = fs.readFileSync(path.join(root, "SHA256SUMS.txt"), "utf8");
  assert.match(sums, /Git\.History\.Rewriter-Setup-0\.2\.0\.exe/u);
  assert.match(sums, /Git\.History\.Rewriter-Portable-0\.2\.0\.exe/u);
  assert.doesNotMatch(sums, /Git History Rewriter/u);
  assert.equal(sums.trim().split("\n").length, 2);
});

test("Windows smoke-test helpers handle scalar collections and registry paths", {
  skip: process.platform !== "win32",
}, () => {
  const testScript = path.join(process.cwd(), "scripts/windows-smoke-test.helpers.test.ps1");
  run("pwsh", ["-NoLogo", "-NoProfile", "-File", testScript], { cwd: process.cwd() });
});

test("metadata works without npm in PATH and preserves exact dependency versions and schema", (context) => {
  const { root, release } = createMetadataFixture(context);
  const emptyPath = path.join(root, "empty-path");
  fs.mkdirSync(emptyPath);
  const result = runMetadata(root, release, { pathValue: emptyPath });
  assert.equal(result.status, 0, result.stderr);
  const metadata = JSON.parse(fs.readFileSync(path.join(release, "build-metadata.json"), "utf8"));
  assert.equal(metadata.electronBuilderVersion, "26.18.0");
  assert.equal(metadata.electronVersion, "39.8.10");
  assert.equal(metadata.npmVersion, "11.6.2");
  assert.equal(metadata.nodeVersion, "v24.22.0");
  const lock = fs.readFileSync(path.join(root, "package-lock.json"));
  assert.equal(metadata.lockfile.sha256, crypto.createHash("sha256").update(lock).digest("hex"));
  for (const artifact of ["App-Setup.exe", "App-Portable.exe"]) {
    const bytes = fs.readFileSync(path.join(release, artifact));
    assert.equal(metadata.sha256[artifact], crypto.createHash("sha256").update(bytes).digest("hex"));
    assert.equal(metadata.artifactSizes[artifact], bytes.length);
  }
  for (const field of [
    "applicationName", "applicationVersion", "gitTag", "commitSha", "branch",
    "platform", "architecture", "nodeVersion", "npmVersion", "packageManager",
    "lockfile", "electronBuilderVersion", "electronVersion", "githubWorkflowRunId",
    "githubWorkflowRunAttempt", "buildTimestampUtc", "artifacts", "sha256",
  ]) {
    assert.ok(Object.hasOwn(metadata, field), `Expected metadata field '${field}'.`);
  }
});

test("metadata fails clearly when npm version metadata is missing", (context) => {
  const { root, release } = createMetadataFixture(context);
  const result = runMetadata(root, release, { includeNpmVersion: false });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Missing required --npm-version metadata argument/u);
});

test("metadata rejects malformed npm version metadata", (context) => {
  const { root, release } = createMetadataFixture(context);
  const result = runMetadata(root, release, { npmVersion: "npm-eleven" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Invalid npm version 'npm-eleven'/u);
});

test("metadata fails clearly when either dependency has no resolved lockfile version", (context) => {
  for (const packageName of ["electron", "electron-builder"]) {
    const resolvedVersions = { electron: "39.8.10", "electron-builder": "26.18.0" };
    delete resolvedVersions[packageName];
    const { root, release } = createMetadataFixture(context, { resolvedVersions });
    const result = runMetadata(root, release);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, new RegExp(`${packageName} resolved version is missing from package-lock\\.json`, "u"));
  }
});

test("metadata fails clearly when a dependency is not declared in package.json", (context) => {
  const { root, release } = createMetadataFixture(context, {
    packageDependencies: { electron: "^39.2.3" },
  });
  const result = runMetadata(root, release);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /electron-builder is missing from package\.json dependencies and devDependencies/u);
});

test("metadata fails clearly when a lockfile version conflicts with the declared range", (context) => {
  const { root, release } = createMetadataFixture(context, {
    packageDependencies: { electron: "^40.0.0", "electron-builder": "^26.0.12" },
  });
  const result = runMetadata(root, release);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /electron lockfile version '39\.8\.10' does not satisfy package\.json declaration '\^40\.0\.0'/u);
});

test("publishes when draft lookup-by-tag is unavailable and safely no-ops on rerun", async (context) => {
  const fixture = createPublishFixture(context);
  const api = new FakeReleaseApi({ commit: fixture.commit });
  const first = await publishRelease(api, {
    repository: "fixture/project",
    tag: fixture.tag,
    commit: fixture.commit,
    directory: fixture.directory,
    notes: fixture.notes,
    sourceDirectory: fixture.sourceDirectory,
  });
  assert.equal(first.status, "published");
  assert.equal(api.release.draft, false);
  assert.equal(api.release.prerelease, false);
  assert.equal(api.assets.length, 4);
  assert.equal(api.latest.tag_name, fixture.tag);
  assert.ok(api.releaseListCalls >= 1, "draft discovery should use the release list");
  const updateCount = api.updates;

  const repeat = await publishRelease(api, {
    repository: "fixture/project",
    tag: fixture.tag,
    commit: fixture.commit,
    directory: fixture.directory,
    notes: fixture.notes,
    sourceDirectory: fixture.sourceDirectory,
  });
  assert.equal(repeat.status, "already-published");
  assert.equal(api.updates, updateCount);
});

test("deduplicates the same release ID when it appears on multiple API pages", async (context) => {
  const fixture = createPublishFixture(context);
  const draft = {
    id: 7,
    html_url: "https://example.test/release",
    tag_name: fixture.tag,
    target_commitish: "main",
    name: fixture.tag,
    body: fixture.notes,
    draft: true,
    prerelease: false,
  };
  const api = new FakeReleaseApi({
    commit: fixture.commit,
    release: draft,
    releasePages: [[draft], [draft]],
  });

  const result = await publishRelease(api, {
    repository: "fixture/project",
    tag: fixture.tag,
    commit: fixture.commit,
    directory: fixture.directory,
    notes: fixture.notes,
    sourceDirectory: fixture.sourceDirectory,
  });
  assert.equal(result.status, "published");
  assert.equal(api.release.id, draft.id);
});

test("refuses multiple drafts for the same tag without modifying either", async (context) => {
  const fixture = createPublishFixture(context);
  const drafts = [11, 12].map((id) => ({
    id,
    tag_name: fixture.tag,
    target_commitish: "main",
    name: fixture.tag,
    body: fixture.notes,
    draft: true,
    prerelease: false,
  }));
  const api = new FakeReleaseApi({ commit: fixture.commit, releases: drafts });

  await assert.rejects(
    publishRelease(api, {
      repository: "fixture/project",
      tag: fixture.tag,
      commit: fixture.commit,
      directory: fixture.directory,
      notes: fixture.notes,
      sourceDirectory: fixture.sourceDirectory,
    }),
    /Multiple GitHub releases exist.*ID 11.*ID 12/u,
  );
  assert.equal(api.updates, 0);
  assert.equal(api.deletes, 0);
  assert.equal(api.uploads, 0);
});

test("refuses a draft and published release sharing the same tag", async (context) => {
  const fixture = createPublishFixture(context);
  const draft = {
    id: 21,
    tag_name: fixture.tag,
    target_commitish: "main",
    name: fixture.tag,
    body: fixture.notes,
    draft: true,
    prerelease: false,
  };
  const published = {
    id: 22,
    tag_name: fixture.tag,
    target_commitish: fixture.commit,
    name: fixture.tag,
    body: fixture.notes,
    draft: false,
    prerelease: false,
  };
  const api = new FakeReleaseApi({
    commit: fixture.commit,
    release: published,
    releases: [draft, published],
  });

  await assert.rejects(
    publishRelease(api, {
      repository: "fixture/project",
      tag: fixture.tag,
      commit: fixture.commit,
      directory: fixture.directory,
      notes: fixture.notes,
      sourceDirectory: fixture.sourceDirectory,
    }),
    /Multiple GitHub releases exist.*(?:draft.*published|published.*draft)/u,
  );
  assert.equal(api.updates, 0);
  assert.equal(api.deletes, 0);
});

test("refuses same-tag releases with different target commitishes", async (context) => {
  const fixture = createPublishFixture(context);
  const records = [
    { id: 31, target_commitish: fixture.commit },
    { id: 32, target_commitish: "b".repeat(40) },
  ].map((details) => ({
    ...details,
    tag_name: fixture.tag,
    name: fixture.tag,
    body: fixture.notes,
    draft: true,
    prerelease: false,
  }));
  const api = new FakeReleaseApi({ commit: fixture.commit, releases: records });

  await assert.rejects(
    publishRelease(api, {
      repository: "fixture/project",
      tag: fixture.tag,
      commit: fixture.commit,
      directory: fixture.directory,
      notes: fixture.notes,
      sourceDirectory: fixture.sourceDirectory,
    }),
    /target .*target/u,
  );
  assert.equal(api.updates, 0);
  assert.equal(api.deletes, 0);
});

test("already-published release verification does not require byte-for-byte reproducible rebuilds", async (context) => {
  const fixture = createPublishFixture(context);
  const api = new FakeReleaseApi({ commit: fixture.commit });
  const options = {
    repository: "fixture/project",
    tag: fixture.tag,
    commit: fixture.commit,
    directory: fixture.directory,
    notes: fixture.notes,
    sourceDirectory: fixture.sourceDirectory,
  };
  await publishRelease(api, options);
  const updateCount = api.updates;

  const metadataPath = path.join(fixture.directory, "build-metadata.json");
  const metadata = JSON.parse(fs.readFileSync(metadataPath, "utf8"));
  const binaryNames = metadata.artifacts.filter((name) => name.endsWith(".exe"));
  for (const name of binaryNames) {
    fs.writeFileSync(path.join(fixture.directory, name), `rebuilt bytes for ${name}`);
  }
  const checksumLines = binaryNames
    .map((name) => {
      const bytes = fs.readFileSync(path.join(fixture.directory, name));
      const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
      metadata.sha256[name] = sha256;
      metadata.artifactSizes[name] = bytes.length;
      return `${sha256}  ${name}`;
    })
    .sort((a, b) => a.localeCompare(b));
  fs.writeFileSync(path.join(fixture.directory, "SHA256SUMS.txt"), `${checksumLines.join("\n")}\n`);
  const checksumBytes = fs.readFileSync(path.join(fixture.directory, "SHA256SUMS.txt"));
  metadata.sha256["SHA256SUMS.txt"] = crypto.createHash("sha256").update(checksumBytes).digest("hex");
  metadata.artifactSizes["SHA256SUMS.txt"] = checksumBytes.length;
  fs.writeFileSync(metadataPath, JSON.stringify(metadata, null, 2));

  const result = await publishRelease(api, options);
  assert.equal(result.status, "already-published");
  assert.equal(api.updates, updateCount);
});

test("reuses a valid draft asset and uploads the remaining assets", async (context) => {
  const fixture = createPublishFixture(context);
  const installerPath = path.join(fixture.directory, fixture.binaries[0][0]);
  const installerBytes = fs.readFileSync(installerPath);
  const goodAsset = {
    id: 1,
    name: path.basename(installerPath),
    size: installerBytes.length,
    state: "uploaded",
    bytes: installerBytes,
  };
  const api = new FakeReleaseApi({
    commit: fixture.commit,
    release: {
      id: 1,
      html_url: "https://example.test/release",
      tag_name: fixture.tag,
      name: fixture.tag,
      body: "old draft notes",
      draft: true,
      prerelease: false,
    },
    assets: [goodAsset],
  });

  const result = await publishRelease(api, {
    repository: "fixture/project",
    tag: fixture.tag,
    commit: fixture.commit,
    directory: fixture.directory,
    notes: fixture.notes,
    sourceDirectory: fixture.sourceDirectory,
  });
  assert.equal(result.status, "published");
  assert.ok(api.assets.some((asset) => asset.id === goodAsset.id), "valid installer asset should be preserved");
  assert.equal(api.assets.length, 4);
  assert.equal(api.uploads, 3);
  assert.equal(api.deletes, 0);
  assert.ok(api.releaseListCalls > 0, "existing drafts should be recovered from the release list");
});

test("recovers a canonical dot-named asset after the upload response is lost", async (context) => {
  const fixture = createPublishFixture(context);
  const api = new FakeReleaseApi({ commit: fixture.commit });
  const uploadAsset = api.uploadAsset.bind(api);
  let lostResponse = false;
  api.uploadAsset = async (release, file) => {
    const asset = await uploadAsset(release, file);
    if (!lostResponse && file.name.includes("-Portable-")) {
      lostResponse = true;
      throw new Error("simulated lost upload response");
    }
    return asset;
  };

  const result = await publishRelease(api, {
    repository: "fixture/project",
    tag: fixture.tag,
    commit: fixture.commit,
    directory: fixture.directory,
    notes: fixture.notes,
    sourceDirectory: fixture.sourceDirectory,
  });
  assert.equal(result.status, "published");
  const portableName = fixture.binaries[1][0];
  assert.equal(api.assets.filter((asset) => asset.name === portableName).length, 1);
  assert.equal(api.deletes, 0);
});

test("missing local portable executable fails before creating a release", async (context) => {
  const fixture = createPublishFixture(context);
  fs.unlinkSync(path.join(fixture.directory, fixture.binaries[1][0]));
  const api = new FakeReleaseApi({ commit: fixture.commit });

  await assert.rejects(
    publishRelease(api, {
      repository: "fixture/project",
      tag: fixture.tag,
      commit: fixture.commit,
      directory: fixture.directory,
      notes: fixture.notes,
      sourceDirectory: fixture.sourceDirectory,
    }),
    /Unexpected release asset inventory/u,
  );
  assert.equal(api.release, null);
});

test("portable upload failure remains a failure and does not publish an incomplete draft", async (context) => {
  const fixture = createPublishFixture(context);
  const api = new FakeReleaseApi({ commit: fixture.commit });
  const uploadAsset = api.uploadAsset.bind(api);
  api.uploadAsset = async (release, file) => {
    if (file.name.includes("-Portable-")) {
      throw new Error(`Could not upload '${file.name}': HTTP 503: simulated failure`);
    }
    return uploadAsset(release, file);
  };

  await assert.rejects(
    publishRelease(api, {
      repository: "fixture/project",
      tag: fixture.tag,
      commit: fixture.commit,
      directory: fixture.directory,
      notes: fixture.notes,
      sourceDirectory: fixture.sourceDirectory,
    }),
    /Portable.*HTTP 503/u,
  );
  assert.equal(api.release.draft, true);
  assert.equal(api.updates, 0);
});

test("conflicting or unexpected draft assets fail without deletion or note updates", async (context) => {
  const fixture = createPublishFixture(context);
  const portableName = fixture.binaries[1][0];
  const portablePath = path.join(fixture.directory, portableName);
  const expectedSize = fs.statSync(portablePath).size;
  const installerName = fixture.binaries[0][0];
  const installerBytes = fs.readFileSync(path.join(fixture.directory, installerName));
  const cases = [
    {
      asset: {
        id: 41,
        name: portableName,
        size: expectedSize,
        state: "uploaded",
        bytes: Buffer.alloc(expectedSize, 0x78),
      },
      error: /conflicting contents/u,
    },
    {
      asset: {
        id: 42,
        name: "Git History Rewriter-Portable-0.2.0.exe",
        size: Buffer.byteLength("legacy portable"),
        state: "uploaded",
        bytes: Buffer.from("legacy portable"),
      },
      extraAssets: [{
        id: 43,
        name: installerName,
        size: installerBytes.length,
        state: "uploaded",
        bytes: installerBytes,
      }],
      error: /unexpected asset 'Git History Rewriter-Portable-0\.2\.0\.exe'/u,
    },
  ];

  for (const { asset, extraAssets = [], error } of cases) {
    const api = new FakeReleaseApi({
      commit: fixture.commit,
      release: {
        id: 1,
        html_url: "https://example.test/release",
        tag_name: fixture.tag,
        target_commitish: "main",
        name: fixture.tag,
        body: "old draft notes",
        draft: true,
        prerelease: false,
      },
      assets: [asset, ...extraAssets],
    });
    await assert.rejects(
      publishRelease(api, {
        repository: "fixture/project",
        tag: fixture.tag,
        commit: fixture.commit,
        directory: fixture.directory,
        notes: fixture.notes,
        sourceDirectory: fixture.sourceDirectory,
      }),
      error,
    );
    assert.equal(api.updates, 0);
    assert.equal(api.deletes, 0);
    assert.equal(api.uploads, 0);
    assert.deepEqual(api.assets, [asset, ...extraAssets]);
  }
});

test("refuses duplicate same-name draft assets without changing the draft", async (context) => {
  const fixture = createPublishFixture(context);
  const portableName = fixture.binaries[1][0];
  const portableBytes = fs.readFileSync(path.join(fixture.directory, portableName));
  const duplicateAssets = [51, 52].map((id) => ({
    id,
    name: portableName,
    size: portableBytes.length,
    state: "uploaded",
    bytes: portableBytes,
  }));
  const api = new FakeReleaseApi({
    commit: fixture.commit,
    release: {
      id: 1,
      html_url: "https://example.test/release",
      tag_name: fixture.tag,
      target_commitish: "main",
      name: fixture.tag,
      body: fixture.notes,
      draft: true,
      prerelease: false,
    },
    assets: duplicateAssets,
  });

  await assert.rejects(
    publishRelease(api, {
      repository: "fixture/project",
      tag: fixture.tag,
      commit: fixture.commit,
      directory: fixture.directory,
      notes: fixture.notes,
      sourceDirectory: fixture.sourceDirectory,
    }),
    /multiple assets named 'Git\.History\.Rewriter-Portable/u,
  );
  assert.equal(api.updates, 0);
  assert.equal(api.deletes, 0);
  assert.equal(api.uploads, 0);
  assert.deepEqual(api.assets, duplicateAssets);
});

test("safely resumes publication after an interrupted draft upload", async (context) => {
  const fixture = createPublishFixture(context);
  const api = new FakeReleaseApi({ commit: fixture.commit });
  const uploadAsset = api.uploadAsset.bind(api);
  let interrupted = false;
  let uploadAttempts = 0;
  api.uploadAsset = async (release, file) => {
    uploadAttempts += 1;
    if (!interrupted && uploadAttempts === 2) {
      interrupted = true;
      throw new Error("simulated interruption after the first asset upload");
    }
    return uploadAsset(release, file);
  };
  const options = {
    repository: "fixture/project",
    tag: fixture.tag,
    commit: fixture.commit,
    directory: fixture.directory,
    notes: fixture.notes,
    sourceDirectory: fixture.sourceDirectory,
  };

  await assert.rejects(publishRelease(api, options), /simulated interruption/u);
  assert.equal(api.release.draft, true);
  assert.equal(api.assets.length, 1);
  assert.equal(api.updates, 0);
  assert.equal(api.deletes, 0);

  const result = await publishRelease(api, options);
  assert.equal(result.status, "published");
  assert.equal(api.assets.length, 4);
  assert.equal(api.deletes, 0);
  assert.equal(api.release.draft, false);
});

test("verification retries short-lived asset-list visibility and still requires every asset", async (context) => {
  const fixture = createPublishFixture(context);
  const api = new FakeReleaseApi({ commit: fixture.commit });
  const listAssets = api.listAssets.bind(api);
  let listCalls = 0;
  api.listAssets = async (...args) => {
    listCalls += 1;
    if (listCalls === 2) return [];
    return listAssets(...args);
  };

  const result = await publishRelease(api, {
    repository: "fixture/project",
    tag: fixture.tag,
    commit: fixture.commit,
    directory: fixture.directory,
    notes: fixture.notes,
    sourceDirectory: fixture.sourceDirectory,
  });
  assert.equal(result.status, "published");
  assert.ok(listCalls >= 3, "verification should retry after an incomplete asset-list response");
});

test("verification fails if a successful upload response never becomes visible", async (context) => {
  const fixture = createPublishFixture(context);
  const api = new FakeReleaseApi({ commit: fixture.commit });
  const uploadAsset = api.uploadAsset.bind(api);
  api.uploadAsset = async (release, file) => {
    const uploaded = await uploadAsset(release, file);
    if (file.name.includes("-Portable-")) {
      api.assets = api.assets.filter((asset) => asset.id !== uploaded.id);
    }
    return uploaded;
  };

  await assert.rejects(
    publishRelease(api, {
      repository: "fixture/project",
      tag: fixture.tag,
      commit: fixture.commit,
      directory: fixture.directory,
      notes: fixture.notes,
      sourceDirectory: fixture.sourceDirectory,
    }),
    /missing asset 'Git\.History\.Rewriter-Portable-0\.2\.0\.exe'/u,
  );
  assert.equal(api.release.draft, true);
});

test("published asset mismatch fails without modifying the published release", async (context) => {
  const fixture = createPublishFixture(context);
  const api = new FakeReleaseApi({ commit: fixture.commit });
  await publishRelease(api, {
    repository: "fixture/project",
    tag: fixture.tag,
    commit: fixture.commit,
    directory: fixture.directory,
    notes: fixture.notes,
    sourceDirectory: fixture.sourceDirectory,
  });
  const published = api.release;
  const validAsset = api.assets.find((asset) => asset.name.endsWith(`-Setup-${fixture.tag.slice(1)}.exe`));
  validAsset.bytes = Buffer.alloc(validAsset.size, 0x78);

  await assert.rejects(
    publishRelease(api, {
      repository: "fixture/project",
      tag: fixture.tag,
      commit: fixture.commit,
      directory: fixture.directory,
      notes: fixture.notes,
      sourceDirectory: fixture.sourceDirectory,
    }),
    /Published metadata SHA-256 mismatch/u,
  );
  assert.equal(api.release, published);
  assert.equal(api.updates, 1);
  assert.equal(api.deletes, 0);
});

test("published tag, commit, and notes conflicts fail without modifying the release", async (context) => {
  const fixture = createPublishFixture(context);
  const api = new FakeReleaseApi({ commit: fixture.commit });
  const options = {
    repository: "fixture/project",
    tag: fixture.tag,
    commit: fixture.commit,
    directory: fixture.directory,
    notes: fixture.notes,
    sourceDirectory: fixture.sourceDirectory,
  };
  await publishRelease(api, options);
  const published = api.release;
  const updateCount = api.updates;

  await assert.rejects(
    publishRelease(api, { ...options, notes: "conflicting notes\n" }),
    /release notes do not match/u,
  );
  assert.equal(published.body, fixture.notes);

  published.tag_name = "v9.9.9";
  await assert.rejects(publishRelease(api, options), /wrong tag/u);
  published.tag_name = fixture.tag;

  api.commit = "b".repeat(40);
  await assert.rejects(publishRelease(api, options), /Remote tag resolves to/u);
  assert.equal(api.release, published);
  assert.equal(api.updates, updateCount);
  assert.equal(api.deletes, 0);
});

test("refuses to recover a draft whose prerelease classification conflicts", async (context) => {
  const fixture = createPublishFixture(context, { tag: "v0.2.0-rc.1" });
  const api = new FakeReleaseApi({
    commit: fixture.commit,
    release: {
      id: 1, tag_name: fixture.tag, name: fixture.tag, body: fixture.notes,
      draft: true, prerelease: false, html_url: "https://example.test/release",
    },
  });
  await assert.rejects(
    publishRelease(api, {
      repository: "fixture/project",
      tag: fixture.tag,
      commit: fixture.commit,
      directory: fixture.directory,
      notes: fixture.notes,
      sourceDirectory: fixture.sourceDirectory,
    }),
    /prerelease classification conflicts/u,
  );
  assert.equal(api.updates, 0);
  assert.equal(api.deletes, 0);
});

test("refuses to publish metadata whose lockfile hash does not match the release source", async (context) => {
  const fixture = createPublishFixture(context);
  fs.appendFileSync(path.join(fixture.sourceDirectory, "package-lock.json"), " ");
  const api = new FakeReleaseApi({ commit: fixture.commit });
  await assert.rejects(
    publishRelease(api, {
      repository: "fixture/project",
      tag: fixture.tag,
      commit: fixture.commit,
      directory: fixture.directory,
      notes: fixture.notes,
      sourceDirectory: fixture.sourceDirectory,
    }),
    /lockfile SHA-256 does not match the release source/u,
  );
  assert.equal(api.release, null);
});

test("refuses to publish an older stable release over a newer latest release", async (context) => {
  const fixture = createPublishFixture(context);
  const api = new FakeReleaseApi({
    commit: fixture.commit,
    latest: { tag_name: "v0.3.0", prerelease: false },
  });
  await assert.rejects(
    publishRelease(api, {
      repository: "fixture/project",
      tag: fixture.tag,
      commit: fixture.commit,
      directory: fixture.directory,
      notes: fixture.notes,
      sourceDirectory: fixture.sourceDirectory,
    }),
    /already has v0\.3\.0 as the latest stable release/u,
  );
  assert.equal(api.release, null);
});

test("fails if a newly published stable release does not become latest", async (context) => {
  const fixture = createPublishFixture(context);
  const api = new FakeReleaseApi({
    commit: fixture.commit,
    latest: { tag_name: "v0.1.0", prerelease: false },
    setLatestOnPublish: false,
  });
  await assert.rejects(
    publishRelease(api, {
      repository: "fixture/project",
      tag: fixture.tag,
      commit: fixture.commit,
      directory: fixture.directory,
      notes: fixture.notes,
      sourceDirectory: fixture.sourceDirectory,
    }),
    /newer than GitHub's latest release/u,
  );
  assert.equal(api.release.draft, false);
  assert.equal(api.latest.tag_name, "v0.1.0");
});

test("publishes prereleases without changing the latest stable release", async (context) => {
  const fixture = createPublishFixture(context, { tag: "v0.2.0-rc.1" });
  const latestStable = { tag_name: "v0.1.0", prerelease: false };
  const api = new FakeReleaseApi({ commit: fixture.commit, latest: latestStable });
  const result = await publishRelease(api, {
    repository: "fixture/project",
    tag: fixture.tag,
    commit: fixture.commit,
    directory: fixture.directory,
    notes: fixture.notes,
    sourceDirectory: fixture.sourceDirectory,
  });
  assert.equal(result.status, "published");
  assert.equal(api.release.prerelease, true);
  assert.equal(api.latest, latestStable);
});

test("stable SemVer build metadata with hyphens is not classified as a prerelease", async (context) => {
  const fixture = createPublishFixture(context, { tag: "v0.2.0+build-id" });
  const api = new FakeReleaseApi({ commit: fixture.commit });
  const result = await publishRelease(api, {
    repository: "fixture/project",
    tag: fixture.tag,
    commit: fixture.commit,
    directory: fixture.directory,
    notes: fixture.notes,
    sourceDirectory: fixture.sourceDirectory,
  });
  assert.equal(result.status, "published");
  assert.equal(api.release.prerelease, false);
  assert.equal(api.latest.tag_name, fixture.tag);
});

test("release notes categorize conventional commits without inventing ambiguous changes", (context) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ghr-notes-"));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const script = path.join(process.cwd(), "scripts/generate-release-notes.mjs");

  run("git", ["init", "-b", "main"], { cwd: root });
  run("git", ["config", "user.name", "Release Test"], { cwd: root });
  run("git", ["config", "user.email", "release@example.com"], { cwd: root });
  fs.writeFileSync(path.join(root, "README.md"), "initial");
  run("git", ["add", "README.md"], { cwd: root });
  run("git", ["commit", "-m", "feat: add portable mode"], { cwd: root });
  run("git", ["tag", "v0.2.0"], { cwd: root });

  run(process.execPath, [script, "--tag=v0.2.0"], {
    cwd: root,
    env: { ...process.env, GITHUB_REPOSITORY: "devDacs/git-history-rewriter-app" },
  });
  const notes = fs.readFileSync(path.join(root, "release-notes.md"), "utf8");
  assert.match(notes, /Initial release/u);
  assert.match(notes, /full changelog/iu);
});

test("manual tag validation outputs the requested tag commit instead of branch HEAD", (context) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ghr-manual-tag-"));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const script = path.join(process.cwd(), "scripts/validate-version.mjs");

  run("git", ["init", "-b", "main"], { cwd: root });
  run("git", ["config", "user.name", "Release Test"], { cwd: root });
  run("git", ["config", "user.email", "release@example.com"], { cwd: root });
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "fixture", version: "0.2.0" }));
  writeLockfile(root, "0.2.0");
  fs.writeFileSync(path.join(root, "README.md"), "tag target");
  run("git", ["add", "."], { cwd: root });
  run("git", ["commit", "-m", "prepare release"], { cwd: root });
  run("git", ["tag", "v0.2.0"], { cwd: root });
  const tagCommit = run("git", ["rev-parse", "v0.2.0^{commit}"], { cwd: root }).trim();

  fs.writeFileSync(path.join(root, "README.md"), "later main commit");
  run("git", ["add", "README.md"], { cwd: root });
  run("git", ["commit", "-m", "advance main after tag"], { cwd: root });
  const branchHead = run("git", ["rev-parse", "HEAD"], { cwd: root }).trim();
  assert.notEqual(branchHead, tagCommit);

  const output = run(process.execPath, [script], {
    cwd: root,
    env: {
      ...process.env,
      RELEASE_TAG: "v0.2.0",
      GITHUB_OUTPUT: path.join(root, "manual-output.txt"),
    },
  });
  const commitLine = output.split(/\r\n|\n|\r/u).find((line) => line.startsWith("commit="));
  assert.equal(commitLine, `commit=${tagCommit}`, `Expected the requested tag commit in output: ${output}`);
  assert.notEqual(commitLine, `commit=${branchHead}`, `Branch HEAD was emitted instead of tag commit: ${output}`);
});

test("SemVer validation selects stable and prerelease comparison tags", (context) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ghr-version-"));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const script = path.join(process.cwd(), "scripts/validate-version.mjs");

  run("git", ["init", "-b", "main"], { cwd: root });
  run("git", ["config", "user.name", "Release Test"], { cwd: root });
  run("git", ["config", "user.email", "release@example.com"], { cwd: root });
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({
    name: "fixture",
    version: "0.1.0",
  }));
  writeLockfile(root, "0.1.0");
  fs.writeFileSync(path.join(root, "README.md"), "initial");
  run("git", ["add", "."], { cwd: root });
  run("git", ["commit", "-m", "initial"], { cwd: root });
  run("git", ["tag", "v0.1.0"], { cwd: root });

  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({
    name: "fixture",
    version: "0.2.0-alpha.1",
  }));
  writeLockfile(root, "0.2.0-alpha.1");
  run("git", ["add", "package.json", "package-lock.json"], { cwd: root });
  run("git", ["commit", "-m", "prepare alpha"], { cwd: root });
  run("git", ["tag", "v0.2.0-alpha.1"], { cwd: root });

  const alphaOutput = run(process.execPath, [script, "--tag=v0.2.0-alpha.1"], {
    cwd: root,
    env: { ...process.env, GITHUB_OUTPUT: path.join(root, "alpha-output.txt") },
  });
  assert.match(alphaOutput, /previous_tag=v0\.1\.0/u);

  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({
    name: "fixture",
    version: "0.2.0-beta.1",
  }));
  writeLockfile(root, "0.2.0-beta.1");
  run("git", ["add", "package.json", "package-lock.json"], { cwd: root });
  run("git", ["commit", "-m", "prepare beta"], { cwd: root });
  run("git", ["tag", "v0.2.0-beta.1"], { cwd: root });

  const output = run(process.execPath, [script, "--tag=v0.2.0-beta.1"], {
    cwd: root,
    env: { ...process.env, GITHUB_OUTPUT: path.join(root, "github-output.txt") },
  });
  assert.match(output, /previous_tag=v0\.2\.0-alpha\.1/u);
  assert.match(output, /is_prerelease=true/u);
});

test("SemVer validation rejects package/tag mismatches", (context) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ghr-mismatch-"));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const script = path.join(process.cwd(), "scripts/validate-version.mjs");
  run("git", ["init", "-b", "main"], { cwd: root });
  run("git", ["config", "user.name", "Release Test"], { cwd: root });
  run("git", ["config", "user.email", "release@example.com"], { cwd: root });
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "fixture", version: "1.0.0" }));
  fs.writeFileSync(path.join(root, "README.md"), "initial");
  run("git", ["add", "."], { cwd: root });
  run("git", ["commit", "-m", "initial"], { cwd: root });
  run("git", ["tag", "v1.0.1"], { cwd: root });

  try {
    run(process.execPath, [script, "--tag=v1.0.1"], { cwd: root });
    assert.fail("Mismatch unexpectedly passed");
  } catch (error) {
    assert.match(String(error.stderr || error.message), /Tag\/package version mismatch/u);
  }
});

test("SemVer validation rejects existing tags with equal precedence", (context) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ghr-ambiguous-version-"));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const script = path.join(process.cwd(), "scripts/validate-version.mjs");
  run("git", ["init", "-b", "main"], { cwd: root });
  run("git", ["config", "user.name", "Release Test"], { cwd: root });
  run("git", ["config", "user.email", "release@example.com"], { cwd: root });
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "fixture", version: "1.0.0+build.2" }));
  writeLockfile(root, "1.0.0+build.2");
  fs.writeFileSync(path.join(root, "README.md"), "initial");
  run("git", ["add", "."], { cwd: root });
  run("git", ["commit", "-m", "initial"], { cwd: root });
  run("git", ["tag", "v1.0.0+build.1"], { cwd: root });
  run("git", ["tag", "v1.0.0+build.2"], { cwd: root });

  try {
    run(process.execPath, [script, "--tag=v1.0.0+build.2"], { cwd: root });
    assert.fail("Ambiguous tag precedence unexpectedly passed");
  } catch (error) {
    assert.match(String(error.stderr || error.message), /equal SemVer precedence/u);
  }
});
