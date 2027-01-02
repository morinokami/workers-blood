---
name: release
description: Release a new version of workers-blood on npm and GitHub, with its version commit, checks, tag and release notes. Use this whenever the user wants to release, publish or ship this library (「0.0.5 をリリースしたい」), asks how a release goes or whether `main` is ready for one (「リリースの流れを確認して」), or says that `npm publish` is done or has failed. Not for moving the library to a new version of Blood, which `AGENTS.md` covers.
---

# Release workers-blood

You prepare the release and finish it. In the middle, the user runs `npm publish`, because that takes their login and their second factor. npm never takes the same version
twice, not even after `npm unpublish`, so find out before that step what is wrong with it.

Where to begin depends on what the user says:

- **They ask how it goes, or whether it is time,** even if they also say that they want the release. Do step 1, which changes nothing. Then say what is in the version, what you
  found and who does what, and ask whether to go on.
- **They want the release, or say yes to that question.** Go from step 1 to the end of step 4. That is their OK for the commits on `main` that these steps ask for, and, once they
  have published, for the tag and the release on GitHub. Ask before anything else, such as a change of the library or a trial on Cloudflare's network.
- **They have published.** Go on with step 5. If you don't have the notes any more, do step 3 and its review again, show them to the user, and wait for their yes before step 6.
- **`npm publish` has failed.** Find out why. As long as npm's list of versions doesn't have this one, they can publish it again.

`<last>` is the version before, `<version>` the new one, and `<scratch>` a folder of yours outside the repository.

## 1. Look at what is in it

```bash
git fetch --tags origin && git status -sb
git describe --tags --abbrev=0 --match 'v[0-9]*' origin/main
git log --reverse --format='%n%h %s%n%b' v<last>..origin/main
gh run list --branch main --workflow CI --limit 3
```

- **The number.** "Compatibility" in `AGENTS.md` says which one is next.
- **What is only in this folder** isn't in the version: that is what GitHub has. Other sessions often work here, so leave it alone. If there are commits that nobody has pushed, ask
  before step 2 whether they belong in it. Changes that aren't committed only need a word to the user.
- **CI** has to be green for the newest commit. If it isn't, find out why. When only a test is wrong and the package isn't, it is for the user to say whether that can wait.
- **Whether programs break.** A commit with a `!` behind its type says so, and so do another `toolchain` in `git diff v<last> origin/main -- workspace.blood`, and lines that changed
  or went in `git diff v<last> origin/main -- test/fixtures/compat`. "Compatibility" names what none of these shows, such as another default. Look for that in the commits that
  touch `pkg` and `src`. If programs break, the notes have to say how to update.
- **What older projects don't get.** `git diff v<last> origin/main -- templates/default` shows what `init` writes now. An update of the library doesn't bring that, so if it matters
  to them, the notes and `docs/existing-projects.md` have to say what to do.
- **Cloudflare's network** isn't the same as workerd, where the tests run. The bodies of the commits say what was tried there. If something in `src/runtime` or `pkg` wasn't, or
  Blood has another version, suggest a trial before the user publishes. The end of `AGENTS.md` says how.

## 2. Set the version, and try the package

Work in a clone of what GitHub has, so that nobody's unfinished work gets into the version, and yours not into theirs:

```bash
git clone -q "$(git remote get-url origin)" <scratch>/release && cd <scratch>/release && vp install
```

Begin every command of steps 2 and 3 with `cd <scratch>/release &&`. Your shell can go back to the folder of the repository after each of them.

1. Write the version into `package.json` and every `package.blood` under `pkg`.
2. Make the package, and try it in a new project, and in an old one that is updated. Each takes some seconds:

   ```bash
   npm pack --pack-destination <scratch>
   node .claude/skills/release/scripts/try-package.js <scratch>/workers-blood-<version>.tgz
   node .claude/skills/release/scripts/try-package.js <scratch>/workers-blood-<version>.tgz --from <last>
   ```

   Both also compare the size of a Worker with what the README says. If that is out of date, correct the README, commit that by itself, and do this again.

3. Commit the version by itself, as `chore: set the version to <version>`.
4. Run `vp run check`, and then side by side `blood test`, `vp test test/workerd` and `vp test test/runtime test/cli test/*.test.js`. That takes some minutes, so do it in the
   background, and write the notes meanwhile. The example with Postgres is skipped without a database, and CI has one.

## 3. Write the notes

They go into `<scratch>/notes.md`, and tell users what they get and what they have to do, in the plain, short English of the docs:

````markdown
This version is for Blood <toolchain>. npm leaves a project at <last> until you ask for <version>:

```bash
npm install --save-dev workers-blood@<version>
```

Nothing else has to change, and programs for <last> compile as they are.

### Features

