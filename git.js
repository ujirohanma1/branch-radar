// Git data layer for Branch Radar. No dependencies, only the git CLI.
const { execFile, spawn } = require('child_process');

const SEP = '\x1f';

function git(cwd, args) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, maxBuffer: 128 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        err.stderr = stderr;
        return reject(err);
      }
      resolve(stdout);
    });
  });
}

const gitSafe = async (cwd, args, fallback = '') => {
  try {
    return await git(cwd, args);
  } catch {
    return fallback;
  }
};

async function gitOk(cwd, args) {
  try {
    await git(cwd, args);
    return true;
  } catch {
    return false;
  }
}

// run fn over items with limited concurrency
async function pool(items, n, fn) {
  const res = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) {
        const k = i++;
        res[k] = await fn(items[k], k);
      }
    })
  );
  return res;
}

async function detectBase(cwd, preferred) {
  const candidates = [preferred, 'main', 'master', 'develop'].filter(Boolean);
  for (const c of candidates) {
    if (await gitOk(cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${c}`])) return c;
  }
  for (const c of candidates) {
    if (await gitOk(cwd, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${c}`])) return `origin/${c}`;
  }
  return null;
}

async function currentBranch(cwd) {
  try {
    return (await git(cwd, ['symbolic-ref', '--short', '-q', 'HEAD'])).trim() || null;
  } catch {
    return null;
  }
}

function parseReflog(out) {
  // "%gd<SEP>%gs" with --date=unix => "refs/heads/x@{1700000000}<SEP>branch: Created from HEAD"
  const res = [];
  for (const line of out.split('\n')) {
    if (!line.trim()) continue;
    const [gd, gs] = line.split(SEP);
    const m = /@\{(\d+)\}/.exec(gd || '');
    res.push({ t: m ? Number(m[1]) : 0, msg: gs || '' });
  }
  return res; // newest first
}

function ancestorsOf(sha, parentsMap) {
  const seen = new Set();
  const stack = [sha];
  while (stack.length) {
    const s = stack.pop();
    if (seen.has(s) || !parentsMap.has(s)) continue;
    seen.add(s);
    for (const p of parentsMap.get(s)) if (!seen.has(p)) stack.push(p);
  }
  return seen;
}

