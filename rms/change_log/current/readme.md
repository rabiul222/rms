Leave change log files in this folder for user release notes.

(this file is just a place holder, don't delete it)

## How this folder works

Drop a short markdown file here as you merge user-facing work — one per change, named
after what it does (`offline-receipt-wording.md`, `tip-pool-rounding.md`). Write for the
restaurant using RMS, not for the person who wrote the commit.

At release time the maintainer folds these into a single version file and empties this
folder:

```
rms/change_log/current/*.md   →   rms/change_log/v<MAJOR>/v<MAJOR>.<MINOR>.<PATCH>.md
```

Nothing reads `current/` automatically. Frappe's "What's New" viewer only scans folders
matching `v<major>`, so files left here are invisible to users until they are folded in —
that is the point, not a bug.

## Naming the version file — use dots

`.github/workflows/tag_and_release.yml` builds the path as
`rms/change_log/v{major}/v{version}.md`, so the file must be `v1.1.0.md`.

ERPNext names its own files with underscores (`v15_64_0.md`) and that works for Frappe's
in-app viewer, which does `.replace("_", ".")` before parsing. It does **not** work here:
the release workflow looks for the literal dotted path, fails to find `v1_1_0.md`, and
silently degrades the GitHub Release body to a bare `Release v1.1.0`. Both spellings load
in the Desk, so this failure is invisible until you look at the published Release.

Write dots.

## Releasing

1. Bump `__version__` in `rms/__init__.py`.
2. Fold `current/*.md` into `rms/change_log/v<MAJOR>/v<MAJOR>.<MINOR>.<PATCH>.md`, in the
   same commit, and clear this folder.
3. Land it on `main` — by PR, or by direct push plus a manual run of **Actions → Auto Tag
   and Release → Run workflow**.
4. The workflow tags `v<X.Y.Z>` and publishes the Release using that file as the body. If
   the tag already exists it skips silently — bump the version rather than deleting tags.
5. Trigger the Marketplace release from the Frappe Cloud dashboard.
