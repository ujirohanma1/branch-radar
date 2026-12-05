(function () {
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  const NS = 'http://www.w3.org/2000/svg';
  const LANES = ['#4493f8', '#3fb950', '#d29922', '#f778ba', '#bc8cff', '#39c5cf', '#ff7b72', '#ffa657', '#7ee787', '#a5d6ff'];

  const STATUS = {
    base: { label: 'Base', color: '#e3b341' },
    current: { label: 'Current', color: '#f778ba' },
    merged: { label: 'Merged', color: '#3fb950' },
    'merged-rebase': { label: 'Merged (rebase)', color: '#3fb950' },
    covered: { label: 'Covered', color: '#2ea8a0' },
    same: { label: 'Same tip', color: '#8b949e' },
    gone: { label: 'Remote deleted', color: '#bc8cff' },
    stale: { label: 'Stale', color: '#8b949e' },
    diverged: { label: 'Diverged', color: '#d29922' },
    active: { label: 'Active', color: '#4493f8' },
  };
  const statusOf = (b) => STATUS[b.status] || STATUS.active;

  const state = {
    data: null,
    repos: [],
    tab: 'overview',
    filter: 'all',
    scope: 'local',
    q: '',
    drawer: null, // {type:'branch', name} | {type:'commit', sha, from, data}
    graphShown: 300,
    graphRemote: true,
    graphBranch: null,
    drawerWide: false,
    branchLogs: {},
    cmp: { a: null, b: null, result: null, loading: false },
    reqId: 0,
    pending: {},
  };

  // ---------- helpers ----------
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function S(tag, attrs, text) {
    const e = document.createElementNS(NS, tag);
    for (const k in attrs || {}) e.setAttribute(k, attrs[k]);
    if (text != null) e.textContent = text;
    return e;
  }
  const fmtDate = (ms) => (ms ? new Date(ms).toLocaleString(undefined, { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');
  const fmtDay = (ms) => (ms ? new Date(ms).toLocaleDateString(undefined, { day: '2-digit', month: 'short', year: 'numeric' }) : '—');
  function ago(ms) {
    const d = Math.floor((Date.now() - ms) / 86400000);
    if (d <= 0) return 'today';
    if (d === 1) return 'yesterday';
    if (d < 30) return d + ' days ago';
    if (d < 365) { const m = Math.floor(d / 30); return m + (m === 1 ? ' month ago' : ' months ago'); }
    const y = Math.floor(d / 365);
    return y + (y === 1 ? ' year ago' : ' years ago');
  }
  const bmap = () => new Map(state.data.branches.map((b) => [b.name, b]));
  const getB = (name) => (state.data && state.data.branches.find((b) => b.name === name)) || null;
  const notPushed = (b) => !b.isRemote && b.push && ['local-only', 'unpushed', 'diverged'].includes(b.push.state);
  function pushText(b) {
    const p = b.push;
    if (!p) return '';
    switch (p.state) {
      case 'local-only': return 'Exists only on this computer. It has not been pushed to GitHub / Bitbucket.';
      case 'unpushed': return `Pushed to ${p.remote}, but ${p.ahead} newer commit(s) have not been pushed yet.`;
      case 'diverged': return `Diverged from ${p.remote}: ${p.ahead} local commit(s) not pushed, ${p.behind} new commit(s) on the remote.`;
      case 'behind': return `${p.remote} has ${p.behind} newer commit(s). Pull to update.`;
      case 'synced': return `Fully in sync with ${p.remote}.`;
      case 'gone': return 'The remote branch has been deleted.';
      case 'no-remote': return 'This repository has no remote configured.';
      default: return '';
    }
  }
  function pushTag(b) {
    if (b.isRemote || !b.push) return null;
    const p = b.push;
    let t = null;
    if (p.state === 'local-only') t = el('span', 'tag warnTag', '⚠ not pushed');
    else if (p.state === 'unpushed') t = el('span', 'tag warnTag', `↑${p.ahead} unpushed`);
    else if (p.state === 'diverged') t = el('span', 'tag warnTag', `↑${p.ahead} ↓${p.behind} diverged`);
    else if (p.state === 'behind') t = el('span', 'tag', `↓${p.behind} behind remote`);
    else if (p.state === 'synced') t = el('span', 'tag okTag', '☁ pushed');
    if (t) t.title = pushText(b);
    return t;
  }
  function pushWarn(b) {
    if (!notPushed(b) || !b.unique) return '';
    return b.push.state === 'local-only'
      ? `${b.unique} commit(s) on this branch exist only on this computer (it was never pushed). They will be very hard to recover after deleting.`
      : `${b.push.ahead} commit(s) have not been pushed to the remote and would be lost.`;
  }
  const scoped = () => state.data.branches.filter((b) => (state.scope === 'all' ? true : state.scope === 'remote' ? b.isRemote : !b.isRemote));
  const post = (m) => vscode.postMessage(m);
  function request(type, payload, cb) {
    const id = ++state.reqId;
    state.pending[id] = cb;
    post({ type, id, ...payload });
  }

  function branchPill(name) {
    const p = el('span', 'pill', name);
    if (getB(name)) p.onclick = (e) => { e.stopPropagation(); openBranch(name); };
    else p.classList.add('none');
    return p;
  }

  // ---------- timeline (commit list) ----------
  function timeline(list, color, opts = {}) {
    const ul = el('ul', 'timeline');
    ul.style.setProperty('--tl', color || '#4493f8');
    for (const c of list) {
      const li = el('li');
      const m = el('div', 'tmsg', c.subject);
      if (c.equiv) m.append(el('span', 'equiv', 'same patch exists on other side'));
      li.append(m);
      const meta = el('div', 'tmeta');
      meta.append(el('span', null, c.author || ''), el('span', null, fmtDate(c.date)), el('span', 'mono', c.short || (c.sha || '').slice(0, 7)));
      li.append(meta);
      li.onclick = () => openCommit(c.sha, opts.from);
      ul.append(li);
    }
    return ul;
  }

  // ---------- tiles / chips ----------
  function renderTiles() {
    const list = scoped();
    const n = (f) => list.filter(f).length;
    const tiles = [
      ['Total branches', list.length, '#4493f8', 'All branches in the current view (Local / Remote / All).'],
      ['Safe to delete', n((b) => b.safeToDelete), '#3fb950', 'Branches whose commits already exist in other branches, so deleting them loses nothing.'],
      ['Unmerged work', n((b) => ['active', 'diverged'].includes(b.status)), '#d29922', 'Branches with commits that are not in any other branch yet.'],
      ['Not pushed', n(notPushed), '#f0883e', 'Local branches with commits that are not on the remote (GitHub / Bitbucket).'],
      ['Remote deleted', n((b) => b.status === 'gone'), '#bc8cff', 'Their remote branch is gone, usually because the pull request was merged.'],
      ['Stale', n((b) => b.status === 'stale'), '#8b949e', 'No new commits for a long time, and they still hold unique work.'],
    ];
    const root = $('tiles');
    root.replaceChildren();
    for (const [lbl, num, c, tip] of tiles) {
      const t = el('div', 'tile');
      t.title = tip;
      t.style.setProperty('--tc', c);
      t.append(el('div', 'num', String(num)), el('div', 'lbl', lbl));
      root.append(t);
    }
  }
  function renderChips() {
    const defs = [['all', 'All'], ['safe', 'Safe to delete'], ['merged', 'Merged / covered'], ['unpushed', 'Not pushed'], ['gone', 'Remote deleted'], ['active', 'Active'], ['stale', 'Stale']];
    const root = $('chips');
    root.replaceChildren();
    for (const [key, label] of defs) {
      const b = el('button', 'chip' + (state.filter === key ? ' on' : ''), label);
      b.onclick = () => { state.filter = key; render(); };
      root.append(b);
    }
  }
  function matchFilter(b) {
    switch (state.filter) {
      case 'safe': return b.safeToDelete;
      case 'merged': return ['merged', 'merged-rebase', 'covered'].includes(b.status);
      case 'unpushed': return notPushed(b);
      case 'gone': return b.status === 'gone';
      case 'active': return ['active', 'diverged', 'current'].includes(b.status);
      case 'stale': return b.status === 'stale';
      default: return true;
    }
  }
  const matchQ = (b) => {
    const q = state.q.toLowerCase();
    return !q || b.name.toLowerCase().includes(q) || (b.author || '').toLowerCase().includes(q) || (b.subject || '').toLowerCase().includes(q);
  };

  // ---------- overview ----------
  function abRow(label, n, max, cls) {
    const r = el('div', 'ab-row');
    const bar = el('div', 'bar ' + cls);
    const fill = document.createElement('i');
    fill.style.width = (max ? Math.min(100, Math.max(n ? 8 : 0, (n / max) * 100)) : 0) + '%';
    bar.append(fill);
    r.append(el('span', null, label), bar, el('b', null, String(n)));
    return r;
  }
  function actionButtons(b) {
    const act = el('div', 'row-actions');
    if (!b.isRemote && !b.isCurrent) {
      const co = el('button', 'ghost small', 'Checkout');
      co.onclick = (e) => { e.stopPropagation(); post({ type: 'checkout', name: b.name }); };
      act.append(co);
    }
    if (!b.isProtected && !b.isCurrent) {
      const del = el('button', 'small' + (b.safeToDelete ? ' danger' : ' ghost'), 'Delete');
      del.title = b.safeToDelete ? 'Safe: all of its commits also exist elsewhere' : 'Careful: some commits may exist only on this branch';
      del.onclick = (e) => { e.stopPropagation(); post({ type: 'delete', name: b.name, isRemote: b.isRemote, warn: pushWarn(b) }); };
      act.append(del);
    }
    return act;
  }
  function card(b, maxDiv) {
    const st = statusOf(b);
    const c = el('div', 'card' + (state.drawer && state.drawer.type === 'branch' && state.drawer.name === b.name ? ' sel' : ''));
    c.style.setProperty('--sc', st.color);
    c.onclick = () => openBranch(b.name);
    c.append(el('div', 'strip'));

    const info = el('div');
    const name = el('div', 'name');
    name.append(el('span', null, b.name));
    if (b.isRemote) name.append(el('span', 'tag', 'remote'));
    name.append(el('span', 'badge', st.label));
    { const pt = pushTag(b); if (pt) name.append(pt); }
    name.title = b.name;
    info.append(name);
    info.append(el('div', 'sub', `${b.short} · ${b.subject}`));
    info.append(el('div', 'sub', `${b.author} · ${fmtDate(b.date)} (${ago(b.date)})`));
    if (b.parent) info.append(el('div', 'sub', `↳ created from ${b.parent}${b.parentSource === 'reflog' ? '' : ' (estimated)'}`));
    info.append(el('div', 'sub reason', b.reason));
    c.append(info);

    const ab = el('div', 'ab');
    if (b.status === 'base') ab.append(el('div', 'sub', 'Base branch (reference)'));
    else {
      ab.append(abRow('ahead', b.ahead, maxDiv, 'ahead'), abRow('behind', b.behind, maxDiv, 'behind'));
      ab.append(el('div', 'sub', `${b.unique} commit(s) only on this branch`));
    }
    c.append(ab);

    const into = el('div');
    if (b.status !== 'base') {
      into.append(el('div', 'into-label', 'Code is also in'));
      const pills = el('div', 'pills');
      if (b.mergedInto.length) b.mergedInto.slice(0, 6).forEach((m) => pills.append(branchPill(m)));
      else pills.append(el('span', 'pill none', 'not in any other branch'));
      into.append(pills);
    }
    c.append(into);
    c.append(actionButtons(b));
    return c;
  }
  function renderOverview() {
    const items = scoped().filter(matchFilter).filter(matchQ);
    const maxDiv = Math.max(1, ...state.data.branches.map((b) => Math.max(b.ahead, b.behind)));
    $('list').replaceChildren(...items.map((b) => card(b, maxDiv)));
    $('empty').hidden = items.length > 0;
  }

  // ---------- lineage tree ----------
  function renderLineage() {
    const root = $('view-lineage');
    root.replaceChildren();
    const list = scoped();
    const names = new Set(list.map((b) => b.name));
    const byShort = new Map(list.map((b) => [b.shortName, b.name]));
    const resolve = (b) => {
      if (!b.parent) return null;
      if (names.has(b.parent)) return b.parent === b.name ? null : b.parent;
      const pb = getB(b.parent);
      const alt = pb ? byShort.get(pb.shortName) : null;
      return alt && alt !== b.name ? alt : null;
    };
    const children = new Map();
    const roots = [];
    for (const b of list) {
      const p = resolve(b);
      if (p) { if (!children.has(p)) children.set(p, []); children.get(p).push(b); }
      else roots.push(b);
    }
    const key = (b) => b.createdAt || b.date;
    for (const arr of children.values()) arr.sort((a, b) => key(a) - key(b));
    roots.sort((a, b) => (a.status === 'base' ? -1 : b.status === 'base' ? 1 : key(a) - key(b)));

    const legend = el('div', 'tree-legend');
    for (const k of ['base', 'merged', 'covered', 'active', 'diverged', 'gone', 'stale']) {
      const s = el('span');
      const i = el('i');
      i.style.background = STATUS[k].color;
      s.append(i, document.createTextNode(STATUS[k].label));
      legend.append(s);
    }
    legend.append(el('span', null, 'Top to bottom = oldest to newest. Each branch hangs off the branch it was created from.'));
    root.append(legend);

    const seen = new Set();
    function build(b) {
      seen.add(b.name);
      const li = el('li');
      li.append(nodeEl(b));
      const kids = (children.get(b.name) || []).filter((k) => !seen.has(k.name));
      if (kids.length) {
        const ul = el('ul');
        kids.forEach((k) => ul.append(build(k)));
        li.append(ul);
      }
      return li;
    }
    const tree = el('ul', 'tree');
    roots.forEach((r) => { if (!seen.has(r.name)) tree.append(build(r)); });
    root.append(tree);
  }
  function nodeEl(b) {
    const st = statusOf(b);
    const sel = state.drawer && state.drawer.type === 'branch' && state.drawer.name === b.name;
    const n = el('div', 'node' + (sel ? ' sel' : '') + (state.q && !matchQ(b) ? ' dim' : ''));
    n.style.setProperty('--sc', st.color);
    n.onclick = () => openBranch(b.name);
    n.append(el('div', 'dot'));

    const main = el('div');
    main.style.minWidth = '0';
    const name = el('div', 'name');
    name.append(el('span', null, b.name), el('span', 'badge', st.label));
    if (b.isRemote) name.append(el('span', 'tag', 'remote'));
    if (b.isCurrent) name.append(el('span', 'tag', 'HEAD'));
    { const pt = pushTag(b); if (pt) name.append(pt); }
    main.append(name);

    const meta = el('div', 'meta');
    if (b.parent) meta.append(el('span', null, `📅 created ${fmtDate(b.createdAt)} from ${b.parent}${b.parentSource === 'reflog' ? '' : ' (estimated)'}`));
    if (b.forkDate) meta.append(el('span', null, `fork point ${fmtDay(b.forkDate)}`));
    meta.append(el('span', null, `last commit ${fmtDate(b.date)}`));
    if (b.status !== 'base') meta.append(el('span', null, `${b.ownCount} own commits · ${b.unique} only here`));
    main.append(meta);

    const mini = (b.own.length ? b.own : b.recent).slice(0, 3);
    if (mini.length) {
      const box = el('div', 'mini');
      for (const c of mini) {
        const row = el('div', 'c');
        row.append(el('span', null, c.subject), el('span', null, fmtDate(c.date)));
        box.append(row);
      }
      main.append(box);
    }
    if (b.mergedInto.length && b.status !== 'base') {
      const chips = el('div', 'pills');
      chips.style.marginTop = '8px';
      chips.append(el('span', 'muted', 'merged into →'));
      b.mergedInto.slice(0, 6).forEach((m) => chips.append(branchPill(m)));
      main.append(chips);
    }
    main.append(el('div', 'why', b.reason));
    n.append(main);
    n.append(actionButtons(b));
    return n;
  }

  // ---------- commit graph ----------
  function layoutGraph(commits) {
    const lanes = [];
    const colors = [];
    let colorCounter = 0;
    let maxLane = 0;
    const rows = [];
    const newColor = () => LANES[colorCounter++ % LANES.length];
    const freeLane = () => {
      let k = lanes.indexOf(null);
      if (k === -1) { k = lanes.length; lanes.push(null); colors.push(null); }
      return k;
    };
    for (const c of commits) {
      const inLanes = lanes.slice();
      const inColors = colors.slice();
      const idxs = [];
      lanes.forEach((h, k) => { if (h === c.h) idxs.push(k); });
      let col;
      let dotColor;
      if (idxs.length) { col = idxs[0]; dotColor = inColors[col]; }
      else { col = freeLane(); dotColor = newColor(); colors[col] = dotColor; }
      const edges = [];
      inLanes.forEach((h, k) => { if (h && h !== c.h) edges.push({ x1: k, y1: 0, x2: k, y2: 1, color: inColors[k] }); });
      for (const k of idxs) edges.push({ x1: k, y1: 0, x2: col, y2: 0.5, color: inColors[k] });
      for (const k of idxs) lanes[k] = null;
      lanes[col] = null;
      c.p.forEach((p, j) => {
        let k = lanes.indexOf(p);
        if (k === -1) {
          if (j === 0) { k = col; colors[k] = dotColor; }
          else { k = freeLane(); colors[k] = newColor(); }
          lanes[k] = p;
        }
        edges.push({ x1: col, y1: 0.5, x2: k, y2: 1, color: colors[k] });
      });
      for (const e of edges) maxLane = Math.max(maxLane, e.x1, e.x2);
      maxLane = Math.max(maxLane, col);
      rows.push({ col, color: dotColor, edges, merge: c.p.length > 1 });
    }
    return { rows, lanes: maxLane + 1 };
  }
  function ancestors(sha, pmap) {
    const seen = new Set();
    const st = [sha];
    while (st.length) {
      const s = st.pop();
      if (seen.has(s) || !pmap.has(s)) continue;
      seen.add(s);
      pmap.get(s).forEach((p) => st.push(p));
    }
    return seen;
  }
  function renderGraph() {
    const root = $('view-graph');
    root.replaceChildren();
    const d = state.data;
    let all = d.commits;
    if (!all.length) { root.append(el('div', 'empty', 'No commits found.')); return; }
    const pmapAll = new Map(d.commits.map((c) => [c.h, c.p]));
    const fb = state.graphBranch ? getB(state.graphBranch) : null;
    if (fb) {
      const ancFb = ancestors(fb.sha, pmapAll);
      all = all.filter((c) => ancFb.has(c.h));
    } else state.graphBranch = null;
    const commits = all.slice(0, state.graphShown);
    const { rows, lanes } = layoutGraph(commits);
    const RH = 34, LW = 18, PAD = 14;
    const X = (k) => PAD + k * LW + LW / 2;
    const width = PAD * 2 + lanes * LW;

    // highlight commits only on selected branch
    let hl = null;
    if (state.drawer && state.drawer.type === 'branch') {
      const b = getB(state.drawer.name);
      if (b) {
        const pmap = pmapAll;
        const parent = b.parent ? getB(b.parent) : null;
        const ar = ancestors(b.sha, pmap);
        const ap = parent ? ancestors(parent.sha, pmap) : new Set();
        hl = new Set([...ar].filter((h) => !ap.has(h)));
        if (!hl.size) hl = null;
      }
    }

    // bar
    const bar = el('div', 'graph-bar');
    const left = el('div', 'muted', `${commits.length} / ${all.length} commits${d.truncated ? '+' : ''} · click a commit for details · hover a row and press ＋ to branch from it` + (hl ? ' · highlighted = commits that belong only to the selected branch' : ''));
    const right = el('label', 'muted');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = state.graphRemote;
    cb.onchange = () => { state.graphRemote = cb.checked; renderGraph(); };
    right.append(cb, document.createTextNode(' show remote branches'));
    const fsel = document.createElement('select');
    const o0 = el('option', null, 'All branches');
    o0.value = '';
    fsel.append(o0);
    for (const b of [...d.branches.filter((x) => !x.isRemote), ...d.branches.filter((x) => x.isRemote)]) {
      const o = el('option', null, `${b.name}`);
      o.value = b.name;
      o.selected = b.name === state.graphBranch;
      fsel.append(o);
    }
    fsel.title = 'Show only the history of this branch';
    fsel.onchange = () => { state.graphBranch = fsel.value || null; state.graphShown = 300; renderGraph(); };
    bar.append(left, fsel, right);
    root.append(bar);

    // refs per commit
    const refs = new Map();
    const add = (sha, r) => { if (!refs.has(sha)) refs.set(sha, []); refs.get(sha).push(r); };
    const rowColor = new Map(commits.map((c, i) => [c.h, rows[i].color]));
    for (const b of d.branches) {
      if (b.isRemote && !state.graphRemote) continue;
      add(b.sha, { name: b.name, color: rowColor.get(b.sha) || '#8b949e', remote: b.isRemote, head: b.isCurrent });
    }
    for (const t of d.tags) add(t.sha, { name: t.name, tag: true });

    const wrap = el('div', 'graph');
    const svg = S('svg', { class: 'gsvg', width, height: commits.length * RH });
    const gE = S('g', { fill: 'none', 'stroke-width': 2, 'stroke-linecap': 'round' });
    const gD = S('g');
    rows.forEach((r, i) => {
      const y0 = i * RH;
      for (const e of r.edges) {
        const x1 = X(e.x1), y1 = y0 + e.y1 * RH, x2 = X(e.x2), y2 = y0 + e.y2 * RH;
        const ym = (y1 + y2) / 2;
        const dAttr = x1 === x2 ? `M${x1} ${y1} L${x2} ${y2}` : `M${x1} ${y1} C${x1} ${ym} ${x2} ${ym} ${x2} ${y2}`;
        gE.append(S('path', { d: dAttr, stroke: e.color || '#8b949e' }));
      }
    });
    rows.forEach((r, i) => {
      const c = commits[i];
      const cx = X(r.col), cy = i * RH + RH / 2;
      if (c.h === d.head) gD.append(S('circle', { cx, cy, r: 9, fill: 'none', stroke: '#007fd4', 'stroke-width': 2 }));
      const big = hl && hl.has(c.h);
      if (r.merge) gD.append(S('circle', { cx, cy, r: big ? 6.5 : 5.5, fill: 'var(--vscode-editor-background, #1e1e1e)', stroke: r.color, 'stroke-width': 3 }));
      else gD.append(S('circle', { cx, cy, r: big ? 6.5 : 5, fill: r.color, stroke: 'var(--vscode-editor-background, #1e1e1e)', 'stroke-width': 2 }));
    });
    svg.append(gE, gD);

    const rowsEl = el('div', 'grows');
    commits.forEach((c, i) => {
      const row = el('div', 'grow' + (hl && hl.has(c.h) ? ' hl' : ''));
      row.dataset.sha = c.h;
      for (const r of refs.get(c.h) || []) {
        const p = el('span', 'ref' + (r.tag ? ' tagref' : r.remote ? ' remote' : '') + (r.head ? ' head' : ''), (r.tag ? '🏷 ' : '') + r.name);
        if (r.color) p.style.setProperty('--rc', r.color);
        p.title = r.name;
        if (!r.tag) p.onclick = (e) => { e.stopPropagation(); openBranch(r.name); };
        row.append(p);
      }
      row.append(el('span', 'gmsg', c.s), el('span', 'gmeta', c.a), el('span', 'gdate', fmtDate(c.t)), el('span', 'gsha', c.h.slice(0, 7)));
      const nb = el('button', 'gbtn', '＋');
      nb.title = 'Create a new branch from this commit';
      nb.onclick = (e) => { e.stopPropagation(); post({ type: 'createBranch', sha: c.h, label: c.s }); };
      row.append(nb);
      row.onclick = () => openCommit(c.h, null);
      rowsEl.append(row);
    });
    wrap.append(svg, rowsEl);
    root.append(wrap);
    if (commits.length < all.length) {
      const more = el('div', 'more');
      const btn = el('button', 'ghost', `Show more (${all.length - commits.length} remaining)`);
      btn.onclick = () => { state.graphShown += 300; renderGraph(); };
      more.append(btn);
      root.append(more);
    } else if (d.truncated) {
      root.append(el('div', 'more muted', 'Reached the graph limit. Increase the branchRadar.graphLimit setting to load more commits.'));
    }
  }
  function showInGraph(sha) {
    state.tab = 'graph';
    state.graphBranch = null;
    const idx = state.data.commits.findIndex((c) => c.h === sha);
    if (idx >= state.graphShown) state.graphShown = idx + 50;
    render();
    const row = document.querySelector(`.grow[data-sha="${sha}"]`);
    if (row) { row.scrollIntoView({ block: 'center', behavior: 'smooth' }); row.classList.add('hl'); }
  }

  // ---------- compare ----------
  function renderCompare() {
    const root = $('view-compare');
    root.replaceChildren();
    const d = state.data;
    const names = [...d.branches.filter((b) => !b.isRemote), ...d.branches.filter((b) => b.isRemote)].map((b) => b.name);
    if (!state.cmp.a || !names.includes(state.cmp.a)) state.cmp.a = (d.current && names.includes(d.current) ? d.current : names[0]) || null;
    if (!state.cmp.b || !names.includes(state.cmp.b)) state.cmp.b = d.base && names.includes(d.base) ? d.base : names[1] || names[0] || null;

    const head = el('div', 'cmp-head');
    const mk = (which) => {
      const s = document.createElement('select');
      for (const n of names) { const o = el('option', null, n); o.value = n; o.selected = n === state.cmp[which]; s.append(o); }
      s.onchange = () => { state.cmp[which] = s.value; runCompare(); };
      return s;
    };
    const swap = el('button', 'ghost', '⇄');
    swap.title = 'Swap';
    swap.onclick = () => { [state.cmp.a, state.cmp.b] = [state.cmp.b, state.cmp.a]; runCompare(); };
    head.append(mk('a'), el('span', 'vs', 'VS'), mk('b'), swap);
    root.append(head);

    const body = el('div');
    root.append(body);
    const r = state.cmp.result;
    if (state.cmp.loading) body.append(el('div', 'empty', 'Comparing…'));
    else if (!r) body.append(el('div', 'empty', 'Pick two branches and the comparison runs automatically.'));
    else if (r.error) body.append(el('div', 'error', r.error));
    else renderCompareResult(body, r);
  }
  function runCompare() {
    const { a, b } = state.cmp;
    if (!a || !b) return;
    state.cmp.loading = true;
    state.cmp.result = null;
    renderCompare();
    request('compare', { a, b }, (res) => {
      if (res && (res.a !== state.cmp.a || res.b !== state.cmp.b) && !res.error) return; // stale
      state.cmp.loading = false;
      state.cmp.result = res;
      if (state.tab === 'compare') renderCompare();
    });
  }
  function renderCompareResult(root, r) {
    const A = LANES[0], B = LANES[1];
    // verdicts
    const v = el('div', 'verdicts');
    const verdictFor = (me, other, mine, theirs, inOther, color) => {
      const box = el('div', 'verdict');
      const pb = getB(me);
      let col, title, text;
      if (r.verdict.identical) { col = '#8b949e'; title = `"${me}" is at the same commit as "${other}"`; text = 'Both branches point at exactly the same place. You can delete one of them, but not both.'; }
      else if (inOther) { col = '#3fb950'; title = `"${me}" is safe to delete ✔`; text = `All ${mine.count} of its commit(s) already exist in "${other}" (same commits or same patch). Deleting it will not lose any code.`; }
      else { col = '#d29922'; title = `${mine.count} commit(s) exist only on "${me}"`; text = `They are not in "${other}". Deleting "${me}" would lose that work unless another branch also has it.`; }
      if (pb && pb.isProtected) text += ' (This is a protected branch and cannot be deleted from the dashboard.)';
      box.style.setProperty('--vc', col);
      const t = el('b', null, title);
      box.append(t, el('span', 'muted', text));
      return box;
    };
    v.append(verdictFor(r.a, r.b, r.onlyA, r.onlyB, r.verdict.aInB), verdictFor(r.b, r.a, r.onlyB, r.onlyA, r.verdict.bInA));
    root.append(v);

    // fork diagram
    const svg = S('svg', { class: 'fork-svg', viewBox: '0 0 760 130' });
    const txt = (x, y, t, fill, anchor, weight) => svg.append(S('text', { x, y, fill: fill || 'currentColor', 'text-anchor': anchor || 'start', 'font-size': 12, 'font-weight': weight || 400 }, t));
    svg.append(S('path', { d: 'M20 65 L150 65', stroke: '#8b949e', 'stroke-width': 3, 'stroke-linecap': 'round' }));
    svg.append(S('path', { d: 'M150 65 C200 65 200 32 250 32 L700 32', stroke: A, 'stroke-width': 3, fill: 'none', 'stroke-linecap': 'round' }));
    svg.append(S('path', { d: 'M150 65 C200 65 200 98 250 98 L700 98', stroke: B, 'stroke-width': 3, fill: 'none', 'stroke-linecap': 'round' }));
    svg.append(S('circle', { cx: 150, cy: 65, r: 7, fill: '#8b949e' }));
    svg.append(S('circle', { cx: 700, cy: 32, r: 7, fill: A }));
    svg.append(S('circle', { cx: 700, cy: 98, r: 7, fill: B }));
    txt(20, 52, 'shared history', '#8b949e');
    txt(20, 90, r.mergeBase ? `fork: ${r.mergeBase.short} · ${fmtDay(r.mergeBase.date)}` : 'no common ancestor', '#8b949e');
    txt(250, 22, `${r.a}   (+${r.onlyA.count} commits)`, A, 'start', 600);
    txt(250, 120, `${r.b}   (+${r.onlyB.count} commits)`, B, 'start', 600);
    root.append(svg);

    const cols = el('div', 'cols');
    const col = (name, data, color) => {
      const p = el('div', 'panel');
      p.append(el('h3', null, `Only in "${name}" (${data.count})`));
      if (!data.count) p.append(el('div', 'muted', 'No unique commits.'));
      else {
        p.append(timeline(data.commits, color));
        if (data.count > data.commits.length) p.append(el('div', 'muted', `… and ${data.count - data.commits.length} more commit(s)`));
      }
      return p;
    };
    cols.append(col(r.a, r.onlyA, A), col(r.b, r.onlyB, B));
    root.append(cols);

    const files = el('div', 'files');
    const fl = (title, list, cls) => {
      const p = el('div', 'panel');
      const h = el('h3', cls, `${title} (${list.length})`);
      p.append(h);
      const ul = el('ul', 'flist');
      list.slice(0, 80).forEach((f) => { const li = el('li', null, f); li.title = f; ul.append(li); });
      if (!list.length) ul.append(el('li', 'muted', '—'));
      p.append(ul);
      return p;
    };
    files.append(fl(`Changed only in "${r.a}"`, r.files.onlyA), fl('Changed in both (possible conflicts)', r.files.both, r.files.both.length ? 'warn' : ''), fl(`Changed only in "${r.b}"`, r.files.onlyB));
    root.append(files);

    if (r.common.length) {
      const p = el('div', 'panel shared');
      p.append(el('h3', null, 'Shared history (the last commits before the branches split)'));
      p.append(timeline(r.common, '#8b949e'));
      root.append(p);
    }
  }

  // ---------- drawer ----------
  function closeDrawer() {
    state.drawer = null;
    renderDrawer();
    render(true);
  }
  function openBranch(name) {
    state.drawer = { type: 'branch', name };
    renderDrawer();
    render(true);
  }
  function openCommit(sha, from) {
    state.drawer = { type: 'commit', sha, from: from || (state.drawer && state.drawer.type === 'branch' ? state.drawer.name : state.drawer && state.drawer.from) || null, data: null, open: new Set(), diffs: {} };
    renderDrawer();
    request('commit', { sha }, (res) => {
      if (state.drawer && state.drawer.type === 'commit' && state.drawer.sha === sha) {
        state.drawer.data = res;
        renderDrawer();
        if (res && res.files && res.files.length && res.files.length <= 3) res.files.forEach((f) => toggleFile(res, f.file, true));
      }
    });
  }
  let lastDrawerKey = '';
  function renderDrawer() {
    const root = $('drawer');
    const d0 = state.drawer;
    const key = d0 ? d0.type + ':' + (d0.name || d0.sha) : '';
    const keep = key === lastDrawerKey ? root.scrollTop : 0;
    lastDrawerKey = key;
    buildDrawer(root);
    root.scrollTop = keep;
  }
  function loadBranchLog(name, first) {
    let bl = state.branchLogs[name];
    const b = getB(name);
    if (!bl) bl = state.branchLogs[name] = { open: true, commits: [], total: null, loading: false, sha: b ? b.sha : null };
    bl.open = true;
    if (bl.loading) return;
    if (first) { bl.commits = []; bl.total = null; bl.sha = b ? b.sha : null; }
    bl.loading = true;
    renderDrawer();
    request('branchLog', { name, skip: bl.commits.length, limit: 50 }, (res) => {
      bl.loading = false;
      if (res && !res.error) {
        bl.commits = bl.commits.concat(res.commits);
        if (res.total != null) bl.total = res.total;
      }
      renderDrawer();
    });
  }
  function toggleFile(c, file, forceOpen) {
    const dr = state.drawer;
    if (!dr || dr.type !== 'commit') return;
    if (dr.open.has(file) && !forceOpen) dr.open.delete(file);
    else {
      dr.open.add(file);
      state.drawerWide = true;
      if (!dr.diffs[file]) {
        dr.diffs[file] = { loading: true };
        request('diff', { sha: c.sha, file }, (res) => {
          if (state.drawer === dr) { dr.diffs[file] = res; renderDrawer(); }
        });
      }
    }
    renderDrawer();
  }
  function renderDiff(res) {
    const box = el('div', 'diff');
    const inner = el('div', 'diff-inner');
    const lines = res.patch.split('\n');
    let started = false, o = 0, n = 0, count = 0;
    const row = (cls, a, b, text) => {
      const r = el('div', 'dl ' + cls);
      r.append(el('span', 'ln', a === '' ? '' : String(a)), el('span', 'ln', b === '' ? '' : String(b)), el('span', 'code', text));
      inner.append(r);
    };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.startsWith('@@')) {
        started = true;
        const m = /@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
        o = m ? +m[1] : 0;
        n = m ? +m[2] : 0;
        row('hunk', '', '', line);
        continue;
      }
      if (!started || (line === '' && i === lines.length - 1)) continue;
      if (++count > 3000) { inner.append(el('div', 'muted pad', '… the diff is very long; the rest is hidden (open the Git view in VS Code to see it all)')); break; }
      if (line.startsWith('+')) row('add', '', n++, line);
      else if (line.startsWith('-')) row('del', o++, '', line);
      else if (line.startsWith('\\')) row('meta', '', '', line);
      else row('ctx', o++, n++, line);
    }
    if (!started) inner.append(el('div', 'muted pad', /Binary files/.test(res.patch) ? 'Binary file: no text diff available.' : 'No text changes (mode change or empty change only).'));
    if (res.truncated) inner.append(el('div', 'muted pad', '… the file is very large; the diff was cut off.'));
    box.append(inner);
    return box;
  }
  function deleteChecklist(b) {
    const box = el('div', 'checklist');
    box.append(el('h3', null, b.isRemote ? 'Safe to delete? (remote branch)' : 'Safe to delete?'));
    const items = [];
    const base = state.data.base;
    items.push([!b.isCurrent, b.isCurrent ? 'This is the branch you are on right now' : 'Not the branch you are on']);
    items.push([!b.isProtected, b.isProtected ? 'Protected branch (main / master / develop ...)' : 'Not a protected branch']);
    items.push([b.unique === 0, b.unique === 0 ? 'Every commit also exists in another branch' : `${b.unique} commit(s) exist only on this branch`]);
    if (base && b.name !== base) items.push([b.mergedInto.includes(base), b.mergedInto.includes(base) ? `Merged into ${base}` : `Not merged into ${base}`]);
    if (!b.isRemote && b.push && b.push.state !== 'no-remote') {
      const ok = ['synced', 'behind', 'gone'].includes(b.push.state) || b.unique === 0;
      items.push([ok, ok ? 'Nothing here is lost if the remote copy is kept' : pushText(b)]);
    }
    for (const [ok, text] of items) {
      const r = el('div', 'check ' + (ok ? 'yes' : 'no'));
      r.append(el('span', 'ck', ok ? '✔' : '✖'), el('span', null, text));
      box.append(r);
    }
    const all = items.every((i) => i[0]);
    box.append(el('div', 'ck-verdict ' + (all ? 'yes' : 'no'), all ? 'Looks safe to delete.' : 'Review the red items before deleting.'));
    return box;
  }

  const TAB_HINTS = {
    overview: 'Every branch with its status. Click a card for details, commits and a safe-to-delete checklist.',
    lineage: 'Shows which branch was created from which. Child branches hang below their parent.',
    graph: 'The full commit history. Click a commit to see its files and code, or press ＋ to start a branch from it.',
    compare: 'Pick two branches to see their unique commits, changed files and whether one can be deleted.',
  };

  function renderInsights() {
    const box = $('insights');
    box.replaceChildren();
    const d = state.data;
    box.hidden = state.tab !== 'overview';
    if (box.hidden) return;
    const loc = d.branches.filter((b) => !b.isRemote);
    const safe = loc.filter((b) => b.safeToDelete).length;
    const unp = loc.filter(notPushed).length;
    const stale = loc.filter((b) => b.status === 'stale').length;
    const gone = loc.filter((b) => b.status === 'gone').length;
    const items = [
      [safe, `${safe} local branch${safe === 1 ? '' : 'es'} can be deleted without losing work`, 'safe', '#3fb950'],
      [unp, `${unp} ha${unp === 1 ? 's' : 've'} work that is not on GitHub / Bitbucket`, 'unpushed', '#f0883e'],
      [gone, `${gone} ${gone === 1 ? 'was' : 'were'} deleted on the remote (probably merged PRs)`, 'gone', '#bc8cff'],
      [stale, `${stale} ${stale === 1 ? 'is' : 'are'} stale (${d.staleDays}+ days without commits)`, 'stale', '#8b949e'],
    ].filter((i) => i[0] > 0);
    if (!items.length) { box.append(el('div', 'insight ok', '✔ Nothing needs attention. Your branches look tidy.')); return; }
    box.append(el('span', 'insight-h', 'Needs attention:'));
    for (const [, text, filter, color] of items) {
      const b = el('button', 'insight', text);
      b.style.setProperty('--ic', color);
      b.title = 'Click to filter the list';
      b.onclick = () => { state.filter = filter; state.scope = 'local'; render(); };
      box.append(b);
    }
  }

  function toggleHelp() {
    let h = $('help');
    if (h) { h.remove(); return; }
    h = el('div', 'help');
    h.id = 'help';
    const card = el('div', 'help-card');
    const top = el('div', 'd-top');
    top.append(el('div', 'd-title', 'How to read Branch Radar'));
    const x = el('button', 'd-close', '✕');
    x.onclick = () => h.remove();
    top.append(x);
    card.append(top);
    card.append(el('h3', null, 'Branch statuses'));
    const say = {
      base: 'The branch everything is compared against (main / master / develop).',
      current: 'The branch you have checked out right now.',
      merged: 'All commits are already in the base branch. Safe to delete.',
      'merged-rebase': 'Same changes exist in the base branch via rebase or cherry-pick. Safe to delete.',
      covered: 'All commits also exist in other branches. Safe to delete.',
      same: 'Points at exactly the same commit as another branch.',
      gone: 'Its remote branch was deleted (usually a merged PR). Check before deleting.',
      stale: 'No recent commits and it still has unique work.',
      diverged: 'Has its own work and the base branch moved on.',
      active: 'Has its own work that is not in any other branch.',
    };
    for (const k of Object.keys(STATUS)) {
      const r = el('div', 'help-row');
      const bd = el('span', 'badge', STATUS[k].label);
      bd.style.setProperty('--sc', STATUS[k].color);
      r.append(bd, el('span', null, say[k]));
      card.append(r);
    }
    card.append(el('h3', null, 'Good to know'));
    for (const t of [
      'Created from: Branch Radar reads the git reflog to see which branch you branched off; if that is unavailable it estimates.',
      'Same change, different hash: a cherry-pick or rebase makes a copy of a commit. Branch Radar detects these copies.',
      'To start a new branch from any commit: open a commit (graph or branch page) and press "Create branch from this commit", or press ＋ on a graph row.',
      'Deleting only removes the branch name. Commits that exist in another branch stay safe.',
    ]) card.append(el('div', 'help-note', '• ' + t));
    h.append(card);
    h.onclick = (e) => { if (e.target === h) h.remove(); };
    document.body.append(h);
  }

  function buildDrawer(root) {
    root.replaceChildren();
    const dr = state.drawer;
    document.body.classList.toggle('drawer-open', !!dr);
    document.body.classList.toggle('drawer-wide', !!dr && state.drawerWide);
    root.classList.toggle('wide', state.drawerWide);
    root.hidden = !dr;
    if (!dr) return;
    const top = el('div', 'd-top');
    const close = el('button', 'd-close', '✕');
    close.onclick = closeDrawer;
    const btns = () => {
      const w = el('div', 'd-btns');
      const x = el('button', 'd-close', state.drawerWide ? '⤡' : '⤢');
      x.title = 'Make the panel narrower / wider';
      x.onclick = () => { state.drawerWide = !state.drawerWide; renderDrawer(); };
      w.append(x, close);
      return w;
    };

    if (dr.type === 'branch') {
      const b = getB(dr.name);
      if (!b) { closeDrawer(); return; }
      const st = statusOf(b);
      root.style.setProperty('--sc', st.color);
      const t = el('div');
      t.append(el('div', 'd-title', b.name));
      const badges = el('div', 'pills');
      badges.style.marginTop = '6px';
      const bd = el('span', 'badge', st.label);
      bd.style.setProperty('--sc', st.color);
      badges.append(bd);
      if (b.isRemote) badges.append(el('span', 'tag', 'remote'));
      if (b.isCurrent) badges.append(el('span', 'tag', 'HEAD'));
      if (b.isProtected) badges.append(el('span', 'tag', 'protected'));
      { const pt = pushTag(b); if (pt) badges.append(pt); }
      t.append(badges);
      top.append(t, btns());
      root.append(top);

      const why = el('div', 'why-box', b.reason);
      why.style.setProperty('--sc', st.color);
      root.append(why);
      root.append(deleteChecklist(b));

      const sec = el('div', 'd-sec');
      sec.append(el('h3', null, 'Details'));
      const dl = el('dl', 'facts');
      const row = (k, v) => { dl.append(el('dt', null, k)); const dd = el('dd'); if (v instanceof Node) dd.append(v); else dd.textContent = v; dl.append(dd); };
      if (b.parent) {
        const l = el('span', 'link', b.parent);
        l.onclick = () => openBranch(b.parent);
        const w = el('span');
        w.append(l, document.createTextNode(b.parentSource === 'reflog' ? '  (exact, from the git reflog)' : '  (estimated)'));
        row('Created from', w);
      }
      row('Created', b.createdAt ? `${fmtDate(b.createdAt)}${b.createdSource === 'reflog' ? '' : ' (approx)'}` : '—');
      if (b.forkSha) row('Fork point', `${b.forkSha.slice(0, 7)} · ${fmtDate(b.forkDate)}`);
      row('Last commit', `${b.subject}`);
      row('', `${b.author} · ${fmtDate(b.date)}`);
      row(`vs ${state.data.base || 'base'}`, b.status === 'base' ? '—' : `${b.ahead} ahead · ${b.behind} behind`);
      row('Only here', `${b.unique} commit(s) that are in no other branch`);
      if (!b.isRemote && b.push) row('GitHub / remote', pushText(b));
      sec.append(dl);
      root.append(sec);

      const sec2 = el('div', 'd-sec');
      sec2.append(el('h3', null, 'This work is also in these branches'));
      const pills = el('div', 'pills');
      if (b.mergedInto.length) b.mergedInto.forEach((m) => pills.append(branchPill(m)));
      else pills.append(el('span', 'pill none', 'not in any other branch'));
      sec2.append(pills);
      root.append(sec2);

      const sec3 = el('div', 'd-sec');
      const own = b.own.length;
      sec3.append(el('h3', null, own ? `Commits on this branch (${b.ownCount}), since it split from its parent` : `Recent commits (already in ${b.parent || 'the base branch'})`));
      sec3.append(timeline(own ? b.own : b.recent, st.color, { from: b.name }));
      if (b.ownCount > b.own.length) sec3.append(el('div', 'muted', `… and ${b.ownCount - b.own.length} older commit(s)`));
      root.append(sec3);

      const secAll = el('div', 'd-sec');
      const bl = state.branchLogs[b.name];
      const open = bl && bl.open && bl.sha === b.sha;
      secAll.append(el('h3', null, open && bl.total != null ? `All commits (${bl.total})` : 'All commits'));
      if (!open) {
        const btn = el('button', 'ghost small', 'Browse the full commit history of this branch');
        btn.onclick = () => loadBranchLog(b.name, true);
        secAll.append(btn);
      } else {
        secAll.append(timeline(bl.commits, st.color, { from: b.name }));
        if (bl.loading) secAll.append(el('div', 'muted', 'Loading…'));
        else {
          if (bl.total == null || bl.commits.length < bl.total) {
            const more = el('button', 'ghost small', 'Load more commits');
            more.onclick = () => loadBranchLog(b.name, false);
            secAll.append(more);
          }
          const hide = el('button', 'ghost small', 'Hide');
          hide.style.marginLeft = '6px';
          hide.onclick = () => { bl.open = false; renderDrawer(); };
          secAll.append(hide);
        }
      }
      root.append(secAll);

      const act = el('div', 'd-actions');
      const mkBtn = (label, cls, fn) => { const x = el('button', cls, label); x.onclick = fn; act.append(x); };
      mkBtn('＋ New branch from here', 'ghost small', () => post({ type: 'createBranch', from: b.name }));
      mkBtn('Copy name', 'ghost small', () => post({ type: 'copy', text: b.shortName || b.name }));
      mkBtn('Show in commit graph', 'ghost small', () => showInGraph(b.sha));
      if (b.parent) mkBtn(`Compare with ${b.parent}`, 'ghost small', () => { state.cmp = { a: b.name, b: b.parent, result: null, loading: false }; state.tab = 'compare'; render(); runCompare(); });
      if (state.data.base && b.name !== state.data.base && b.parent !== state.data.base) mkBtn(`Compare with ${state.data.base}`, 'ghost small', () => { state.cmp = { a: b.name, b: state.data.base, result: null, loading: false }; state.tab = 'compare'; render(); runCompare(); });
      mkBtn('Compare with…', 'ghost small', () => { state.cmp = { a: b.name, b: null, result: null, loading: false }; state.tab = 'compare'; render(); runCompare(); });
      if (!b.isRemote && !b.isCurrent) mkBtn('Checkout', 'ghost small', () => post({ type: 'checkout', name: b.name }));
      if (!b.isProtected && !b.isCurrent) mkBtn('Delete', b.safeToDelete ? 'danger small' : 'ghost small', () => post({ type: 'delete', name: b.name, isRemote: b.isRemote, warn: pushWarn(b) }));
      root.append(act);
      return;
    }

    // commit drawer
    const t = el('div');
    t.append(el('div', 'd-title', 'Commit'));
    top.append(t, btns());
    root.append(top);
    if (dr.from) {
      const back = el('button', 'ghost small', `← ${dr.from}`);
      back.onclick = () => openBranch(dr.from);
      root.append(back);
    }
    const c = dr.data;
    if (!c) { root.append(el('div', 'empty', 'Loading…')); return; }
    if (c.error) { root.append(el('div', 'error', c.error)); return; }
    const first = c.message.split('\n')[0];
    const rest = c.message.split('\n').slice(1).join('\n').trim();
    root.append(el('div', 'd-title', first));
    if (rest) root.append(el('div', 'msg-body', rest));
    const dl = el('dl', 'facts');
    dl.style.marginTop = '12px';
    const row = (k, v) => { dl.append(el('dt', null, k)); const dd = el('dd'); if (v instanceof Node) dd.append(v); else dd.textContent = v; dl.append(dd); };
    row('Author', `${c.author} <${c.email}>`);
    row('Date', fmtDate(c.date));
    const h = el('span', 'mono', c.sha);
    row('Hash', h);
    const ps = el('span');
    c.parents.forEach((p, i) => { const l = el('span', 'link mono', p.slice(0, 7)); l.onclick = () => openCommit(p, dr.from); if (i) ps.append(document.createTextNode(', ')); ps.append(l); });
    row('Parents', c.parents.length ? ps : 'none (root commit)');
    root.append(dl);

    const exact = c.branches;
    const copyBranches = new Set();
    c.copies.forEach((k) => { if (k.patchEqual !== false) k.branches.forEach((n) => copyBranches.add(n)); });
    const onlyCopy = [...copyBranches].filter((n) => !exact.includes(n));
    const sum = el('div', 'why-box', `This change exists in ${exact.length + onlyCopy.length} branch(es): ${exact.length} contain this exact commit, ${onlyCopy.length} contain a copy of it (cherry-pick / rebase).`);
    sum.style.setProperty('--sc', '#3fb950');
    sum.style.marginBottom = '0';
    root.append(sum);

    const sec = el('div', 'd-sec');
    sec.append(el('h3', null, `This exact commit (same hash), in ${exact.length} branch(es)`));
    const pills = el('div', 'pills');
    exact.forEach((n) => pills.append(branchPill(n)));
    if (!exact.length) pills.append(el('span', 'pill none', 'not in any branch'));
    sec.append(pills);
    root.append(sec);

    if (c.copies.length) {
      const sc = el('div', 'd-sec');
      sc.append(el('h3', null, `Same change, different hash (${c.copies.length})`));
      for (const k of c.copies) {
        const box = el('div', 'copybox');
        const line = el('div', 'copy-top');
        const l = el('span', 'link mono', k.short);
        l.onclick = () => openCommit(k.sha, dr.from);
        line.append(l, el('span', 'muted', ` ${k.via} · ${fmtDate(k.date)} `), el('span', 'tag', k.patchEqual === true ? 'same code ✔' : k.patchEqual === false ? 'slightly different (modified)' : 'could not compare the code'));
        box.append(line);
        const pl = el('div', 'pills');
        k.branches.forEach((n) => { const p = branchPill(n); p.classList.add('copy'); pl.append(p); });
        if (!k.branches.length) pl.append(el('span', 'pill none', 'not in any branch'));
        box.append(pl);
        sc.append(box);
      }
      root.append(sc);
    }

    const sec2 = el('div', 'd-sec');
    const totAdd = c.files.reduce((a, f) => a + (f.add || 0), 0);
    const totDel = c.files.reduce((a, f) => a + (f.del || 0), 0);
    sec2.append(el('h3', null, `Files (${c.files.length}) · +${totAdd} −${totDel}`));
    if (c.merge) sec2.append(el('div', 'muted', 'This is a merge commit: changes are shown against its first parent.'));
    if (c.files.length) {
      const tools = el('div', 'd-actions');
      tools.style.margin = '6px 0 8px';
      const oa = el('button', 'ghost small', 'Show all code');
      oa.onclick = () => c.files.slice(0, 30).forEach((f) => toggleFile(c, f.file, true));
      const ca = el('button', 'ghost small', 'Collapse all');
      ca.onclick = () => { dr.open.clear(); renderDrawer(); };
      tools.append(oa, ca);
      sec2.append(tools);
    }
    for (const f of c.files) {
      const wrap = el('div', 'file');
      const r = el('div', 'file-row' + (dr.open.has(f.file) ? ' open' : ''));
      r.title = 'Click to show the code changes';
      const a = el('span', null, f.file);
      const n = el('span');
      n.append(el('span', 'add', f.add == null ? 'bin' : `+${f.add}`), document.createTextNode(' '), el('span', 'del', f.del == null ? '' : `−${f.del}`));
      r.append(el('span', 'fst fst-' + f.status, f.status), a, n);
      r.onclick = () => toggleFile(c, f.file);
      wrap.append(r);
      if (dr.open.has(f.file)) {
        const dd = dr.diffs[f.file];
        if (!dd || dd.loading) wrap.append(el('div', 'muted pad', 'Loading…'));
        else if (dd.error) wrap.append(el('div', 'error', dd.error));
        else wrap.append(renderDiff(dd));
      }
      sec2.append(wrap);
    }
    root.append(sec2);
    const act = el('div', 'd-actions');
    const nbtn = el('button', 'primary small', '＋ Create branch from this commit');
    nbtn.title = 'Start a new branch that begins at this exact commit';
    nbtn.onclick = () => post({ type: 'createBranch', sha: c.sha, label: first });
    const cp = el('button', 'ghost small', 'Copy hash');
    cp.onclick = () => post({ type: 'copy', text: c.sha });
    const g = el('button', 'ghost small', 'Show in commit graph');
    g.onclick = () => showInGraph(c.sha);
    act.append(nbtn, cp, g);
    root.append(act);
  }

  // ---------- main render ----------
  function render(keepCompare) {
    const d = state.data;
    const err = $('error');
    if (d.error) {
      err.hidden = false;
      err.textContent = d.error;
      for (const id of ['tiles', 'list', 'view-lineage', 'view-graph', 'view-compare']) $(id).replaceChildren();
      return;
    }
    err.hidden = true;
    $('baseInfo').textContent = `Base: ${d.base || 'not found'} · current: ${d.current || 'detached HEAD'}`;
    $('btnBulk').disabled = !d.branches.some((b) => !b.isRemote && b.safeToDelete);

    document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === state.tab));
    document.querySelectorAll('#scope button').forEach((b) => b.classList.toggle('on', b.dataset.scope === state.scope));
    for (const t of ['overview', 'lineage', 'graph', 'compare']) $('view-' + t).hidden = state.tab !== t;
    $('tiles').hidden = !(state.tab === 'overview' || state.tab === 'lineage');
    $('toolbar').hidden = !(state.tab === 'overview' || state.tab === 'lineage');
    $('chips').hidden = state.tab !== 'overview';

    $('tabHint').textContent = TAB_HINTS[state.tab] || '';
    renderInsights();
    if (state.tab === 'overview') { renderTiles(); renderChips(); renderOverview(); }
    else if (state.tab === 'lineage') { renderTiles(); renderLineage(); }
    else if (state.tab === 'graph') renderGraph();
    else if (state.tab === 'compare') renderCompare();
  }

  // ---------- wiring ----------
  document.querySelectorAll('#tabs button').forEach((b) => {
    b.onclick = () => {
      state.tab = b.dataset.tab;
      if (state.data) {
        render();
        if (state.tab === 'compare' && !state.cmp.result && !state.cmp.loading) runCompare();
      }
    };
  });
  document.querySelectorAll('#scope button').forEach((b) => {
    b.onclick = () => { state.scope = b.dataset.scope; if (state.data) render(); };
  });
  $('search').addEventListener('input', (e) => { state.q = e.target.value; if (state.data) render(); });
  $('btnFetch').onclick = () => post({ type: 'fetch' });
  $('btnBulk').onclick = () => post({ type: 'bulkDelete' });
  $('btnRescan').onclick = () => post({ type: 'rescan' });
  $('btnHelp').onclick = toggleHelp;
  document.querySelectorAll('[data-link]').forEach((b) => { b.onclick = () => post({ type: 'openLink', which: b.dataset.link }); });
  $('repoSelect').onchange = (e) => post({ type: 'selectRepo', path: e.target.value });

  function renderRepos(repos, selected) {
    const sel = $('repoSelect');
    sel.replaceChildren();
    for (const r of repos || []) {
      const o = el('option', null, r.name);
      o.value = r.path;
      o.title = r.path;
      o.selected = r.path === selected;
      sel.append(o);
    }
    $('repoWrap').hidden = !repos || repos.length < 2;
  }

  let currentRepo = null;
  window.addEventListener('message', (e) => {
    const m = e.data;
    if (m.type === 'data') {
      if (currentRepo !== m.selected) {
        // switched repo: reset views that depend on repo data
        currentRepo = m.selected;
        state.drawer = null;
        state.cmp = { a: null, b: null, result: null, loading: false };
        state.graphShown = 300;
        state.graphBranch = null;
        state.branchLogs = {};
      }
      state.data = m.data;
      renderRepos(m.repos, m.selected);
      render();
      renderDrawer();
      if (state.tab === 'compare' && state.cmp.a && state.cmp.b && !state.cmp.loading) runCompare();
    } else if (m.type === 'openBranch') {
      if (state.data && getB(m.name)) openBranch(m.name);
    } else if (typeof m.type === 'string' && m.type.endsWith('Result')) {
      const cb = state.pending[m.id];
      delete state.pending[m.id];
      if (cb) cb(m.result);
    }
  });
  post({ type: 'refresh' });
})();