// Returns a full snapshot of the repo's branch situation.
async function getSnapshot(cwd, opts = {}) {
  const staleDays = opts.staleDays ?? 60;
  const limit = opts.graphLimit ?? 1500;
  const protectedNames = new Set(opts.protectedBranches ?? ['main', 'master', 'develop', 'dev', 'staging', 'production']);
  const base = await detectBase(cwd, opts.baseBranch);
  const current = await currentBranch(cwd);

  // ---- refs ---------------------------------------------------------------
  const fmt = ['%(refname)', '%(refname:short)', '%(objectname)', '%(committerdate:unix)', '%(authorname)', '%(subject)', '%(upstream:short)', '%(upstream:track)'].join(SEP);
  const out = await git(cwd, ['for-each-ref', `--format=${fmt}`, 'refs/heads', 'refs/remotes']);
  const refs = [];
  for (const line of out.split('\n')) {
    if (!line.trim()) continue;
    const [full, short, sha, date, author, subject, upstream, track] = line.split(SEP);
    if (full.endsWith('/HEAD')) continue;
    refs.push({
      ref: full,
      name: short,
      sha,
      date: Number(date) * 1000,
      author,
      subject,
      isRemote: full.startsWith('refs/remotes/'),
      upstream: upstream || null,
      upstreamGone: /gone/.test(track || ''),
    });
  }
  const byName = new Map(refs.map((r) => [r.name, r]));
  const hasRemotes = !!(await gitSafe(cwd, ['remote'])).trim();
  const remoteByShort = new Map();
  for (const r of refs) if (r.isRemote) { const sh = r.name.replace(/^[^/]+\//, ''); if (!remoteByShort.has(sh)) remoteByShort.set(sh, r.name); }

  // local <-> remote twin
  const twinOf = new Map();
  for (const r of refs) {
    if (!r.isRemote && r.upstream && byName.has(r.upstream)) {
      twinOf.set(r.name, r.upstream);
      twinOf.set(r.upstream, r.name);
    }
  }

  // tags
  const tags = [];
  const tagOut = await gitSafe(cwd, ['for-each-ref', `--format=%(refname:short)${SEP}%(objectname)${SEP}%(*objectname)`, 'refs/tags']);
  for (const line of tagOut.split('\n')) {
    if (!line.trim()) continue;
    const [name, obj, peeled] = line.split(SEP);
    tags.push({ name, sha: peeled || obj });
  }

  // ---- commit graph (in memory) -------------------------------------------
  const logOut = await gitSafe(cwd, ['log', '--exclude=refs/stash', '--all', '--date-order', `--max-count=${limit}`, `--format=%H${SEP}%P${SEP}%an${SEP}%at${SEP}%s`]);
  const commits = [];
  const parentsMap = new Map();
  const commitMap = new Map();
  for (const line of logOut.split('\n')) {
    if (!line.trim()) continue;
    const [h, p, a, t, s] = line.split(SEP);
    const c = { h, p: p ? p.split(' ') : [], a, t: Number(t) * 1000, s };
    commits.push(c);
    parentsMap.set(h, c.p);
    commitMap.set(h, c);
  }
  const headSha = (await gitSafe(cwd, ['rev-parse', 'HEAD'])).trim() || null;
  const ancCache = new Map();
  const anc = (sha) => {
    if (!ancCache.has(sha)) ancCache.set(sha, ancestorsOf(sha, parentsMap));
    return ancCache.get(sha);
  };
  const shortOf = (c) => ({ sha: c.h, short: c.h.slice(0, 7), subject: c.s, author: c.a, date: c.t });

  // ---- reflogs (best effort; used to know where a branch was created from) -
  const headLog = parseReflog(await gitSafe(cwd, ['reflog', 'show', '--date=unix', `--format=%gd${SEP}%gs`, 'HEAD']));
  const localRefs = refs.filter((r) => !r.isRemote);
  const reflogs = new Map();
  await pool(localRefs, 8, async (r) => {
    reflogs.set(r.name, parseReflog(await gitSafe(cwd, ['reflog', 'show', '--date=unix', `--format=%gd${SEP}%gs`, r.ref])));
  });

  // ---- per ref facts via git ----------------------------------------------
  const now = Date.now();
  const facts = new Map();
  await pool(refs, 8, async (r) => {
    const f = { ahead: 0, behind: 0, mergedIntoBase: false, patchMerged: false, containers: [], unique: 0 };
    const isBase = base && r.name === base;
    if (base && !isBase) {
      try {
        const cnt = (await git(cwd, ['rev-list', '--left-right', '--count', `${base}...${r.ref}`])).trim().split(/\s+/);
        f.behind = Number(cnt[0]);
        f.ahead = Number(cnt[1]);
      } catch {}
      f.mergedIntoBase = f.ahead === 0;
      if (!f.mergedIntoBase) {
        try {
          const cherry = (await git(cwd, ['cherry', base, r.ref])).split('\n').filter(Boolean);
          f.patchMerged = cherry.length > 0 && cherry.every((l) => l.startsWith('-'));
        } catch {}
      }
    }
    const twin = twinOf.get(r.name);
    f.twin = twin || null;
    // has this local branch been pushed to the remote (GitHub / Bitbucket / ...)?
    if (!r.isRemote) {
      const rt = r.upstream && byName.has(r.upstream) ? r.upstream : remoteByShort.get(r.name);
      if (!hasRemotes) f.push = { state: 'no-remote' };
      else if (r.upstreamGone) f.push = { state: 'gone' };
      else if (!rt) f.push = { state: 'local-only' };
      else {
        let pa = 0;
        let pb = 0;
        try {
          const cnt = (await git(cwd, ['rev-list', '--left-right', '--count', `${rt}...${r.ref}`])).trim().split(/\s+/);
          pb = Number(cnt[0]);
          pa = Number(cnt[1]);
        } catch {}
        f.push = { state: pa && pb ? 'diverged' : pa ? 'unpushed' : pb ? 'behind' : 'synced', ahead: pa, behind: pb, remote: rt };
      }
    }
    // which branches contain this branch's tip
    const c = await gitSafe(cwd, ['for-each-ref', `--format=%(refname:short)${SEP}%(objectname)`, `--contains=${r.sha}`, 'refs/heads', 'refs/remotes']);
    f.containers = c
      .split('\n')
      .filter(Boolean)
      .map((l) => l.split(SEP))
      .filter(([n]) => n && n !== r.name && n !== twin && !n.endsWith('/HEAD'))
      .map(([n, sha]) => ({ name: n, sha }));
    // commits that exist ONLY on this branch (not reachable from any other branch except its twin)
    const ex = [`--exclude=${r.ref}`];
    if (twin) ex.push(`--exclude=${byName.get(twin).ref}`);
    // (--exclude patterns must be full refs/... names when used with --glob)
    const u = await gitSafe(cwd, ['rev-list', '--count', r.ref, '--not', ...ex, '--glob=refs/heads/*', ...ex, '--glob=refs/remotes/*'], '0');
    f.unique = Number(u.trim()) || 0;
    facts.set(r.name, f);
  });

  // ---- parent ("created from") --------------------------------------------
  const candidates = refs.filter((r) => !r.isRemote || r.name === base);
  const candCap = candidates.slice(0, 80);
  const isProt = (name) => protectedNames.has(name.replace(/^[^/]+\//, '')) || name === base;

  function parentFromReflog(r) {
    const ent = reflogs.get(r.name);
    if (!ent || !ent.length) return null;
    const first = ent[ent.length - 1];
    const createdAt = first.t ? first.t * 1000 : null;
    const m = /^branch: Created from (.+)$/.exec(first.msg);
    let from = m ? m[1].trim() : null;
    if (from === 'HEAD') {
      from = null;
      for (let i = headLog.length - 1; i >= 0; i--) {
        const e = headLog[i];
        if (e.t < first.t - 5) continue;
        const mm = /^checkout: moving from (.+) to (.+)$/.exec(e.msg);
        if (mm && mm[2] === r.name) {
          from = mm[1];
          break;
        }
      }
    }
    if (from && from !== r.name && byName.has(from)) return { name: from, source: 'reflog', createdAt };
    return { name: null, createdAt };
  }

  function parentHeuristic(r) {
    if (!anc(r.sha).size) return null;
    const ar = anc(r.sha);
    let best = null;
    for (const x of candCap) {
      if (x.name === r.name || x.name === twinOf.get(r.name)) continue;
      const ax = anc(x.sha);
      if (!ax.size) continue;
      const container = ax.has(r.sha);
      if (container && !isProt(x.name)) continue; // a branch that merely contains me is a child/merge target, not my parent
      let score = 0;
      if (!container) for (const s of ar) if (!ax.has(s)) score++;
      const rank = [score, x.name === base ? 0 : isProt(x.name) ? 1 : 2, x.isRemote ? 1 : 0, ax.size];
      if (!best || cmpArr(rank, best.rank) < 0) best = { x, rank };
    }
    return best ? { name: best.x.name, source: 'estimated' } : null;
  }
  const cmpArr = (a, b) => {
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
    return 0;
  };

  const parentInfo = new Map();
  for (const r of refs) {
    if (base && r.name === base) {
      parentInfo.set(r.name, { name: null, source: null });
      continue;
    }
    let p = parentFromReflog(r);
    const createdAt = p ? p.createdAt : null;
    if (!p || !p.name) p = parentHeuristic(r);
    if (!p && base && r.name !== base) p = { name: base, source: 'fallback' };
    parentInfo.set(r.name, { name: p ? p.name : null, source: p ? p.source : null, createdAt });
  }
  // break cycles
  for (const r of refs) {
    const seen = new Set([r.name]);
    let cur = parentInfo.get(r.name);
    let hops = 0;
    while (cur && cur.name && hops++ < 500) {
      if (seen.has(cur.name)) {
        parentInfo.set(r.name, { name: base && base !== r.name ? base : null, source: 'fallback' });
        break;
      }
      seen.add(cur.name);
      cur = parentInfo.get(cur.name);
    }
  }

  // ---- assemble branches ---------------------------------------------------
  const branches = [];
  const forkShas = new Map();
  await pool(refs, 8, async (r) => {
    const pi = parentInfo.get(r.name);
    if (!pi.name) return;
    const pr = byName.get(pi.name);
    const container = anc(pr.sha).has(r.sha);
    if (container) return;
    const mb = (await gitSafe(cwd, ['merge-base', pr.ref, r.ref])).trim();
    if (mb) forkShas.set(r.name, mb);
  });

  for (const r of refs) {
    const f = facts.get(r.name);
    const pi = parentInfo.get(r.name);
    const shortLocal = r.isRemote ? r.name.replace(/^[^/]+\//, '') : r.name;
    const isBase = !!base && r.name === base;
    const ageDays = Math.floor((now - r.date) / 86400000);
    const isCurrent = !r.isRemote && r.name === current;
    const protectedBranch = protectedNames.has(shortLocal) || isBase;

    const coveredBy = f.containers.filter((c) => c.sha !== r.sha).map((c) => c.name);
    const sameTip = f.containers.filter((c) => c.sha === r.sha).map((c) => c.name);

    let status;
    if (isBase) status = 'base';
    else if (isCurrent) status = 'current';
    else if (f.mergedIntoBase) status = 'merged';
    else if (f.patchMerged) status = 'merged-rebase';
    else if (coveredBy.length && f.unique === 0) status = 'covered';
    else if (sameTip.length && f.unique === 0) status = 'same';
    else if (r.upstreamGone) status = 'gone';
    else if (ageDays >= staleDays) status = 'stale';
    else if (f.behind > 0 && f.ahead > 0) status = 'diverged';
    else status = 'active';

    let reason;
    const show = (arr) => arr.slice(0, 3).join(', ') + (arr.length > 3 ? ` +${arr.length - 3}` : '');
    switch (status) {
      case 'base': reason = 'Base branch. Every other branch is compared against this one.'; break;
      case 'current': reason = 'This branch is checked out right now, so it cannot be deleted.'; break;
      case 'merged': reason = `All of its commits are already in ${base}. Deleting it will not lose any work.`; break;
      case 'merged-rebase': reason = `The same changes already exist in ${base} (via rebase or cherry-pick). Safe to delete, although git -d may refuse.`; break;
      case 'covered': reason = `All of its commits also exist in: ${show(coveredBy)}. Deleting it will not lose any work.`; break;
      case 'same': reason = `Points at exactly the same commit as ${show(sameTip)}. You can delete one of them, but not both.`; break;
      case 'gone': reason = `The remote branch was deleted (probably after a PR merge or squash). ${f.unique} commit(s) exist only here, so verify before deleting.`; break;
      case 'stale': reason = `No commits for ${ageDays} days. ${f.unique} commit(s) exist only on this branch.`; break;
      case 'diverged': reason = `${f.unique} commit(s) exist only on this branch, and ${base || 'the base branch'} has moved ahead. Deleting it would lose work.`; break;
      default: reason = `${f.unique} commit(s) exist only on this branch. Deleting it would lose work.`;
    }

    const pushInfo = f.push || null;
    if (pushInfo && status !== 'base') {
      if (pushInfo.state === 'local-only') reason += ' ⚠ This branch exists only on your computer; it has not been pushed to GitHub / Bitbucket.';
      else if (pushInfo.state === 'unpushed') reason += ` ⚠ ${pushInfo.ahead} commit(s) have not been pushed to the remote yet.`;
      else if (pushInfo.state === 'diverged') reason += ` ⚠ It has diverged from the remote (${pushInfo.ahead} local commit(s) not pushed).`;
    }

    // own commits since its parent + recent commits
    const parentRef = pi.name ? byName.get(pi.name) : null;
    const ar = anc(r.sha);
    const ap = parentRef ? anc(parentRef.sha) : new Set();
    const own = [];
    const recent = [];
    let ownCount = 0;
    let oldestOwn = null;
    if (ar.size) {
      for (const c of commits) {
        if (!ar.has(c.h)) continue;
        if (recent.length < 6) recent.push(shortOf(c));
        if (parentRef && !ap.has(c.h)) {
          ownCount++;
          if (own.length < 8) own.push(shortOf(c));
          oldestOwn = c;
        }
      }
    }
    const forkSha = forkShas.get(r.name) || null;
    const forkCommit = forkSha ? commitMap.get(forkSha) : null;
    let createdAt = pi.createdAt || null;
    let createdSource = createdAt ? 'reflog' : null;
    if (!createdAt && oldestOwn) {
      createdAt = oldestOwn.t;
      createdSource = 'first-commit';
    }
    if (!createdAt && forkCommit) {
      createdAt = forkCommit.t;
      createdSource = 'fork';
    }

    branches.push({
      name: r.name,
      shortName: shortLocal,
      isRemote: r.isRemote,
      sha: r.sha,
      short: r.sha.slice(0, 7),
      date: r.date,
      ageDays,
      author: r.author,
      subject: r.subject,
      upstream: r.upstream,
      upstreamGone: r.upstreamGone,
      ahead: f.ahead,
      behind: f.behind,
      unique: f.unique,
      mergedInto: isBase ? [] : f.containers.map((c) => c.name).slice(0, 10),
      coveredBy: isBase ? [] : coveredBy,
      sameTip,
      status,
      reason,
      push: pushInfo,
      isCurrent,
      isProtected: protectedBranch,
      safeToDelete: !protectedBranch && !isCurrent && ['merged', 'merged-rebase', 'covered'].includes(status),
      parent: pi.name,
      parentSource: pi.source,
      forkSha,
      forkDate: forkCommit ? forkCommit.t : null,
      createdAt,
      createdSource,
      own,
      ownCount,
      recent,
    });
  }

  branches.sort((a, b) => b.date - a.date);
  return {
    base,
    current,
    staleDays,
    branches,
    commits,
    tags,
    head: headSha,
    hasRemotes,
    truncated: commits.length >= limit,
    generatedAt: now,
  };
}

// ---- compare two refs ---------------------------------------------------------
function parseLog(out) {
  return out
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [sha, author, t, subject] = l.split(SEP);
      return { sha, short: sha.slice(0, 7), author, date: Number(t) * 1000, subject };
    });
}

function checkRef(n) {
  if (typeof n !== 'string' || !n || n.startsWith('-')) throw new Error('invalid ref');
  return n;
}

async function compare(cwd, a, b) {
  checkRef(a);
  checkRef(b);
  const F = `--format=%H${SEP}%an${SEP}%at${SEP}%s`;
  const mb = (await gitSafe(cwd, ['merge-base', a, b])).trim();
  const [onlyA, onlyB, cntA, cntB, cherryA, cherryB] = await Promise.all([
    gitSafe(cwd, ['log', '--max-count=150', F, `${b}..${a}`]),
    gitSafe(cwd, ['log', '--max-count=150', F, `${a}..${b}`]),
    gitSafe(cwd, ['rev-list', '--count', `${b}..${a}`], '0'),
    gitSafe(cwd, ['rev-list', '--count', `${a}..${b}`], '0'),
    gitSafe(cwd, ['cherry', b, a]),
    gitSafe(cwd, ['cherry', a, b]),
  ]);
  const eq = (out) => new Set(out.split('\n').filter((l) => l.startsWith('- ')).map((l) => l.slice(2).trim()));
  const eqA = eq(cherryA);
  const eqB = eq(cherryB);
  const la = parseLog(onlyA).map((c) => ({ ...c, equiv: eqA.has(c.sha) }));
  const lb = parseLog(onlyB).map((c) => ({ ...c, equiv: eqB.has(c.sha) }));
  const countA = Number(cntA.trim()) || 0;
  const countB = Number(cntB.trim()) || 0;

  let mergeBase = null;
  let common = [];
  let filesA = [];
  let filesB = [];
  if (mb) {
    mergeBase = parseLog(await gitSafe(cwd, ['log', '-1', F, mb]))[0] || null;
    common = parseLog(await gitSafe(cwd, ['log', '--max-count=6', F, mb]));
    const names = async (x) => (await gitSafe(cwd, ['diff', '--name-only', mb, x])).split('\n').filter(Boolean).slice(0, 300);
    [filesA, filesB] = await Promise.all([names(a), names(b)]);
  }
  const setB = new Set(filesB);
  const overlap = filesA.filter((f) => setB.has(f));
  const onlyFilesA = filesA.filter((f) => !setB.has(f));
  const setA = new Set(filesA);
  const onlyFilesB = filesB.filter((f) => !setA.has(f));

  const fullyIn = (cnt, list) => cnt === 0 || (list.length === cnt && list.every((c) => c.equiv));
  return {
    a,
    b,
    mergeBase,
    common,
    onlyA: { count: countA, commits: la },
    onlyB: { count: countB, commits: lb },
    files: { onlyA: onlyFilesA, onlyB: onlyFilesB, both: overlap },
    verdict: {
      aInB: fullyIn(countA, la), // everything from A already exists in B
      bInA: fullyIn(countB, lb),
      identical: countA === 0 && countB === 0,
    },
  };
}

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

// Stable patch-id of a commit's change (same change => same id, even with a different hash).
async function patchId(cwd, sha) {
  let diff = '';
  try {
    diff = await git(cwd, ['show', '--format=', '--patch', sha]);
  } catch {
    return null;
  }
  if (!diff.trim()) return null;
  return new Promise((resolve) => {
    const p = spawn('git', ['patch-id', '--stable'], { cwd });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.on('close', () => resolve(out.split(' ')[0].trim() || null));
    p.on('error', () => resolve(null));
    p.stdin.on('error', () => {});
    p.stdin.end(diff);
  });
}

async function branchesContaining(cwd, sha) {
  return (await gitSafe(cwd, ['for-each-ref', '--format=%(refname:short)', `--contains=${sha}`, 'refs/heads', 'refs/remotes']))
    .split('\n')
    .filter((s) => s && !s.endsWith('/HEAD'))
    .slice(0, 40);
}

// Commits that carry the same change under a different hash (cherry-pick / rebase / backport).
async function findCopies(cwd, sha, subject, authorTime, message) {
  const found = new Map(); // sha -> {via}
  const F = `--format=%H${SEP}%at${SEP}%an${SEP}%s`;
  const parse = (out) => out.split('\n').filter(Boolean).map((l) => { const [h, at, an, s] = l.split(SEP); return { h, at: Number(at) * 1000, an, s }; });

  if (subject) {
    const out = await gitSafe(cwd, ['log', '--exclude=refs/stash', '--all', '--fixed-strings', `--grep=${subject}`, '--max-count=300', F]);
    for (const c of parse(out)) if (c.h !== sha && c.s === subject && c.at === authorTime) found.set(c.h, { via: 'same message + date', c });
  }
  // "git cherry-pick -x" trailers: copies of this commit mention its hash; this commit may mention its origin
  const out2 = await gitSafe(cwd, ['log', '--exclude=refs/stash', '--all', '--fixed-strings', `--grep=cherry picked from commit ${sha}`, '--max-count=50', F]);
  for (const c of parse(out2)) if (c.h !== sha) found.set(c.h, { via: 'cherry-pick -x', c });
  const m = /cherry picked from commit ([0-9a-f]{40})/.exec(message || '');
  if (m && m[1] !== sha) {
    const o = parse(await gitSafe(cwd, ['log', '-1', F, m[1]]))[0];
    if (o) found.set(o.h, { via: 'cherry-pick -x (original)', c: o });
  }

  const list = [...found.entries()].slice(0, 20);
  if (!list.length) return [];
  const mine = await patchId(cwd, sha);
  return pool(list, 4, async ([h, { via, c }]) => {
    const theirs = await patchId(cwd, h);
    return {
      sha: h,
      short: h.slice(0, 7),
      subject: c.s,
      author: c.an,
      date: c.at,
      via,
      patchEqual: mine && theirs ? mine === theirs : null, // null = could not tell (e.g. merge / empty commit)
      branches: await branchesContaining(cwd, h),
    };
  });
}

async function commitDetail(cwd, sha) {
  checkRef(sha);
  const out = await git(cwd, ['show', '-s', `--format=%H${SEP}%P${SEP}%an${SEP}%ae${SEP}%at${SEP}%B`, sha]);
  const [h, p, an, ae, at, ...body] = out.split(SEP);
  const parents = p ? p.split(' ') : [];
  const message = body.join(SEP).trim();
  const base = parents[0] || EMPTY_TREE; // merge commits: compare with first parent
  const [numstat, nameStatus, br] = await Promise.all([
    gitSafe(cwd, ['diff', '--no-renames', '--numstat', base, h]),
    gitSafe(cwd, ['diff', '--no-renames', '--name-status', base, h]),
    branchesContaining(cwd, h),
  ]);
  const status = new Map(nameStatus.split('\n').filter(Boolean).map((l) => { const [st, ...f] = l.split('\t'); return [f.join('\t'), st[0]]; }));
  const files = numstat
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [add, del, ...f] = l.split('\t');
      const file = f.join('\t');
      return { status: status.get(file) || 'M', add: add === '-' ? null : Number(add), del: del === '-' ? null : Number(del), file };
    })
    .slice(0, 300);
  const copies = await findCopies(cwd, h, message.split('\n')[0], Number(at) * 1000, message);
  return {
    sha: h,
    parents,
    merge: parents.length > 1,
    author: an,
    email: ae,
    date: Number(at) * 1000,
    message,
    files,
    branches: br,
    copies,
  };
}

// Unified diff of one file in one commit (vs first parent, or empty tree for a root commit)
async function fileDiff(cwd, sha, file) {
  checkRef(sha);
  if (typeof file !== 'string' || !file) throw new Error('invalid file');
  const parent = (await gitSafe(cwd, ['rev-parse', '--verify', '--quiet', `${sha}^1`])).trim() || EMPTY_TREE;
  let patch = await git(cwd, ['diff', '--no-color', '--no-renames', '-U4', parent, sha, '--', file]);
  const MAX = 600000;
  const truncated = patch.length > MAX;
  if (truncated) patch = patch.slice(0, MAX);
  return { sha, file, patch, truncated };
}

// Paged commit history of one ref
async function branchLog(cwd, name, skip = 0, limit = 50) {
  checkRef(name);
  const F = `--format=%H${SEP}%an${SEP}%at${SEP}%s`;
  const [log, total] = await Promise.all([
    gitSafe(cwd, ['log', `--skip=${Math.max(0, skip | 0)}`, `--max-count=${Math.min(200, Math.max(1, limit | 0))}`, F, name, '--']),
    skip ? Promise.resolve(null) : gitSafe(cwd, ['rev-list', '--count', name, '--'], '0'),
  ]);
  return { name, skip, commits: parseLog(log), total: total == null ? null : Number(total.trim()) || 0 };
}

async function deleteLocal(cwd, name, force = false) {
  checkRef(name);
  return git(cwd, ['branch', force ? '-D' : '-d', '--', name]);
}

async function deleteRemote(cwd, remoteRef) {
  checkRef(remoteRef);
  const i = remoteRef.indexOf('/');
  const remote = remoteRef.slice(0, i);
  const branch = remoteRef.slice(i + 1);
  return git(cwd, ['push', remote, '--delete', branch]);
}

async function checkout(cwd, name) {
  checkRef(name);
  return git(cwd, ['checkout', name]);
}

// Validates a new branch name. Returns an error string, or null when the name is fine.
async function checkBranchName(cwd, name) {
  if (!name || !name.trim()) return 'Enter a branch name';
  if (name.startsWith('-')) return 'A branch name cannot start with "-"';
  if (!(await gitOk(cwd, ['check-ref-format', '--branch', name]))) return 'Not a valid git branch name (no spaces, "~", "^", ":", "..", etc.)';
  if (await gitOk(cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`])) return 'A branch with this name already exists';
  return null;
}

// Creates a branch that starts at a commit (or at the tip of another branch).
async function createBranch(cwd, name, startPoint, checkoutAfter) {
  checkRef(name);
  checkRef(startPoint);
  if (checkoutAfter) return git(cwd, ['checkout', '-b', name, startPoint, '--']);
  return git(cwd, ['branch', name, startPoint, '--']);
}

async function fetchPrune(cwd) {
  return git(cwd, ['fetch', '--all', '--prune']);
}

module.exports = { getSnapshot, compare, commitDetail, fileDiff, branchLog, checkBranchName, createBranch, deleteLocal, deleteRemote, checkout, fetchPrune, git };
