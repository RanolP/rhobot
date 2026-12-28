// The tools of code tasks (src/code): coding agents on the user's repositories, and what each step asks the user first.
import { z } from "zod";
import type * as Status from "../../code/code-status.ts";
import type { CodeTask } from "../../code/code-tasks.ts";
import type { DevServers } from "../../code/dev-server.ts";
import type * as Network from "../../code/network.ts";
import type * as Grants from "../../github/grants.ts";
import type { AgentTools } from "../../threads/agent-thread.ts";
import { def, STR, type NeutralTool } from "../../threads/tool-def.ts";

export type CodeHost = {
  start(threadId: string, input: { repo: string; title: string; instructions: string; base?: string; goal?: string; check?: string; investigate?: boolean; sources?: string[] }): Promise<unknown>;
  send(id: string, text: string): unknown;
  stop(id: string): boolean;
  list(threadId?: string): Omit<CodeTask, "dir">[];
  /** Stages a PR of a finished task under an approval question (ask returns its request id); the user's answer pushes it (code.shipped). */
  stageShip(input: { id: string; title: string; body: string; draft: boolean }, ask: (question: string) => string): Promise<unknown>;
  /** Stages removal of finished tasks' worktrees under an approval question; the user's answer removes them. */
  stageCleanup(input: { ids?: string[]; olderThanDays?: number }, ask: (question: string) => string): unknown;
  /** A read-only reviewer on a task's worktree (id) or a pull request (repo, pr); code.done with kind review follows. */
  review(threadId: string, input: { id?: string; repo?: string; pr?: number; focus?: string }): Promise<unknown>;
  verify(threadId: string, input: { id: string; focus?: string }): Promise<unknown>;
  /** Per-repo permission to clone and change a repo locally, asked once per repo (apart from the read grant). */
  grants: Pick<Grants.GithubGrants, "allowed" | "pendingFor" | "stage">;
  /** Per-repo extra sandbox domains; widening is staged under the user's approval. */
  network?: RepoNetwork;
  /** Dev servers of tasks' worktrees, shown in the panel (src/code/dev-server.ts). */
  dev?: Pick<DevServers, "serve" | "stop" | "list">;
};

type RepoNetwork = Pick<Network.RepoNetwork, "domains" | "list" | "missing" | "remove" | "stage">;
type Asks = Pick<AgentTools, "requestDecision">;
/** The answers each question offers (the first one allows), the domains that stand for this Mac, and how tasks are listed. */
type Words = Pick<typeof Grants, "GRANT_CHOICES"> & Pick<typeof Network, "FILE_WATCH" | "LOCALHOST" | "NETWORK_CHOICES"> & Pick<typeof Status, "CLEANUP_CHOICES" | "codeStatus" | "SHIP_CHOICES">;

const grantQuestion = (repo: string) => `rhobot이 ${repo}를 이 맥에 clone해서, 작업마다 따로 만든 브랜치에서 코드를 고치고 커밋해도 될까? (명령은 샌드박스에서만 돌고, push·PR은 따로 물어볼게)`;

