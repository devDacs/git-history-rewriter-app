# Release Engineering

## Automatic release process

Pushing a valid `v*` tag starts the `Windows release` workflow. After every gate passes, the workflow creates or safely recovers the GitHub Release, publishes it automatically, and verifies the published assets. It does not leave a draft for manual publication.

The workflow builds on Windows, runs lint/unit/integration/release tests, independently installs and launches the NSIS installer and portable executable, generates checksums and provenance metadata, and only then grants `contents: write` to the isolated publishing job. Build, test, and notes jobs use read-only repository permissions; the final verification job is read-only.

## Prepare a stable or prerelease

Update the package and lockfile version on `main`, commit it, and push the commit before creating its tag:

```bash
npm version 0.2.0 --no-git-tag-version
git add package.json package-lock.json
git commit -m "chore(release): prepare v0.2.0"
git push origin main
git tag v0.2.0
git push origin v0.2.0
```

Prerelease tags use SemVer suffixes:

```bash
npm version 0.2.0-beta.1 --no-git-tag-version
git add package.json package-lock.json
git commit -m "chore(release): prepare v0.2.0-beta.1"
git push origin main
git tag v0.2.0-beta.1
git push origin v0.2.0-beta.1
```

The tag must exactly match `package.json`, its package-lock root version must also match, and its commit must be reachable from `main`. The workflow never creates or moves tags. Protect `main` and configure a `v*` tag ruleset to restrict tag creation to release maintainers and prevent update/deletion after creation.

## Manual dispatch and reruns

Use GitHub Actions -> **Windows release** -> **Run workflow**, and provide an existing tag. The workflow definition is taken from `main`; dispatching does not create or move the tag. A valid existing published release is verified and treated as a no-op. A compatible draft can be resumed and published after all gates pass; drafts with unexpected or conflicting assets are deliberately left unchanged and fail closed.

The workflow serializes release operations for the repository. Do not start a second release operation while one is queued or running.

## Version comparison and release notes

Release comparison uses SemVer-aware tags reachable from `main`:

- Stable releases compare with the latest lower stable release.
- Prereleases compare with the latest lower prerelease in the same major/minor/patch line; the first prerelease falls back to the preceding stable release.
- An initial release uses the initial-release comparison strategy.
- Equal-precedence tags with different names are ambiguous and rejected instead of selected arbitrarily.

Release notes use GitHub-generated notes and merged-PR information when available, combined with commit categories and contributor names. If GitHub-generated notes are unavailable, the workflow warns and falls back to repository history and available PR metadata.

## Published assets and provenance

Verified public assets are:

- `Git.History.Rewriter-Setup-<version>.exe`
- `Git.History.Rewriter-Portable-<version>.exe`
- `SHA256SUMS.txt`
- `build-metadata.json`

GitHub returns the release executable names with spaces in the application name replaced by dots. The Windows `artifactName` settings therefore emit the dotted canonical names locally, before checksums and build metadata are generated. Upload requests and responses, draft recovery, release inventory validation, metadata, and `SHA256SUMS.txt` all use those same exact filenames. URL query encoding preserves the requested name; do not reintroduce spaces or accept arbitrary server-side name differences.

The metadata records the source tag/commit, Windows build environment, package-lock hash, artifact sizes, and SHA-256 values. The installer is a per-user, one-click NSIS installer. The portable executable is produced by electron-builder's `portable` target and is tested without installation. Both smoke tests wait for a renderer-ready marker, not only process survival.

The workflow verifies a newly published release byte-for-byte against the staged build. On reruns of an already-published tag, it instead verifies the published assets against that release's own metadata and checksums, plus the requested source identity; this does not assume packaging is byte-for-byte reproducible across builds.

The installer smoke test uses electron-builder's configured per-user default (without overriding NSIS `/D`). It derives the executable filename from `package.json`, resolves the actual install path from uninstall registry metadata and bounded searches of standard program directories, and fails if the installer exits unsuccessfully or the executable is missing/ambiguous. Its log records the installer result, registry entries, and targeted directory diagnostics.

## Verify downloads

On Windows PowerShell:

```powershell
Get-FileHash ".\Git.History.Rewriter-Setup-0.2.0.exe" -Algorithm SHA256
Get-Content ".\SHA256SUMS.txt"
```

Use the matching filename and compare the SHA-256 value with `SHA256SUMS.txt`. The workflow also downloads and hashes every published asset after publication; it fails if the release contents, source tag commit, notes, or stable latest-release pointer do not match the validated build.

## Recovery and failure handling

Rerun the same tag from GitHub Actions or dispatch it manually. GitHub's release-by-tag endpoint returns published releases only, so the publisher discovers recoverable drafts through the release list using the publishing job's `contents: write` token. Duplicate API records with the same release ID are treated as one record; multiple distinct release IDs for a tag, or inconsistent copies of one ID, stop publication. The publisher will not select or clean up ambiguous records; if ambiguity is found after a draft has been created or repaired, that draft is left for manual review. Resolve ambiguity only after checking each record's target, notes, metadata, and assets. A unique matching draft is reused only after checking its classification. The workflow reuses only assets matching the expected name, size, and hash, uploads missing assets, and fails without replacing conflicting or unexpected assets. It checks each upload response and retries briefly if a confirmed asset is not immediately visible before validating the complete draft and publishing it.

The publisher does not record or infer which workflow attempt created a draft. It safely resumes based on the exact staged asset manifest: each existing asset must have an expected filename and match its staged size and SHA-256; missing expected assets may be uploaded. It will not reuse old-content assets, remove unexpected assets, or publish a mixed inventory. GitHub Actions artifact upload/download preserves file basenames, and the release upload request supplies the staged filename unchanged; neither is a filename-normalization step.

For an unexpected or conflicting draft asset, do not rename, delete, or overwrite individual assets to force a rerun. First inspect the draft's tag, target, creation/update history, notes, metadata, asset IDs, and downloaded asset hashes, and preserve the relevant workflow logs and manifests. If the draft cannot be demonstrated to contain only the intended build, stop and obtain explicit human approval to delete the entire stale draft. Then confirm it is gone without deleting or moving the Git tag, and rerun the workflow for that same tag so it creates a fresh draft from the newly validated build. This loses the old draft's contents, but avoids carrying unverified assets into a release. The publisher intentionally has no automatic draft/asset deletion or replacement option. A future replacement feature would need explicit authorization bound to the exact release and asset IDs plus validated expected hashes; it is not enabled by the current recovery flow.

Published releases are never deleted or modified. A published release with incorrect notes, assets, metadata, or tag commit fails verification without being repaired. Stable releases cannot move the latest pointer backward; prereleases are never marked as latest.

If building or testing fails, no release is published. Preserve and inspect the job logs and retained diagnostics. Build, installer, portable, and finalization diagnostics are retained for 30 days on failure.

## Troubleshooting

- Installer test: inspect the installer-test logs for the recorded exit code, registry entries, resolved install path, and bounded search results. NSIS may derive a sanitized product directory (the observed path was `%LOCALAPPDATA%\Programs\git-history-rewriter\`); use the registry `InstallLocation`/`DisplayIcon` as authoritative rather than assuming a product-name folder.
- Portable test: inspect the portable-test logs and confirm that no normal installation directory was created.
- Missing Git test dependency: install `git-filter-repo` for local integration tests.
- Main ancestry failure: merge the release commit into `main` before tagging; do not force-move a release tag.
- Permissions failure: confirm Actions can issue the job-scoped `GITHUB_TOKEN` with contents write enabled; do not add a personal access token.
