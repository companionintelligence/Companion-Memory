# Release notes

Every Companion Memory release opens its GitHub Releases with a file from this folder. Write it before you tag and merge it to `main`, in the same pull request as the last change or in one of its own. The release run stops in its first job when the file is missing, in a dry run too, so you find out before anything is built.

## The file

- Name it after the version: `2026.12.29.md` for `v2026.12.29`. **Start a release** uses today's date in UTC unless you give it a version. A re-cut such as `v2026.12.29.1` uses the same file, because its apps are numbered 2026.12.29. Change the file before the re-cut if the re-cut fixes something people should hear about.
- Markdown, 10,000 characters at most. Both Releases put it first: the server one (`Server 2026.12.29`) and the desktop one (`Desktop 2026.12.29`). Under it the desktop Release lists the platforms it has. Both end with GitHub's list of merged pull requests, folded away.
- Check it with `node scripts/release/release-notes.mjs 2026.12.29`.

The phone apps have their own, shorter notes for Google Play: `scripts/release/play-notes/<version>.txt`, 500 characters at most. Write both when a release builds the phones.

## What to write

Write for someone who uses Memory, not for the people who built it. They want to know what changes for them, whether they have to do anything and how much to trust the new parts.

- Say what changed in plain words, one line each. Name the screen or the app it's in: "Places: compare two visits to the same room". Leave out library bumps unless one fixes something people would notice.
- Say what people have to do, if anything: a step before updating, a setting that moved, a download that's bigger than usual.
- Say what was tried and on what, by name. Say what wasn't tried. "Tried on a Galaxy Z Fold7 and an iPhone 16" tells people more than "tested". If something new has only been tried on one device or one system, say which and that it hasn't been tried elsewhere.
- Say what you know is still broken.

Skip what the list of pull requests already says. Skip the version number in the text; the title has it.

## An example

```markdown
## What's new

- Places: compare two reviewed visits to the same room and open them in 3D.
- Map: route lines are drawn on your phone instead of by Google.
- A person you chose to forget stays out of syncs and imports.

## Before you update

- Memory Desktop downloads the new server images on its first start, about 3 GB.

## What was tried

- The desktop app on macOS 26 (Apple silicon) and Windows 11. Linux wasn't tried by hand.
- The Android app on a Galaxy Z Fold7. The iPhone app went to TestFlight testers only.

## Known problems

- On Windows the first start can take several minutes while Docker pulls the images, with no progress shown.
```