- 6ace434, 855d389 kv: Read [many keys at once](https://github.com/morinokami/workers-blood/blob/v<version>/docs/kv.md#many-keys-at-once) with `get_many`

### Bug Fixes

- b1cb4a2 streams: Fail when a stream that JavaScript made has `null` in it. `each_chunk` took that for the end

**All changes:** https://github.com/morinokami/workers-blood/compare/v<last>...v<version>
````

- **The first paragraph** is right for 0.0.x. From 0.1.0 on, `npm update` brings each release that only raises the third number.
- **Sections**, in this order: Breaking Changes, Features, Bug Fixes, Performance, Documentation. Leave out empty ones, and emoji.
- **One line for a change:** the hash of its commit, which GitHub makes a link of, the page or module, and what a user notices. The subject of the commit is written for us, so read
  the body and say it anew.
- **Commits that come to one change** share its line. That goes above all for the correction of something that no release had: nobody has seen the defect.
- **Breaking Changes** has the commits, and below them everything that a project has to change, in the order to do it in and with the commands. `gh release view v0.0.3` is an
  example, also of a long list. Do these steps yourself with a project of the last version before you write them down.
- **Left out** is what no user notices: `chore`, `test` and `refactor`, and those of `docs` that only change `AGENTS.md` or the wording.
- **Links** to the docs lead to the tag and not to `main`, where the page can be for a later version one day.
- **Numbers** are measured with both versions, and the notes say on what. `try-package.js <last>` gives the size of a Worker with the last one.

Then have them checked. This finds commits that are missing or in the wrong section, and links that lead nowhere, and it lists what you left out:

```bash
node .claude/skills/release/scripts/check-notes.js <scratch>/notes.md <version>
```

## 4. Review, push and hand over

From here on, run everything in the folder of the repository.

1. Let a subagent review your commits and the notes, and tell it to look for what is wrong. Nothing goes into `main` with a problem left.
2. When the tests have passed, push from the clone, and bring the folder of the repository to the same commit:

   ```bash
   git -C <scratch>/release push origin main && git pull -q --ff-only
   ```

   If GitHub refuses the push, `main` has moved on. See whether that belongs in this version, bring it into the clone with `git -C <scratch>/release pull --rebase`, and do steps 2
   and 3 again for it.
   If the folder of the repository can't follow, somebody works in it: leave it as it is.

3. Wait for CI in the background. It begins some seconds after the push:

   ```bash
   sha=$(git -C <scratch>/release rev-parse HEAD)
   for try in $(seq 60); do id=$(gh run list --workflow CI --commit $sha --json databaseId --jq '.[0].databaseId'); [ -n "$id" ] && break; sleep 5; done
   gh run watch $id --exit-status > /dev/null && gh run view $id
   ```

   If a test turns out to be wrong, correct it in the clone, in a commit of its own, and go through the tests, the review and CI again. If it is the library, ask the user first, and
   then do steps 2 and 3 again too, because the package and the notes change.

4. See that the folder of the repository is at the commit that you pushed, and gives the package that you tried:

   ```bash
   git log --oneline -1 && npm pack --dry-run 2>&1 | grep shasum && shasum <scratch>/workers-blood-<version>.tgz
   ```

   If it isn't or doesn't, or other sessions are at work in it, the user can publish from your clone. Do the same check there.

5. Ask the user to run `npm login` and `npm publish` in the folder that you checked, and to change nothing in it before. Show them the notes in full. Say what you couldn't check,
   and that the tag and the release on GitHub follow when they have published.

## 5. Check what npm has

```bash
node .claude/skills/release/scripts/try-package.js <version>
```

npm needs some minutes before it hands out a new version. The script waits for that, up to a quarter of an hour, so run it in the background. Don't look with `npm view` or `npx`
meanwhile, because npm can keep answering with the 404 that they get. And don't let the user publish again.

Then it compares the package with the commit that it was published at, and makes, tests, builds and runs a new project with it. That commit has to be the last one that you pushed.
If it is another one, or the script finds something wrong, ask the user whether to go on, and wait for the answer. What is wrong in the package can only be corrected with the
next version.

## 6. Tag it, and publish the notes

`<commit>` is the one that npm has, which isn't always the one that set the version. Run this as one command, so that nothing goes out after something failed:

```bash
git fetch -q origin && git merge-base --is-ancestor <commit> origin/main &&
  node .claude/skills/release/scripts/check-notes.js <scratch>/notes.md <version> <commit> &&
  git tag -a v<version> -m v<version> <commit> && git push origin v<version> &&
  gh release create v<version> --verify-tag --title v<version> --notes-file <scratch>/notes.md
```

If only the last of them fails, run that one again by itself.

At the end, see that the text on GitHub is all there, and that every link in it answers. Tell the user that the version is out, with the link to the release. Say what you checked,
and what nobody has tried yet. Then delete your clone.