/** Code tasks (src/code/code-tasks.ts): Amp-style coding agents on the user's repos, local and sandboxed; each repo asks the user once. */
export function codeTools(tools: Asks, code: CodeHost, threadId: string, words: Words): NeutralTool[] {
  const { CLEANUP_CHOICES, codeStatus, GRANT_CHOICES, SHIP_CHOICES } = words;
  return [
    def(
      "code_task",
      "Start a coding agent on a GitHub repository (owner/name) on this machine, in the background: rhobot clones the repo (once), makes a fresh worktree on a new branch rhobot/code/<id> from origin/<base> (default branch when absent), and a Claude Code agent with file tools and a sandboxed shell (writes only in its worktree; network only to package registries, GitHub and the repo's code_network domains) does the instructions, runs tests and commits. Nothing is pushed. It has no rhobot tools or memory: instructions must be self-contained (goal, context, constraints, how to verify). Returns {id, branch, base} at once; a code.done event (id, title, repo, ok, text, branch, commits, diffstat, dirty, costUsd) arrives in this thread when it ends. Each repo needs the user's one-time permission (the first call asks). A deploy of rhobot restarts it and interrupts running tasks (code_send resumes them). goal: a checkable done-condition (e.g. \"pnpm test passes and the header no longer overlaps on mobile\"); then a judge reads each report and, while it is not met, the task goes on by itself for up to 3 more rounds before code.done (whose goal field says met, reason, rounds). check: one command line that proves it (e.g. \"pnpm test -- header\"): the agent runs it in its sandbox and rhobot reads the exit code itself, so the task is not met until it exited 0 on the final files, whatever the report claims (code.done's check field says passed). Give it whenever such a command exists; it must finish within 10 minutes, and goal keeps what no command can show. investigate: true for a question about the code instead of a change (why does X happen, where is Y handled, how does this repo or a dependency do Z): the agent only reads (no edits) and code.done (kind investigate) carries the answer with file:line evidence. sources: other repos (owner/name) the task must read, e.g. the origin of a migration: the sandbox cannot clone private repos or read outside its worktree, so each is checked out read-only inside the worktree (git-ignored) and its path is given to the agent; each needs the same one-time permission.",
      { repo: STR, title: STR, instructions: STR, base: STR.optional(), goal: STR.optional(), check: STR.optional(), investigate: z.boolean().optional(), sources: z.array(STR).optional() },
      async ({ repo, title, instructions, base, goal, check, investigate, sources }) => {
        // A source repo is cloned to this machine too, so it needs the same one-time permission as the repo itself.
        for (const r of [repo, ...(sources ?? [])]) {
          if (code.grants.allowed(r)) continue;
          let id = code.grants.pendingFor(r);
          if (id === undefined) {
            id = tools.requestDecision(grantQuestion(r), [...GRANT_CHOICES]).id;
            code.grants.stage(id, r);
          }
          throw new Error(`${r} is not allowed for code tasks yet: the user was asked (request ${id}). End the turn; retry after the user.decision with that requestId says "${GRANT_CHOICES[0]}".`);
        }
        return code.start(threadId, { repo, title, instructions, ...(base === undefined ? {} : { base }), ...(goal === undefined ? {} : { goal }), ...(check === undefined ? {} : { check }), ...(investigate === true ? { investigate } : {}), ...(sources === undefined || sources.length === 0 ? {} : { sources }) });
      },
    ),
    def("code_send", "More instructions for a code task: a running one gets them after its next tool call (steer), or, if it finishes first, resumes with them before its code.done; a finished, blocked (answer its question), failed or interrupted one resumes its session with them in the same worktree, and a new code.done follows.", { id: STR, text: STR }, ({ id, text }) => code.send(id, text)),
    def(
      "code_ship",
      "Open a pull request from a finished code task: asks the user first (a decision with the repo, branch, commit count and title); only when they approve does rhobot push the branch and run gh pr create, and a code.shipped event (id, ok, url or error) arrives. Write title and body like a good PR (what, why, how verified, open points); draft for work that needs review before it counts. direct: true for a repo whose workflow is committing straight to its base branch (the user works alone there and opens no PRs): on approval the commits are pushed onto the base as a fast-forward instead (refused if the remote base moved: code_send a rebase first), no PR, and code.shipped carries the commit url. Refused while the task runs, has uncommitted changes or has no commits.",
      { id: STR, title: STR, body: STR, draft: z.boolean().optional(), direct: z.boolean().optional() },
      ({ id, title, body, draft, direct }) => code.stageShip({ id, title, body, draft: draft === true, ...(direct === true ? { direct } : {}) },(question) => tools.requestDecision(question, [...SHIP_CHOICES]).id),
    ),
    def(
      "code_review",
      "A read-only reviewer agent (like Amp's oracle): give id to review a finished code task's change in its worktree, or repo (owner/name) and pr (number) to review a pull request at its head. It reads the code around the diff, may run read-only checks in the sandbox, and never edits. Returns {id} at once; a code.done event with kind review brings the verdict and findings (file:line, why, fix). focus narrows what to look at. A PR's repo needs the same one-time permission as code_task. verify: true with id of a finished review instead starts a verifier (choco-pi's) that only tries to reproduce that review's findings at the exact commit it read, fixing nothing; code.done with kind verify gives each item reproduced, not_reproduced (never a refutation) or not_attempted. Use it before fixing a finding you doubt.",
      { id: STR.optional(), repo: STR.optional(), pr: z.number().int().positive().optional(), focus: STR.optional(), verify: z.boolean().optional() },
      async ({ id, repo, pr, focus, verify }) => {
        if (verify === true) {
          if (id === undefined) throw new Error("verify needs id: the code_review task whose findings to reproduce");
          return code.verify(threadId, { id, ...(focus === undefined ? {} : { focus }) });
        }
        if (id === undefined && repo !== undefined && !code.grants.allowed(repo)) {
          let req = code.grants.pendingFor(repo);
          if (req === undefined) {
            req = tools.requestDecision(grantQuestion(repo), [...GRANT_CHOICES]).id;
            code.grants.stage(req, repo);
          }
          throw new Error(`${repo} is not allowed for code tasks yet: the user was asked (request ${req}). End the turn; retry after the user.decision with that requestId says "${GRANT_CHOICES[0]}".`);
        }
        return code.review(threadId, { ...(id === undefined ? {} : { id }), ...(repo === undefined ? {} : { repo }), ...(pr === undefined ? {} : { pr }), ...(focus === undefined ? {} : { focus }) });
      },
    ),
    def("code_cleanup", "Free disk from finished code tasks: asks the user first (a decision listing them); on approval their worktrees go, and so do the local branches of tasks never shipped. ids: those tasks; absent: every finished task that shipped or ended more than older_than_days (default 7) ago. Running tasks are never touched.", { ids: z.array(STR).optional(), older_than_days: z.number().positive().optional() }, ({ ids, older_than_days }) =>
      code.stageCleanup({ ...(ids === undefined ? {} : { ids }), ...(older_than_days === undefined ? {} : { olderThanDays: older_than_days }) }, (question) => tools.requestDecision(question, [...CLEANUP_CHOICES]).id)),
    ...(code.network === undefined ? [] : [codeNetworkTool(tools, code.network, words)]),
    ...(code.dev === undefined ? [] : [codeServeTool(code.dev, threadId)]),
    def("code_stop", "Stop a running code task; its worktree, branch and commits stay (code_send continues it).", { id: STR }, ({ id }) => ({ stopped: code.stop(id) })),
    def("code_status", "Code tasks: this thread's (or with all, every thread's), each with state (running, done, blocked: waits for a human answer, failed, interrupted), repo, branch, base and cost, and the last tool calls of a running one. Newest first; of the done ones only the latest, olderDone counts the rest. id: that task in full, with its goal, the judge's last reason and a review's report.", { all: z.boolean().optional(), id: STR.optional() }, ({ all, id }) => codeStatus(code.list(all === true || id !== undefined ? undefined : threadId), id)),
  ];
}

