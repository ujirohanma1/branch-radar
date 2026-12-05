const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const git = require('./git');

let panel = null;
let statusItem = null;
let repos = []; // [{ path, name }]
let selected = null; // repo path currently shown in the dashboard
let watchers = [];
let extContext = null;

const SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', 'target', 'vendor', '.venv', 'venv', '__pycache__']);
const MAX_DEPTH = 4;

function hasGit(dir) {
  // .git can be a folder (normal repo) or a file (worktree / submodule)
  try {
    fs.statSync(path.join(dir, '.git'));
    return true;
  } catch {
    return false;
  }
}

function scan(dir, depth, out) {
  if (hasGit(dir)) {
    out.push(dir);
    return; // do not descend into a repo
  }
  if (depth >= MAX_DEPTH) return;
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (!e.isDirectory() || SKIP.has(e.name) || (e.name.startsWith('.') && e.name !== '.')) continue;
    scan(path.join(dir, e.name), depth + 1, out);
  }
}

function findRepos() {
  const found = [];
  for (const f of vscode.workspace.workspaceFolders || []) scan(f.uri.fsPath, 0, found);
  const roots = (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath);
  repos = [...new Set(found)].map((p) => {
    const root = roots.find((r) => p === r || p.startsWith(r + path.sep));
    return { path: p, name: root && p !== root ? path.relative(path.dirname(root), p) : path.basename(p) };
  });
  repos.sort((a, b) => a.name.localeCompare(b.name));
  if (!repos.find((r) => r.path === selected)) selected = repos.length ? repos[0].path : null;
  setupWatchers();
}

function setupWatchers() {
  watchers.forEach((w) => w.dispose());
  watchers = [];
  let t;
  const debounced = () => {
    clearTimeout(t);
    t = setTimeout(push, 400);
  };
  for (const r of repos) {
    const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(r.path, '.git/{HEAD,refs/**,packed-refs}'));
    w.onDidChange(debounced);
    w.onDidCreate(debounced);
    w.onDidDelete(debounced);
    watchers.push(w);
  }
}

function cfg() {
  const c = vscode.workspace.getConfiguration('branchRadar');
  return {
    baseBranch: c.get('baseBranch') || undefined,
    staleDays: c.get('staleDays'),
    protectedBranches: c.get('protectedBranches'),
    graphLimit: c.get('graphLimit'),
  };
}

async function snapshot(repoPath) {
  if (!repoPath) return { error: 'No git repository found in this workspace (searched up to 4 folder levels deep). Open a folder that contains a git repo, or run "git init".' };
  try {
    return await git.getSnapshot(repoPath, cfg());
  } catch (e) {
    return { error: 'Could not read git data: ' + (e.stderr || e.message) };
  }
}

async function push() {
  if (panel) {
    panel.webview.postMessage({
      type: 'data',
      repos: repos.map((r) => ({ path: r.path, name: r.name })),
      selected,
      data: await snapshot(selected),
    });
  }
  updateStatus();
}

async function updateStatus() {
  if (!statusItem) return;
  if (!repos.length) return statusItem.hide();
  let total = 0;
  const lines = [];
  for (const r of repos) {
    const s = await snapshot(r.path);
    if (s.error) continue;
    const n = s.branches.filter((b) => !b.isRemote && b.safeToDelete).length;
    total += n;
    lines.push(`${r.name}: ${n}`);
  }
  statusItem.text = `$(git-branch) ${total} cleanable`;
  statusItem.tooltip = `Branch Radar: local branches whose work is already merged and can be deleted\n${lines.join('\n')}`;
  statusItem.show();
}

