# Develop locally (no zip / reinstall needed)

1. Install Node.js, then in this folder: `npm install`
2. Open this folder in VS Code and press **F5** (Run Extension). A second VS Code window opens with the extension loaded.
   - Branch Radar: in that window use *File > Open Folder* on any folder that contains git repos, then run **Branch Radar: Open Dashboard**.
3. Edit files (`extension.js`, `git.js`, `media/*`). In the test window press **Ctrl+R** (or run *Developer: Reload Window*) to see changes.
   Webview changes: close the dashboard tab and open it again.
4. Release: see PUBLISHING.md.

Tip: keep the project in git (`git init`, commit often) so every release is a tag.
