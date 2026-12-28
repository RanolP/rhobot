// The tools between the shared memory and a store outside it: a GitHub repository of its own, notes and issues on GitHub, the
// user's YouTube playlists.
import { z } from "zod";
import type { GithubReads } from "../../github/reads.ts";
import type * as Issues from "../../github/issues.ts";
import type * as Outbound from "../../guard/outbound.ts";
import type * as Import from "../../memory/import.ts";
import type { MemoryConcept, OkfMemory } from "../../memory/okf.ts";
import type { MemoryRepos } from "../../memory/repos.ts";
import type * as Music from "../../music/playlist.ts";
import type { AgentTools } from "../../threads/agent-thread.ts";
import { def, STR, type NeutralTool } from "../../threads/tool-def.ts";

/** owner/name of what the agent wrote (src/github/reads.ts). */
type RepoOf = (repo: string) => string;
/** Throws on text no memory note may hold (src/threads/memory-text.ts), loaded when a tool runs. */
type MemoryText = () => Promise<{ assertMemoryText(tool: string, path: string, concept: MemoryConcept, body: string): void }>;

type IssueDeps = {
  ask: AgentTools["requestDecision"];
  memory: Pick<OkfMemory, "read">;
  threadId: string;
  issues: Pick<Issues.GithubIssues, "stage">;
  load(): Promise<Pick<typeof Issues, "ISSUE_CHOICES" | "isRewrite" | "parseIssues">>;
  guard: Pick<typeof Outbound, "currentPrivateTerms" | "outboundOffenders" | "outboundRefusal">;
  repoOf: RepoOf;
};

/** Issues drafted in a memory note, filed on the user's approval (src/github/issues.ts). */
export function githubIssuesTool({ ask, memory, threadId, issues, load, guard, repoOf }: IssueDeps): NeutralTool {
  return def(
    "github_issues",
    "File GitHub issues drafted in a memory note, or rewrite ones that exist: asks the user first (a decision with the repo and every title); on approval rhobot files them, exactly as the note read when you called this, and a github.issues_filed event (ok, created: [{key, title, url, rewritten?}], error?, notCreated?) arrives. note: its path or uuid. In the note each issue starts with a heading `# KEY. title` (KEY: capital letters, e.g. A, for a new issue; `# #68. title` replaces the title and body of issue 68) and its body runs to the next such heading, so bodies use ## and below; #KEY in a body becomes that issue's number; text before the first heading is not filed. Follow the repository's language and issue style, and give the user the note's link so they read the bodies before answering. This question is the approval: do not ask another one first.",
    { repo: STR, note: STR },
    async ({ repo, note }) => {
      const { ISSUE_CHOICES, isRewrite, parseIssues } = await load();
      const drafts = parseIssues(memory.read(note));
      const offenders = guard.outboundOffenders("code_ship", drafts);
      if (offenders.length > 0) throw new Error(guard.outboundRefusal("github_issues", offenders));
      const text = JSON.stringify(drafts).toLowerCase();
      const work = guard.currentPrivateTerms().filter((t) => text.includes(t.toLowerCase()));
      const warning = work.length === 0 ? "" : `\n⚠️ 업무 단어가 들어 있어: ${work.join(", ")}`;
      const rewrites = drafts.filter(isRewrite).length;
      const fresh = drafts.length - rewrites;
      const what = [fresh > 0 ? `이슈 ${fresh}개를 새로 등록` : "", rewrites > 0 ? `있는 이슈 ${rewrites}개의 제목과 본문을 초안으로 교체` : ""].filter((t) => t !== "").join("하고 ");
      const { id } = ask(`${repoOf(repo)}에 ${what}할까?\n${drafts.map((d) => `${d.key}. ${d.title}`).join("\n")}${warning}`, [...ISSUE_CHOICES]);
      issues.stage(id, { threadId, repo: repoOf(repo), issues: drafts });
      return { requestId: id };
    },
  );
}

