// The one contribution dataset every card and the BetterTab widget read.
//
// A contribution is a commit the account authored on ANY branch of any repository the token can read, a
// pull request or issue it opened, or a review it submitted. Days are Asia/Dhaka days.
// Only dates, counts and public/private leave this file: never a repository name, message or SHA.
// Workflow logs are public, so nothing here logs what it read.

export const OFFSET_MINUTES = 360; // Asia/Dhaka, no daylight saving
export const dayOf = (iso) => new Date(Date.parse(iso) + OFFSET_MINUTES * 60_000).toISOString().slice(0, 10);
const addDays = (date, n) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
export const KINDS = ['publicCommits', 'privateCommits', 'pullRequests', 'issues', 'reviews'];
const sum = (rows) => rows.reduce((t, r) => { for (const k of [...KINDS, 'total']) t[k] += r[k]; return t; }, Object.fromEntries([...KINDS, 'total'].map((k) => [k, 0])));

/**
 * One row per piece of work.
 * commits: { sha, at, headline, isPrivate, onDefault }, repeated for every branch and repository it was seen in.
 * squashed: SHAs that only repeat the commits of a squash-merged pull request.
 */
export function dedupe(commits, squashed = new Set()) {
  const bySha = new Map();
  for (const c of commits) {
    const hit = bySha.get(c.sha);
    if (!hit) bySha.set(c.sha, { ...c });
    else { hit.isPrivate &&= c.isPrivate; hit.onDefault ||= c.onDefault; } // published anywhere means public
  }
  const uniqueShas = bySha.size;
  let squashDropped = 0;
  // A rebase or cherry-pick makes a new SHA but keeps the author time and message.
  const byWork = new Map();
  for (const c of bySha.values()) {
    if (squashed.has(c.sha)) { squashDropped++; continue; }
    const key = `${Date.parse(c.at)}|${c.headline}`;
    const hit = byWork.get(key);
    if (!hit) byWork.set(key, { ...c });
    else { hit.isPrivate &&= c.isPrivate; hit.onDefault ||= c.onDefault; }
  }
  return {
    commits: [...byWork.values()],
    audit: { sightings: commits.length, uniqueShas, squashDropped, rewrittenCopies: uniqueShas - squashDropped - byWork.size },
  };
}

export function streaks(days) {
  let longest = 0, run = 0;
  for (const d of days) { run = d.total ? run + 1 : 0; longest = Math.max(longest, run); }
  let current = 0;
  // today may simply not have happened yet, so a zero on the last day does not break the streak
  for (let i = days.length - (days.at(-1)?.total ? 1 : 2); i >= 0 && days[i].total; i--) current++;
  return { current, longest };
}

/** commits are already deduplicated; the three date lists are ISO times. */
export function aggregate({ commits, pullRequests, issues, reviews }, now = new Date()) {
  const byDay = new Map();
  const add = (at, kind) => {
    const date = dayOf(at);
    let row = byDay.get(date);
    if (!row) byDay.set(date, (row = { date, ...Object.fromEntries(KINDS.map((k) => [k, 0])), total: 0 }));
    row[kind]++;
    row.total++;
  };
  for (const c of commits) add(c.at, c.isPrivate ? 'privateCommits' : 'publicCommits');
  for (const at of pullRequests) add(at, 'pullRequests');
  for (const at of issues) add(at, 'issues');
  for (const at of reviews) add(at, 'reviews');

  // the same window GitHub draws: from the Sunday on or before a year ago, up to today
  const today = dayOf(now.toISOString());
  let start = addDays(today, -364);
  start = addDays(start, -new Date(`${start}T00:00:00Z`).getUTCDay());
  const blank = (date) => ({ date, ...Object.fromEntries(KINDS.map((k) => [k, 0])), total: 0 });
  const days = [];
  for (let d = start; d <= today; d = addDays(d, 1)) days.push(byDay.get(d) ?? blank(d));

  const all = [...byDay.values()].filter((r) => r.date <= today).sort((a, b) => (a.date < b.date ? -1 : 1));
  const group = (rows, n) => Object.fromEntries(Object.entries(Object.groupBy(rows, (r) => r.date.slice(0, n))).map(([k, v]) => [k, sum(v)]));
  const dense = [];
  for (let d = all[0]?.date ?? today; d <= today; d = addDays(d, 1)) dense.push(byDay.get(d) ?? blank(d));
  const { current, longest } = streaks(days);
  return {
    days,
    totals: sum(days),
    currentStreak: current,
    longestStreak: longest,
    activeDays: days.filter((d) => d.total).length,
    months: group(days, 7),
    years: group(all, 4),
    allTime: { ...sum(all), longestStreak: streaks(dense).longest },
  };
}

