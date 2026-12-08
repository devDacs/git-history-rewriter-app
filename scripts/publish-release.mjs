import fs from "node:fs/promises";
import { createGitHubReleaseApi, publishRelease } from "./release-publisher.mjs";

const required = (name) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required.`);
  return value;
};

const repository = required("GITHUB_REPOSITORY");
const tag = required("RELEASE_TAG");
const commit = required("RELEASE_COMMIT");
const directory = process.env.RELEASE_ASSET_DIRECTORY ?? "public";
const notesPath = process.env.RELEASE_NOTES_PATH ?? "notes/release-notes.md";
const notes = await fs.readFile(notesPath, "utf8");
const api = createGitHubReleaseApi();
const result = await publishRelease(api, { repository, tag, commit, directory, notes });
if (process.env.GITHUB_OUTPUT) {
  await fs.appendFile(process.env.GITHUB_OUTPUT, `status=${result.status}\n`);
}
console.log(`Release ${result.tag}: ${result.status}${result.url ? ` (${result.url})` : ""}`);
