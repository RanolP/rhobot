/**
 * The layout of the Status page's horizontal git graph: one column per commit, the newest on the right, main on lane 0 (the
 * top). Pure, so a check can run it; git.tsx draws it.
 */

export type GraphCommit = { sha: string; parents: string[]; subject: string; author: string; at: string };
/** via: the lane the line runs along between its two ends. to is absent when the parent is older than the commits shown. */
export type GraphEdge = { from: number; to?: number; fromLane: number; toLane: number; via: number };
export type GraphLayout = { nodes: { commit: GraphCommit; col: number; lane: number }[]; edges: GraphEdge[]; lanes: number };

/** commits: newest first, children before parents (git log --topo-order). trunk: the commit whose first-parent line is lane 0. */
export function layoutGraph(commits: readonly GraphCommit[], trunk?: string): GraphLayout {
  const last = commits.length - 1;
  const column = new Map(commits.map((c, i) => [c.sha, last - i]));
  // lanes[i]: the commit lane i runs down to next; undefined when the lane is free.
  const lanes: (string | undefined)[] = trunk !== undefined && column.has(trunk) ? [trunk] : [];
  let used = 1;
  const free = () => {
    const i = lanes.indexOf(undefined);
    return i === -1 ? lanes.length : i;
  };
  const lane = new Map<string, number>();
  const links: { from: string; to: string; via: number }[] = [];
  for (const c of commits) {
    const waiting = lanes.indexOf(c.sha);
    const own = waiting === -1 ? free() : waiting;
    lane.set(c.sha, own);
    for (let i = 0; i < lanes.length; i++) if (lanes[i] === c.sha) lanes[i] = undefined;
    c.parents.forEach((parent, n) => {
      const known = n === 0 ? -1 : lanes.indexOf(parent);
      const via = n === 0 ? own : known === -1 ? free() : known;
      lanes[via] = parent;
      used = Math.max(used, via + 1);
      links.push({ from: c.sha, to: parent, via });
    });
    used = Math.max(used, own + 1);
  }
  return {
    nodes: commits.map((commit, i) => ({ commit, col: last - i, lane: lane.get(commit.sha) ?? 0 })),
    edges: links.map(({ from, to, via }) => {
      const end = column.get(to);
      return { from: column.get(from) ?? 0, fromLane: lane.get(from) ?? 0, via, toLane: lane.get(to) ?? via, ...(end === undefined ? {} : { to: end }) };
    }),
    lanes: used,
  };
}

/** Stacks each column's tags upward from level 0, a tag going one level higher while it would cover another one. widths in px. */
export function stackTags<T extends { x: number; width: number }>(tags: readonly T[], gap = 4): (T & { level: number })[] {
  const placed: (T & { level: number })[] = [];
  for (const tag of tags) {
    let level = 0;
    while (placed.some((p) => p.level === level && Math.abs(p.x - tag.x) < (p.width + tag.width) / 2 + gap)) level++;
    placed.push({ ...tag, level });
  }
  return placed;
}
