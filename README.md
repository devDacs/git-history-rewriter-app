# Git History Rewriter

A local-first Electron application for inspecting and selectively rewriting Git commit identities.

## Implemented MVP

- Secure Electron shell with context isolation and a typed preload API.
- Local repository and GitHub clone source selection.
- Real Git inspection for branches, tags, identities, LFS, submodules, signatures, and size.
- Identity mapping for author and committer fields.
- Preserve, cutoff, or rewrite-all date modes.
- Real `git-filter-repo` rewriting in a disposable clone.
- `git fsck` and bundle verification.
- Git bundle and project ZIP export.
- Optional GitHub push through the user's configured Git credential helper, with explicit confirmation before overwriting a non-empty destination.

## Requirements

Install and restart the application after installing:

- Git
- Python 3
- `git-filter-repo`

Git, Python, and `git-filter-repo` are **not bundled**. The app detects system installs on `PATH`; GitHub authentication is delegated to the Git credential helper configured by the user.

Windows:

```powershell
py -m pip install --user git-filter-repo
```

Linux:

```bash
python3 -m pip install --user git-filter-repo
```

## Development

```bash
npm install
npm run dev
npm test
npm run build
npm run dist
```

On Windows, `npm run dist:win` writes the NSIS installer to `release/`. The `Windows CI` workflow builds it, silently installs it, and smoke-tests startup. The installer passed this workflow on [run 47731736727](https://github.com/devDacs/git-history-rewriter-app/actions/runs/47731736727). A Linux/WSL cross-build is not considered a finished Windows installer unless Wine is available and the installer passes the same install-and-launch check.

The `Windows release` workflow runs the full validation pipeline for a pushed version tag and automatically publishes the verified release. For release preparation, manual dispatch, recovery, and asset verification, see [Release Engineering](docs/release.md).

## Safety

The original repository is never rewritten in place. Rewriting changes commit hashes, invalidates signatures, and does not rewrite submodule repositories. ZIP exports omit `.git` and therefore do not preserve history.