/** One memory folder kept as its own private GitHub repository (src/memory/repos.ts). */
export function memoryRepoTool(repos: Pick<MemoryRepos, "create" | "link" | "status" | "pull" | "unlink" | "push">, memory: Pick<OkfMemory, "current">): NeutralTool {
  return def(
    "memory_repo",
    "Keep one folder of the shared memory (prefix, e.g. personal/taste; the name it had before a move still works) as its own GitHub repository, so that part (e.g. a taste library) lives and is shared on its own while search and memory_write still see it. action link: create repo (owner/name) as private when it does not exist and clone it into the memory folder prefix (must be absent or empty; move notes in after with memory_write). action status: uncommitted changes and unpushed commits. action pull: bring in commits made to the repository elsewhere (e.g. a shipped code task), rebasing local commits and keeping uncommitted notes. action push: commit every change under prefix with message and push. Push publishes to GitHub: call it only after the user approved that push (request_decision listing what changes), or under a standing approval the user gave for that repository. action unlink: the folder becomes ordinary memory again (files stay, GitHub untouched; refused unless GitHub has every commit of the clone). Only for a folder linked by mistake, or when the user asked to stop keeping it as a repository. action create: only a new private repository with a README, no memory folder (give repo, no prefix): use this, not link, for a code project, after the user agreed to create it.",
    { action: z.enum(["link", "status", "pull", "push", "unlink", "create"]), prefix: STR.optional(), repo: STR.optional(), message: STR.optional() },
    ({ action, prefix: asked, repo, message }) => {
      if (action === "create") {
        if (repo === undefined) throw new Error("create needs repo (owner/name)");
        if (asked !== undefined) throw new Error("create links no memory folder: leave prefix out, or use link to keep a memory folder in the repository");
        return repos.create(repo);
      }
      if (asked === undefined) throw new Error(`${action} needs prefix`);
      const prefix = memory.current(`${asked}/index.md`).slice(0, -"/index.md".length);
      if (action === "link") {
        if (repo === undefined) throw new Error("link needs repo (owner/name)");
        return repos.link(prefix, repo);
      }
      if (action === "status") return repos.status(prefix);
      if (action === "pull") return repos.pull(prefix);
      if (action === "unlink") return repos.unlink(prefix);
      if (message === undefined) throw new Error("push needs message");
      return repos.push(prefix, message);
    },
  );
}

type PlaylistDeps = {
  memory: OkfMemory;
  playlists: Music.Playlists;
  load(): Promise<Pick<typeof Music, "createMix" | "emptyPlaylist" | "importPlaylist" | "line">>;
  memoryText: MemoryText;
  /** Marks text as a web page's. */
  fence(text: string): Promise<string>;
};

