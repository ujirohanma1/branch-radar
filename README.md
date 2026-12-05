# Branch Radar

![Overview](images/overview.png)

A visual dashboard for your git branches: what is merged, what is safe to delete, what has not been pushed, and how everything relates.

## Features

- **Overview**: a card per branch with its status, push state (pushed to GitHub / Bitbucket or not), ahead / behind counts and a plain-English reason. A "Needs attention" banner and clickable filters get you to the branches that matter.
- **Safe-to-delete checklist**: open any branch to see exactly why it is (or is not) safe to delete.
- **Lineage tree**: which branch was created from which, with dates and each branch's own commits.
- **Commit graph**: lanes, branch and tag labels, dates. Click a commit for details.
- **Commit viewer**: files changed (A / M / D), line-by-line diffs, every branch that contains the commit, and copies of the same change under a different hash (cherry-pick / rebase).
- **Create a branch from any commit**: press "Create branch from this commit" in the commit viewer, or the **＋** button on a graph row. You can also branch from the tip of any branch. Choose a name, then create it and switch to it, or only create it.
- **Compare**: two branches side by side with unique commits, shared history, file overlap and a delete verdict.
- **Help** (the "? Help" button) explains every status.

Open it from the status bar item or the Command Palette: **Branch Radar: Open Dashboard**. Multiple repositories inside the opened folder are supported.

"Created from" is exact when git's reflog has it (branches created on this machine), otherwise it is estimated.

## Settings

`branchRadar.baseBranch`, `branchRadar.staleDays`, `branchRadar.graphLimit`, `branchRadar.protectedBranches`.

## Screenshots

![Commit viewer](images/commit.png)
![Safe-to-delete checklist](images/branch.png)

## Support

Branch Radar is free. If it saves you time: [Buy me a coffee](https://buymeacoffee.com/mrVerma) · [Fileveda](https://fileveda.com)