async function handle(msg) {
  if (msg.type === 'selectRepo') {
    if (repos.find((r) => r.path === msg.path)) selected = msg.path;
    return push();
  }
  if (msg.type === 'rescan') {
    findRepos();
    return push();
  }
  const root = selected;
  if (!root) return;
  const run = async (fn, okMsg) => {
    try {
      await fn();
      if (okMsg) vscode.window.showInformationMessage(okMsg);
    } catch (e) {
      vscode.window.showErrorMessage((e.stderr || e.message || String(e)).trim());
    }
  };

  switch (msg.type) {
    case 'refresh':
      return push();
    case 'compare':
    case 'commit':
    case 'diff':
    case 'branchLog': {
      const reply = (result) => panel && panel.webview.postMessage({ type: msg.type + 'Result', id: msg.id, result });
      try {
        if (msg.type === 'compare') reply(await git.compare(root, msg.a, msg.b));
        else if (msg.type === 'commit') reply(await git.commitDetail(root, msg.sha));
        else if (msg.type === 'diff') reply(await git.fileDiff(root, msg.sha, msg.file));
        else reply(await git.branchLog(root, msg.name, msg.skip, msg.limit));
      } catch (e) {
        reply({ error: (e.stderr || e.message || String(e)).trim() });
      }
      return;
    }
    case 'fetch':
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'git fetch --prune...' }, () => run(() => git.fetchPrune(root)));
      return push();
    case 'checkout':
      await run(() => git.checkout(root, msg.name));
      return push();
    case 'delete': {
      const where = msg.isRemote ? 'REMOTE' : 'local';
      const ok = await vscode.window.showWarningMessage(`Delete ${where} branch "${msg.name}"?` + (msg.warn ? `\n\n⚠ ${msg.warn}` : ''), { modal: true }, 'Delete');
      if (ok !== 'Delete') return;
      await run(async () => {
        if (msg.isRemote) await git.deleteRemote(root, msg.name);
        else {
          try {
            await git.deleteLocal(root, msg.name, false);
          } catch (e) {
            // not fully merged per git (e.g. squash merge). Ask before forcing.
            const force = await vscode.window.showWarningMessage(`Git says "${msg.name}" is not fully merged. Force delete (-D)? Commits that exist only on this branch will be lost.`, { modal: true }, 'Force Delete');
            if (force !== 'Force Delete') return;
            await git.deleteLocal(root, msg.name, true);
          }
        }
      }, `Deleted branch "${msg.name}".`);
      return push();
    }
    case 'openLink': {
      // TODO: put your real links here
      const LINKS = { coffee: 'https://buymeacoffee.com/mrVerma', site: 'https://fileveda.com' };
      if (LINKS[msg.which]) vscode.env.openExternal(vscode.Uri.parse(LINKS[msg.which]));
      return;
    }
    case 'copy': {
      await vscode.env.clipboard.writeText(String(msg.text || ''));
      vscode.window.setStatusBarMessage('Copied to clipboard', 2500);
      return;
    }
    case 'createBranch': {
      const startPoint = msg.from || msg.sha;
      if (!startPoint) return;
      const where = msg.from ? `the tip of "${msg.from}"` : `commit ${String(msg.sha).slice(0, 7)}${msg.label ? ` ("${msg.label}")` : ''}`;
      const name = await vscode.window.showInputBox({
        title: 'Create branch',
        prompt: `Name for the new branch. It will start at ${where}.`,
        placeHolder: 'feature/my-new-branch',
        validateInput: (v) => git.checkBranchName(root, v.trim()).then((err) => err || undefined),
      });
      if (!name || !name.trim()) return;
      const pick = await vscode.window.showQuickPick(
        [
          { label: '$(arrow-right) Create and switch to it', description: 'git checkout -b', checkout: true },
          { label: '$(add) Create only', description: 'stay on the current branch', checkout: false },
        ],
        { title: `Create "${name.trim()}"`, placeHolder: 'What next?' }
      );
      if (!pick) return;
      try {
        await git.createBranch(root, name.trim(), startPoint, pick.checkout);
      } catch (e) {
        const detail = (e.stderr || e.message || String(e)).trim();
        vscode.window.showErrorMessage(`Could not create the branch: ${detail}`);
        return;
      }
      vscode.window.showInformationMessage(`Created branch "${name.trim()}"${pick.checkout ? ' and switched to it' : ''}.`);
      await push();
      if (panel) panel.webview.postMessage({ type: 'openBranch', name: name.trim() });
      return;
    }
    case 'bulkDelete': {
      const s = await snapshot(root);
      if (s.error) return;
      const list = s.branches.filter((b) => !b.isRemote && b.safeToDelete);
      if (!list.length) return vscode.window.showInformationMessage('There are no merged local branches to delete.');
      const repoName = (repos.find((r) => r.path === root) || {}).name;
      const ok = await vscode.window.showWarningMessage(`[${repoName}] Delete ${list.length} merged local branch(es)?\n\n${list.map((b) => b.name).join('\n')}`, { modal: true }, 'Delete All');
      if (ok !== 'Delete All') return;
      let done = 0;
      const failed = [];
      for (const b of list) {
        try {
          // safe -d only: git itself refuses anything not merged
          await git.deleteLocal(root, b.name, false);
          done++;
        } catch {
          failed.push(b.name);
        }
      }
      vscode.window.showInformationMessage(`Deleted ${done} branch(es).` + (failed.length ? ` Skipped (git refused): ${failed.join(', ')}` : ''));
      return push();
    }
  }
}

function openPanel(context) {
  findRepos();
  if (panel) {
    panel.reveal();
    return push();
  }
  panel = vscode.window.createWebviewPanel('branchRadar', 'Branch Radar', vscode.ViewColumn.One, {
    enableScripts: true,
    retainContextWhenHidden: true,
    localResourceRoots: [vscode.Uri.file(path.join(context.extensionPath, 'media'))],
  });
  const media = (f) => panel.webview.asWebviewUri(vscode.Uri.file(path.join(context.extensionPath, 'media', f)));
  const nonce = Math.random().toString(36).slice(2);
  let html = fs.readFileSync(path.join(context.extensionPath, 'media', 'index.html'), 'utf8');
  html = html
    .replace(/{{nonce}}/g, nonce)
    .replace('{{csp}}', panel.webview.cspSource)
    .replace('{{css}}', media('main.css').toString())
    .replace('{{js}}', media('main.js').toString());
  panel.webview.html = html;
  panel.webview.onDidReceiveMessage(handle, null, context.subscriptions);
  panel.onDidDispose(() => (panel = null), null, context.subscriptions);
  panel.onDidChangeViewState((e) => e.webviewPanel.visible && push());
}

function activate(context) {
  extContext = context;
  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0);
  statusItem.command = 'branchRadar.open';
  context.subscriptions.push(
    statusItem,
    { dispose: () => watchers.forEach((w) => w.dispose()) },
    vscode.commands.registerCommand('branchRadar.open', () => openPanel(context)),
    vscode.commands.registerCommand('branchRadar.cleanMerged', () => {
      findRepos();
      return handle({ type: 'bulkDelete' });
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      findRepos();
      push();
    })
  );
  findRepos();
  updateStatus();
}

function deactivate() {}

module.exports = { activate, deactivate };