/** The user's YouTube playlists and the music library (src/music). Titles are strangers' text, so they come fenced. */
export function youtubePlaylistTool({ memory, playlists, load, memoryText, fence }: PlaylistDeps): NeutralTool {
  const LIST = z.string().regex(/^[\w-]{10,}$/, "a playlist id, the list= part of its address");
  const fenced = async (note: unknown, rows: string[], max = 100) => `${JSON.stringify(note)}\n${await fence([...rows.slice(0, max), ...(rows.length > max ? [`… ${rows.length - max} more`] : [])].join("\n"))}`;
  const need = <T>(value: T | undefined, what: string): T => {
    if (value === undefined) throw new Error(`give ${what}`);
    return value;
  };
  return def(
    "youtube_playlist",
    "The user's YouTube playlists (through their ego lite login) and the music library (memory personal/taste/music). list: the playlist's id. action read: its songs, offset and limit (100) to page through, with the count of unavailable (private or deleted) ones. import: every playable song becomes a note with state active (a seeded note there is raised to active), after the playlist's lines are copied to a backup in the library; skip: video ids to leave out (not music). empty: takes up to limit (default 5) lines off the playlist, only of songs whose note and backup are on disk, and reads the playlist again to see that just those are gone; try a few before the rest, and only on a playlist the user said to empty. create: a new private playlist named title from songs of the library (paths of their notes, or video ids), in that order; returns its address. A playlist of thousands takes about half a minute to read, and empty reads it twice.",
    { action: z.enum(["read", "import", "empty", "create"]), list: LIST.optional(), limit: z.number().int().min(1).max(1500).optional(), offset: z.number().int().min(0).optional(), skip: z.array(STR).optional(), title: STR.optional(), songs: z.array(STR).min(1).max(500).optional() },
    async ({ action, list, limit, offset = 0, skip = [], title, songs }) => {
      const { createMix, emptyPlaylist, importPlaylist, line: songLine } = await load();
      if (action === "create") {
        const { rows, ...made } = await createMix(memory, playlists, need(title, "title"), need(songs, "songs"));
        return fenced({ ...made, songs: rows.length }, rows.map(songLine), 500);
      }
      const from = need(list, "list");
      if (action === "read") {
        const rows = await playlists.read(from);
        const playable = rows.filter((r) => r.playable);
        const count = limit ?? 100;
        return fenced({ rows: rows.length, unavailable: rows.length - playable.length }, playable.slice(offset, offset + count).map(songLine), count);
      }
      if (action === "import") {
        const { assertMemoryText } = await memoryText();
        const { added, refused, ...done } = await importPlaylist(memory, playlists, from, new Set(skip), (path, concept, body) => assertMemoryText("youtube_playlist", path, concept, body));
        return fenced({ ...done, added: added.length, refused: refused.length }, [...refused.map((r) => `refused: ${r}`), ...added.map(songLine)]);
      }
      const { removed, lostOthers, ...done } = await emptyPlaylist(memory, playlists, from, limit ?? 5);
      return fenced({ ...done, removed: removed.length, lostOthers: lostOthers.length }, [...lostOthers.map((r) => `also gone, not asked: ${songLine(r)}`), ...removed.map(songLine)], 20);
    },
  );
}

type ImportDeps = {
  memory: OkfMemory;
  github: Pick<GithubReads, "file" | "paths">;
  load(): Promise<Pick<typeof Import, "importRepository">>;
  memoryText: MemoryText;
  repoOf: RepoOf;
};

/** Notes of a GitHub repository copied into the memory word for word (src/memory/import.ts). */
export function memoryImportTool({ memory, github, load, memoryText, repoOf }: ImportDeps): NeutralTool {
  return def(
    "memory_import",
    "Copy markdown notes of a GitHub repository the user owns (their other knowledge base) into the shared memory word for word, without you retyping them: use it to move notes in bulk. files: {from: path in the repository, to: memory path}, both .md files or both folders ending in / (every note under the folder keeps its place in it; its index.md and other files are left out and returned as skipped; a note also named on its own goes where that entry says); root: the folder its [[wikilinks]] are relative to (e.g. memory/wiki). Title and tags come from each note's frontmatter, source names the repository file, and wikilinks to notes imported now or before become memory paths. All or nothing when a target exists or a file cannot be read. Returns imported, unresolved (links left as written; a later import that brings their note points them at it), relinked (earlier notes whose links that changed) and skipped. The repository must have been read before (github_read).",
    { repo: STR, root: z.string().optional(), type: STR.optional(), files: z.array(z.object({ from: STR, to: STR })).min(1).max(200) },
    async ({ repo, root, type, files }) => {
      const [{ importRepository }, { assertMemoryText }] = await Promise.all([load(), memoryText()]);
      const done = await importRepository(memory, github, (path, concept, body) => assertMemoryText("memory_import", path, concept, body), { repo: repoOf(repo), root: root ?? "", type: type ?? "wiki", files });
      return JSON.stringify(done);
    },
  );
}