/** code_serve: a dev server of a task's worktree, kept running for the user to work in from the panel. */
function codeServeTool(dev: Pick<DevServers, "serve" | "stop" | "list">, threadId: string): NeutralTool {
  return def(
    "code_serve",
    "Run a dev server in a code task's worktree and keep it up, so the user works in its real page inside the web panel (a process the coding agent starts ends with its run). id: the task; command: a shell line run at the worktree's root that serves on 127.0.0.1:port and stays in the foreground; build beforehand with code_send, since it has no network but localhost. Waits until the port answers and returns site, the page's path in the panel: put it on screen with show_ui, a surface with metadata.window whose root is {component: 'Site', src: site}. It is the page itself, sharp and clickable, and what the user saves there lands in the worktree: those files are the user's, so do not reset them. It comes back after a restart of rhobot. One server per task: serving again replaces it. stop: true with id ends it. No id: the servers there are, with their last output. Pages using WebSocket or ES module imports from the root do not work through it. The user may have the panel open through a tunnel with a login in front: there only the page's fetch, EventSource and FontFace get through, not XMLHttpRequest or files its HTML and CSS name, and a try on loopback does not show it.",
    { id: STR.optional(), command: STR.optional(), port: z.number().int().min(1024).max(65535).optional(), stop: z.boolean().optional() },
    async ({ id, command, port, stop }) => {
      if (id === undefined) return dev.list();
      if (stop === true) return { stopped: await dev.stop(id) };
      if (command === undefined || port === undefined) throw new Error("give command and port (or stop: true)");
      return dev.serve(threadId, { id, command, port });
    },
  );
}