/* ---------------------------------------------------------------- GitHub */
export function client(token, { fetchImpl = fetch, wait = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const stats = { blocked: 0 };
  async function ask(query, variables = {}) {
    for (let attempt = 1; ; attempt++) {
      let res, json;
      try {
        res = await fetchImpl('https://api.github.com/graphql', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ query, variables }),
          signal: AbortSignal.timeout(60_000),
        });
        json = await res.json();
      } catch { res = res ?? null; json = null; }
      if (res?.status === 401) throw new Error('GitHub rejected the token (expired or revoked)');
      const errors = json?.errors ?? [];
      // an organisation that blocks the token answers FORBIDDEN for its own rows; the rest is complete
      if (res?.ok && json?.data && errors.every((e) => e.type === 'FORBIDDEN')) { stats.blocked += errors.length; return json.data; }
      if (attempt >= 4) throw new Error(`GitHub query failed after ${attempt} attempts (HTTP ${res?.status ?? 'none'}, ${errors[0]?.type ?? 'no data'})`);
      const retry = Number(res?.headers.get('retry-after'));
      const reset = res?.headers.get('x-ratelimit-remaining') === '0' ? Number(res.headers.get('x-ratelimit-reset')) * 1000 - Date.now() : 0;
      const pause = Math.max(retry * 1000 || 0, reset, attempt * 2000);
      if (pause > 120_000) throw new Error('GitHub rate limit: try again next run');
      await wait(pause);
    }
  }
  return { ask, stats };
}

const COMMIT = 'oid authoredDate messageHeadline';
const PAGE = `pageInfo{hasNextPage endCursor} nodes{${COMMIT}}`;
const AFFILIATIONS = 'affiliations:[OWNER,COLLABORATOR,ORGANIZATION_MEMBER],ownerAffiliations:[OWNER,COLLABORATOR,ORGANIZATION_MEMBER]';

async function pages(fetchPage) {
  const out = [];
  let after = null;
  do {
    const conn = await fetchPage(after);
    if (!conn) break;
    out.push(...conn.nodes.filter(Boolean));
    after = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
  } while (after);
  return out;
}

/** Every repository the account can reach, plus public ones it has contributed to from outside. */
async function repositories(ask) {
  const own = await pages(async (after) => (await ask(`query($after:String){viewer{repositories(first:100,after:$after,${AFFILIATIONS}){pageInfo{hasNextPage endCursor} nodes{id isPrivate}}}}`, { after })).viewer.repositories);
  const outside = await pages(async (after) => (await ask('query($after:String){viewer{repositoriesContributedTo(first:100,after:$after,includeUserRepositories:true,contributionTypes:[COMMIT,PULL_REQUEST]){pageInfo{hasNextPage endCursor} nodes{id isPrivate}}}}', { after })).viewer.repositoriesContributedTo);
  return [...new Map([...own, ...outside].map((r) => [r.id, r])).values()];
}

async function repoCommits(ask, repo, author) {
  const out = [];
  let onDefault = true;
  // every page of every branch is read: stopping early at known commits can miss older ones behind a merge
  const walk = async (target) => {
    let history = target?.history;
    while (history) {
      for (const c of history.nodes) out.push({ sha: c.oid, at: c.authoredDate, headline: c.messageHeadline, isPrivate: repo.isPrivate, onDefault });
      if (!history.pageInfo.hasNextPage) break;
      const d = await ask(`query($repo:ID!,$oid:GitObjectID!,$author:ID!,$after:String!){node(id:$repo){... on Repository{object(oid:$oid){... on Commit{history(first:100,after:$after,author:{id:$author}){${PAGE}}}}}}}`,
        { repo: repo.id, oid: target.oid, author, after: history.pageInfo.endCursor });
      history = d.node?.object?.history;
    }
  };
  const target = `target{... on Commit{oid history(first:100,author:{id:$author}){${PAGE}}}}`;
  const head = (await ask(`query($repo:ID!,$author:ID!){node(id:$repo){... on Repository{defaultBranchRef{name ${target}}}}}`, { repo: repo.id, author })).node?.defaultBranchRef;
  if (!head) return out;
  await walk(head.target);
  onDefault = false;
  const branches = await pages(async (after) => (await ask(`query($repo:ID!,$author:ID!,$after:String){node(id:$repo){... on Repository{refs(refPrefix:"refs/heads/",first:50,after:$after){pageInfo{hasNextPage endCursor} nodes{name ${target}}}}}}`, { repo: repo.id, author, after })).node?.refs);
  for (const b of branches) if (b.name !== head.name) await walk(b.target);
  return out;
}

