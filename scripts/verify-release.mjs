import fs from "node:fs/promises";
import { createGitHubReleaseApi, verifyPublishedRelease } from "./release-publisher.mjs";

const required = (name) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required.`);
  return value;
};

const repository = required("GITHUB_REPOSITORY");
const tag = required("RELEASE_TAG");
const commit = required("RELEASE_COMMIT");
const releaseStatus = required("RELEASE_STATUS");
if (!["published", "already-published"].includes(releaseStatus)) {
  throw new Error(`Unsupported publication status '${releaseStatus}'.`);
}
const directory = process.env.RELEASE_ASSET_DIRECTORY ?? "public";
const notesPath = process.env.RELEASE_NOTES_PATH ?? "notes/release-notes.md";
const notes = await fs.readFile(notesPath, "utf8");
const api = createGitHubReleaseApi();
const result = await verifyPublishedRelease(api, {
  repository,
  tag,
  commit,
  directory,
  notes,
  expectLatest: releaseStatus === "published",
  alreadyPublished: releaseStatus === "already-published",
});
console.log(`Verified published release ${result.tag}: ${result.url}`);