const networkQuestion = (repo: string, domains: string[], { FILE_WATCH, LOCALHOST }: Words) => {
  const hosts = domains.filter((d) => d !== LOCALHOST && d !== FILE_WATCH);
  const local = domains.includes(LOCALHOST);
  const watch = domains.includes(FILE_WATCH);
  return [
    ...(hosts.length > 0 ? [`${repo} 코드 작업 샌드박스가 ${hosts.join(", ")}에도 접속하게 열어 둘까? (기본 레지스트리·GitHub 외에 이 레포 작업에만 적용돼)`] : []),
    ...(local ? [`${repo} 코드 작업이 이 맥에서 로컬 포트를 열게 할까? 개발 서버와 소켓 테스트를 돌릴 수 있게 돼. 대신 그 작업은 이 맥에서 도는 다른 로컬 서버(개발 DB 등)에도 접속할 수 있고, 작업이 모든 주소로 연 포트는 같은 네트워크에서도 닿을 수 있어. 이 레포 작업에만 적용돼.`] : []),
    ...(watch ? [`${repo} 코드 작업이 파일이 바뀌는 걸 지켜보게 할까? 저장하면 다시 그리는 개발 서버와 그 테스트를 돌릴 수 있게 돼. 대신 그 작업은 이 맥의 다른 폴더(읽기를 막은 폴더도)에서 바뀌는 파일의 경로와 이름까지 볼 수 있어. 내용은 여전히 못 읽어. 이 레포 작업에만 적용돼.`] : []),
  ].join("\n");
};

/** code_network: the per-repo extra domains; adding asks the user, removing applies at once. */
function codeNetworkTool(tools: Asks, network: RepoNetwork, words: Words): NeutralTool {
  const { NETWORK_CHOICES } = words;
  return def(
    "code_network",
    "Extra domains a repo's code tasks may reach from the sandboxed shell, besides the defaults (package registries, GitHub): e.g. a private registry or an internal API its tests need. Without add/remove: the repo's list (or every repo's, without repo). add: asks the user first (a decision); on approval the domains apply from the next run (a code_send resumes a task with them). remove: applies at once. Domains are hosts like npm.company.com or *.company.com (subdomains); localhost instead lets the tasks open local ports (dev servers, socket tests that fail with \"Operation not permitted\") and reach this machine's other local servers; file-watch lets them watch files (dev servers and tests that fail to start an FSEvents stream, or with a stray EMFILE).",
    { repo: STR.optional(), add: z.array(STR).optional(), remove: z.array(STR).optional() },
    ({ repo, add, remove }) => {
      if (repo === undefined) return network.list();
      if (remove !== undefined && remove.length > 0) network.remove(repo, remove);
      if (add !== undefined && add.length > 0) {
        const missing = network.missing(repo, add);
        if (missing.length > 0) {
          const id = tools.requestDecision(networkQuestion(repo, missing, words), [...NETWORK_CHOICES]).id;
          network.stage(id, repo, missing);
          return { repo, domains: network.domains(repo), asked: { requestId: id, domains: missing, note: `the user was asked; they apply after the user.decision with that requestId says "${NETWORK_CHOICES[0]}"` } };
        }
      }
      return { repo, domains: network.domains(repo) };
    },
  );
}