/** Search is capped at 1,000 results, so it is asked one year at a time. */
async function search(ask, qualifiers, fields, firstYear, thisYear) {
  const out = [];
  for (let year = firstYear; year <= thisYear; year++) {
    out.push(...await pages(async (after) => {
      const { search: s } = await ask(`query($q:String!,$after:String){search(type:ISSUE,query:$q,first:25,after:$after){issueCount pageInfo{hasNextPage endCursor} nodes{${fields}}}}`, { q: `${qualifiers} created:${year}-01-01..${year}-12-31`, after });
      if (s.issueCount > 1000) throw new Error('More than 1,000 results in one year: the search needs splitting');
      return s;
    }));
  }
  return out;
}

export async function collect(token, login, { now = new Date(), ...options } = {}) {
  const { ask, stats } = client(token, options);
  const { viewer } = await ask('{viewer{id login createdAt}}');
  if (viewer.login !== login) throw new Error('The token belongs to a different account');

  const repos = await repositories(ask);
  const commits = [];
  for (let i = 0; i < repos.length; i += 6) {
    for (const found of await Promise.all(repos.slice(i, i + 6).map((r) => repoCommits(ask, r, viewer.id)))) commits.push(...found);
  }

  // commits can predate the account, pull requests and issues cannot
  const first = new Date(viewer.createdAt).getUTCFullYear(), last = now.getUTCFullYear();
  const prs = await search(ask, `is:pr author:${login}`, `... on PullRequest{id createdAt merged repository{isPrivate} mergeCommit{oid authoredDate messageHeadline parents{totalCount}} commits(first:100){pageInfo{hasNextPage endCursor} nodes{commit{${COMMIT} author{user{login}}}}}}`, first, last);
  const squashed = new Set();
  for (const pr of prs) {
    const m = pr.mergeCommit;
    if (!pr.merged || !m || m.parents.totalCount !== 1) continue;
    const rest = pr.commits.pageInfo.hasNextPage
      ? await pages(async (after) => (await ask(`query($id:ID!,$after:String){node(id:$id){... on PullRequest{commits(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{commit{${COMMIT} author{user{login}}}}}}}}`, { id: pr.id, after: after ?? pr.commits.pageInfo.endCursor })).node?.commits)
      : [];
    const own = [...pr.commits.nodes, ...rest].map((n) => n.commit);
    // a rebase merge repeats one of the originals exactly, and dedupe() already handles that
    if (own.some((c) => c.oid === m.oid || (c.messageHeadline === m.messageHeadline && Date.parse(c.authoredDate) === Date.parse(m.authoredDate)))) continue;
    const mine = own.filter((c) => c.author?.user?.login === login);
    if (!mine.length) continue;
    squashed.add(m.oid);
    for (const c of mine) commits.push({ sha: c.oid, at: c.authoredDate, headline: c.messageHeadline, isPrivate: pr.repository.isPrivate, onDefault: false });
  }
  const issues = await search(ask, `is:issue author:${login}`, '... on Issue{createdAt}', first, last);
  const reviewed = await search(ask, `is:pr reviewed-by:${login} -author:${login}`, `... on PullRequest{reviews(first:100,author:"${login}"){nodes{submittedAt}}}`, first, last);

  const unique = dedupe(commits, squashed);
  const data = aggregate({
    commits: unique.commits,
    pullRequests: prs.map((p) => p.createdAt),
    issues: issues.map((i) => i.createdAt),
    reviews: reviewed.flatMap((p) => p.reviews.nodes.map((r) => r.submittedAt).filter(Boolean)),
  }, now);
  const since = data.days[0].date;
  return {
    version: 1,
    login,
    timezone: 'Asia/Dhaka',
    utcOffsetMinutes: OFFSET_MINUTES,
    ...data,
    audit: {
      ...unique.audit,
      uniqueCommits: unique.commits.length,
      branchOnlyCommits: unique.commits.filter((c) => !c.onDefault && dayOf(c.at) >= since).length,
      repositoriesScanned: repos.length,
      blockedByOrganisation: stats.blocked,
    },
  };
}
