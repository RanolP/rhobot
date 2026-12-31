import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Orchestrator, quotaPool } from "./orchestrator/orchestrator.ts";
import { untilCalm } from "./orchestrator/calm.ts";
import { ResourceBroker } from "./orchestrator/resources.ts";
import { OWNER_CHAT } from "./orchestrator/chat.ts";
import { PluginDirectory } from "./plugins/loader.ts";
import { DispatchLog } from "./threads/dispatches.ts";
import { DEPLOY_CHOICES, createAgentThread, CONTINUE_EVENT, IDLE_EVENT, TASK_DONE_EVENT, type AgentTools, type IdleCompaction, type TaskControl } from "./threads/agent-thread.ts";
import { checkClaudeToken, claudeAgentSdkBackend, domainServer, sessionToolCalls } from "./threads/claude-backend.ts";
import { transcriptStamp } from "./threads/sdk-env.ts";
import { CORE_TOOLS } from "./threads/core-tools.ts";
import { sdkEnv } from "./threads/sdk-env.ts";
import { mergedSessionCalls } from "./threads/tool-calls.ts";
import { toolCatalog } from "./threads/tools.ts";
import { ownDirectory } from "./tools/mcp/index.ts";
import { readDays } from "./panel/followers.ts";
import { toolEntry } from "./panel/storybook.ts";
import { noteTree } from "./panel/note-tree.ts";
import { WEB_CHAT, createWebChat } from "./interfaces/web-chat.ts";
import { createDiscordDm, discordMainRule } from "./interfaces/discord-dm.ts";
import { createSlack, slackRule, type SlackSearchOptions } from "./interfaces/slack.ts";
import { claudeAddressed } from "./interfaces/slack-addressed.ts";
import { checkTelegramToken, createTelegramDm, telegramMainRule, telegramNewThreadRule, type FeedbackOutcome } from "./interfaces/telegram-dm.ts";
import { createTokenUsageObserver } from "./observers/token-usage.ts";
import { createBudget } from "./observers/budget.ts";
import { limitResumeAt, MAX_RESUMES, MAX_TRANSIENT_RETRIES, modelUnsupported, PLAN_WAIT, planLifted, RESUME_LEAD, resumeChain, resumeWaiting, TRANSIENT_ASIDE_MS, transientExhausted, transientRetryAt, UNSUPPORTED_MS } from "./observers/limit-resume.ts";
import { summarizeCapture } from "./observers/capture.ts";
import { parseAnswer, createConsole } from "./interfaces/console.ts";
import { readFile } from "node:fs/promises";
import { ClaudeRouter } from "./router/claude.ts";
import { claudeFront } from "./front/front.ts";
import { JevRouter } from "./router/jev.ts";
import { evaluate as evaluateRouting, labelOf, RecordingRouter, RouteLog, replay } from "./router/recording.ts";
import { backupEnv, defaultPaths, discordViaSupervisor } from "./config/paths.ts";
import { withUnquotedGitPaths } from "./git-env.ts";
import { addMcpServer, loadSettings, readDrive, readMcpServers, readPanelPublicHost, readSources } from "./config/settings.ts";
import { FeedbackClassifier, claudeBatch, jevBatch, summarizeClassified } from "./feedback/classify.ts";
import { createIntentGuard } from "./guard/intent.ts";
import { stackLog, statusBoard, type RunningTask } from "./observers/status.ts";
import { UsageLedger } from "./observers/usage-ledger.ts";
import { ToolCallLedger } from "./observers/tool-calls.ts";
import { probeQuota } from "./observers/quota-probe.ts";
import { totalmem } from "node:os";
import { dirname } from "node:path";
import { type LogQuery, recentLogs, stampOutput, tailLog } from "./observers/process-log.ts";
import { silenceWarnings } from "./observers/quiet-warnings.ts";
import { AGENDA_DUE, DRIVE_BOUNDARY, DRIVE_IDLE, DRIVE_PREPARE, DRIVE_SOURCE, DRIVE_TICK, Drive, digestKey, driveRoute, idlePayload, inQuietHours } from "./drive/drive.ts";
import { DRIVE_STRESS, Stress, type StressEntry } from "./drive/stress.ts";
import { Latency } from "./observers/latency.ts";

withUnquotedGitPaths();

const roundSlack =(value: number | undefined): number | null => (value === undefined ? null : Math.round(value));
silenceWarnings();
import { kst } from "./scheduler/scheduler.ts";
import { FILE_SOURCE, FileWatcher, fileDebounce } from "./sources/files.ts";
import { WATCH_SOURCE, Watch, rssDebounce } from "./sources/watch.ts";
import { JIRA_SOURCE, JiraWatch, jiraDebounce } from "./sources/jira.ts";
import { GITHUB_SOURCE, GithubWatch, githubDebounce, runGh } from "./sources/github.ts";
import { FASTMAIL_SOURCE, FastmailWatch, type FastmailSource } from "./sources/fastmail.ts";
import type { McpServers } from "./mcp/hub.ts";

/** New-mail events follow the Fastmail OAuth MCP server unless sources.fastmail says otherwise: one login turns on tools and events. */
function fastmailSource(configured: FastmailSource | undefined, servers: McpServers): FastmailSource | undefined {
  if (configured !== undefined) return configured;
  const server = servers["fastmail"];
  return server !== undefined && "oauth" in server && server.oauth !== undefined ? { everyMin: 2, server: "fastmail" } : undefined;
}
import { GithubReads } from "./github/reads.ts";
import { GithubIssues, ISSUE_CHOICES, ISSUES_FILED_EVENT } from "./github/issues.ts";
import { GRANT_CHOICES, GithubGrants } from "./github/grants.ts";
import { SHARED_WRITE_CHOICES, sharedWriteApprovals } from "./memory/shared-write-approvals.ts";
import { claudeRuleCritic } from "./memory/rule-critic.ts";
import { claudeSupersedeJudge } from "./memory/supersede.ts";
import { McpHub } from "./mcp/hub.ts";
import { ElicitGate } from "./mcp/elicit.ts";
import { claudeAutoMode } from "./mcp/auto-mode.ts";
import { accountSecret } from "./agents/agent-facts.ts";
import { AgentCatalog, PromptStore } from "./agents/agents.ts";
import { JiraAuth } from "./jira/auth.ts";
import { fileLinkPreviewStore } from "./panel/link-preview.ts";
import { startPanel } from "./panel/panel.ts";
import { titleOf, TOPIC_LINGER_MS, topicOf } from "./panel/thread-list.ts";
import { ReadMarks } from "./panel/read-marks.ts";
import { claudeCards, NewsCards } from "./news/cards.ts";

import { repoMentions, threadMentions } from "./panel/mentions.ts";
import { JiraLogin } from "./jira/login.ts";
import { McpLogin } from "./mcp/login.ts";
import { pasteCallback } from "./mcp/oauth.ts";
import { RELAY_SECRETS, RelayClient } from "./relay/client.ts";
import { SecretIntake } from "./relay/secrets.ts";
import { WidgetStore } from "./relay/widgets.ts";
import { ScrumStore, importScrumOnce } from "./scrum/store.ts";
import { syncAll } from "./scrum/sync.ts";
import { submittedReader } from "./scrum/submitted.ts";
import { addTodo, calendarReader, setTodoWhen, TodoNudger, userTodos } from "./todo/todos.ts";
import { REMOTE_DONE_EVENT, RemoteTasks } from "./relay/remote.ts";
import { bookmarkFlow, bookmarkStamp, bookPull, inboxBookmarks, localBookmarks, markRemoved, queueRemoval, removalDue, settleRemoval, startPull, unqueueRemoval } from "./relay/x-bookmarks-import.ts";
import { GrokBotUsage } from "./relay/grokbot-usage.ts";
import { classifyBookmarks, type ClassifyRequest } from "./relay/x-bookmarks-classify.ts";
import { claudeTranslate, isKorean, translateBookmarks } from "./relay/x-bookmarks-translate.ts";
import { claudeFeedforward } from "./panel/feedforward.ts";
import { claudeQuickReplies } from "./panel/quick-replies.ts";
import { readAnswer, X_RESULT_EVENT, XSearch } from "./relay/x-search.ts";
import { CODE_DONE_EVENT, CODE_SHIPPED_EVENT, CodeTasks, claudeCoder, claudeJudge } from "./code/code-tasks.ts";
import { CLEANUP_CHOICES, SHIP_CHOICES } from "./code/code-status.ts";
import { DevServers } from "./code/dev-server.ts";
import { relayAutoDeploy, runWrangler } from "./relay/deploy.ts";
import { NETWORK_CHOICES, RepoNetwork } from "./code/network.ts";

/** The source name of events the relay raises (mcp.login, secret.stored). */
const RELAY_SOURCE = "Relay";
import { JiraMcp } from "./jira/mcp.ts";
import { JiraReads } from "./jira/cards.ts";
import { JiraFlow } from "./jira/flow.ts";
import { JiraEdit } from "./jira/edit.ts";
import { OkfMemory } from "./memory/okf.ts";
import { projects } from "./memory/projects.ts";
import { Transcript } from "./memory/transcript.ts";
import { codexBackend, routedBackend } from "./threads/codex-backend.ts";
import { geminiAppAuth } from "./threads/gemini-app-auth.ts";
import { geminiAppBackend } from "./threads/gemini-app-backend.ts";
import { existsSync, readdirSync, readFileSync, renameSync, watch, writeFileSync } from "node:fs";
import { keepIn } from "./durable/kept.ts";
import { backupDestination, startBackups } from "./backup/backup.ts";
import { Scheduler } from "./scheduler/scheduler.ts";
import { createIntake } from "./requests/intake.ts";
import { askPayload, Requests } from "./requests/requests.ts";
import { rememberGuests } from "./threads/guest.ts";
import { livePrompt, usePrompts } from "./config/prompts.ts";
import type { Router } from "./router/router.ts";
import { SECRET_NAMES, cachedKeyringGet, keyringStore, secretsFrom, ttyAsk } from "./config/secrets.ts";
import { randomBytes } from "node:crypto";
import type { Layout } from "./panel/window-list.ts";
import { bounceConflicts, coalesceQueue, settleStaleQueued } from "./supervisor/batch.ts";
import { appendOnlyFiles, areaOf, areaStreaks, changedFiles, changedLines, classifyTier, REVIEW_MAX_ROUNDS, reviewApproves, tierLine, untrustedInputs, type ReviewRound } from "./supervisor/tier.ts";
import { claudeDeployReviewer } from "./supervisor/reviewer.ts";
import { DeployReviewLog, unreviewedDeploys } from "./supervisor/review-log.ts";
import { HeldApprovals } from "./supervisor/held-approvals.ts";

/** The middle review tier's verdict when it leaves the approval to the user (payload: id, sha, safe, confidence, summary, findings). */
const DEPLOY_REVIEWED_EVENT = "deploy.reviewed";
import { deliverOutcomes, pendingLayers, pendingStacks, readDeployHistory, readDeployQueue, recordDeploy, readState, resolvePendingDeploy, restagePendingDeploy, stagePendingDeploy, type DeployQueueItem } from "./supervisor/state.ts";
import { runCommand } from "./supervisor/run.ts";
import { gitPush, gitShow, gitStatus } from "./panel/git.ts";
import { SUPERVISOR_SOURCE, deployRoute } from "./supervisor/deploy-route.ts";
import { ensureThreadWorktree, removeThreadWorktree, sweepThreadWorktrees, threadWorktree } from "./supervisor/thread-worktree.ts";
import { forkAfterWrite, forkBeforeWrite } from "./supervisor/fork-modules.ts";
import { selfCheck, checkStamp, worktreeTree, type CheckedTree } from "./supervisor/self-check.ts";
import { isAncestor } from "./supervisor/bot-git.ts";
import { layerStat } from "./supervisor/layer-stat.ts";
import { selfCommitClean } from "./supervisor/self-commit.ts";
import { selfDiscard, selfRestack } from "./supervisor/self-restack.ts";

// Under the supervisor stdout/stderr go to the release log; stamp each line so log_tail can filter by time.
// The active process also counts the failures among them (src/drive/stress.ts); a standby one does not.
let onLogLine: ((line: string) => void) | undefined;
if (typeof process.send === "function") stampOutput(undefined, (line) => onLogLine?.(line));

const root = fileURLToPath(new URL("..", import.meta.url));

const { configDir, dataDir } = defaultPaths();
const settings = await loadSettings({ configDir, defaultsDir: `${root}config` });
const secrets = secretsFrom(keyringStore(), ttyAsk());
const oauthToken = await secrets.requireValid(SECRET_NAMES.claudeToken, checkClaudeToken);
/** A router of the configured backend with the given instructions: the live one reads the prompt file, a replay may try another. */
const makeRouter = async (instructions: string) =>
  settings.router.backend === "jev"
    ? new JevRouter({ baseUrl: settings.router.baseUrl, apiKey: await secrets.require(SECRET_NAMES.routerApiKey), model: settings.router.model, instructions })
    : new ClaudeRouter({ model: settings.router.model, instructions, oauthToken });
/** The agent picker (agent.choose): router.agentModel over the Claude subscription, whatever the placement backend. */
const makeAgentRouter = (instructions: string, warm = false) => new ClaudeRouter({ model: settings.router.agentModel, instructions, oauthToken, warm });
// The live routers keep a started process parked: every user message waits on them, and the spawn was most of their time.
const makeLiveRouter = async (instructions: string) => (settings.router.backend === "jev" ? makeRouter(instructions) : new ClaudeRouter({ model: settings.router.model, instructions, oauthToken, warm: true }));
const routingPrompt = () => readFile(livePrompt(settings.prompts.routing), "utf8");
let builtRouter = { prompt: await routingPrompt(), router: await makeLiveRouter(await routingPrompt()) };
const liveRouter: Router = {
  // The prompt is read per choice, since a prompts-only deploy changes it under this process; the router is rebuilt only then.
  choose: async (request) => {
    const prompt = await routingPrompt();
    if (prompt !== builtRouter.prompt) builtRouter = { prompt, router: await makeLiveRouter(prompt) };
    return builtRouter.router.choose(request);
  },
};
// Route record and replay (src/router/recording.ts): every choice and dispatch to <data>/routes/<day>.jsonl, for route_log / route_replay.
const routeLog = new RouteLog(`${dataDir}/routes`);
const router = new RecordingRouter(liveRouter, routeLog);
// Reads the routing prompt per choice, so the picker follows prompt edits like the live router's replays do.
const agentRouter = new RecordingRouter({ choose: async (request) => makeAgentRouter(await routingPrompt(), true).choose(request) }, routeLog);
const routing = {
  records: () => routeLog.read(),
  get promptFile() {
    return livePrompt(settings.prompts.routing);
  },
  replay: async (id: string, options: { times: number; instructions?: string }) => {
    const record = routeLog.get(id);
    if (!record) throw new Error(`no route record ${id}`);
    if (record.kind !== "choose") throw new Error(`${id} is a dispatch record; replay a choose record (route_log kind=choose)`);
    // The live prompt is re-read, so an edited routing prompt is what a plain replay tests.
    const instructions = options.instructions ?? (await routingPrompt());
    const target = record.stateType === "agent.choose" ? makeAgentRouter(instructions) : await makeRouter(instructions);
    return replay(record, target, options.times, options.instructions === undefined ? "live" : "override");
  },
  /** A teacher (worker thread) labels a placement wrong; ref is the routed event's id or the choose record's id. */
  label: (by: string, input: { ref: string; expected: string; why: string }) => {
    const label = { ...labelOf(routeLog.read(), input), id: routeLog.nextId(), at: new Date().toISOString(), by };
    routeLog.append(label);
    return label;
  },
  evaluate: async (options: { instructions?: string; labels: number; regressions: number }) => {
    const target = await makeRouter(options.instructions ?? (await routingPrompt()));
    return evaluateRouting(routeLog.read(), target, options.instructions === undefined ? "live" : "override", { labels: options.labels, regressions: options.regressions });
  },
};
/** What the host remembers between events outlives a restart here, in the state database (src/durable/kept.ts). */
const keep = keepIn(dataDir);
rememberGuests(keep);
/** Telegram feedback presses reach the drive ledger through this, set once the drive exists. */
let recordFeedback: ((id: string, outcome: FeedbackOutcome) => void) | undefined;
/** The /status board, bound once the drive and the task registry exist. */
let statusText: (() => string) | undefined;
const telegram = settings.telegram.enabled
  ? createTelegramDm({
      token: await secrets.requireValid(SECRET_NAMES.telegramBotToken, (token) => checkTelegramToken(token)),
      allowedUserIds: settings.telegram.allowedUserIds,
      stateFile: `${dataDir}/telegram-dm.json`,
      keep,
      log: (message) => console.error(message),
      // Bound late: drive is built further down, and a press can only arrive after polling starts.
      onFeedback: (id, outcome) => {
        if (recordFeedback === undefined) throw new Error("drive is not up yet");
        recordFeedback(id, outcome);
      },
      status: () => statusText?.() ?? "아직 시작 중이야.",
      reviveThread: (threadId) => live.orchestrator?.reviveThread(threadId) ?? false,
    })
  : undefined;
// Discord DM: on when the discord-bot-token secret is stored (the panel's secret page); its owner is the only user.
const discordToken = await keyringStore().get("discord-bot-token");
const discord = discordToken ? createDiscordDm({ token: discordToken, keep, external: discordViaSupervisor(), log: (message) => console.error(message) }) : undefined;
// Slack: on when both slack-bot-token (xoxb-) and slack-app-token (xapp-, Socket Mode) are stored; slack-owner-id is the
// owner's member id, whose DMs are the Slack main conversation. A mention in a channel by anyone is a read-only guest question.
// slack-lounge: the bots' channel ids (comma-separated); only these hear the bot on its own (other channels are for people
// and get it only when it is mentioned). There it joins, now and then joins the chatter and rarely drops a story or a diary
// line. slack-lounge-auto "off" stops all of that, "chatter" keeps only the chatter.
const [slackBot, slackApp, slackOwner, slackLounge, slackLoungeAuto] = await Promise.all([keyringStore().get("slack-bot-token"), keyringStore().get("slack-app-token"), keyringStore().get("slack-owner-id"), keyringStore().get("slack-lounge"), keyringStore().get("slack-lounge-auto")]);
const lounge = (slackLounge ?? "").split(",").map((s) => s.trim()).filter((s) => s !== "");
const loungeMode = slackLoungeAuto?.trim();
const loungeAuto = loungeMode !== "off" && lounge.length > 0;
/** The open thread of a Slack code channel, by address; bound once the orchestrator exists. */
let slackOpenThread: (address: string) => string | undefined = () => undefined;
const slack = slackBot && slackApp ? createSlack({ openThread: (address) => slackOpenThread(address), botToken: slackBot, appToken: slackApp, ...(slackOwner ? { ownerId: slackOwner.trim() } : {}), ...(loungeAuto ? { lounge, loungeNews: loungeMode !== "chatter" } : {}), addressed: claudeAddressed({ oauthToken }), keep, secrets: keyringStore(), log: (message) => console.error(message) }) : undefined;
/** A request answered or closed without its buttons: every chat interface that showed it retires them (never throws). */
const retireRequest = (id: string, note: string): Promise<unknown> => Promise.all([telegram?.retire(id, note), discord?.retire(id, note)]);
const jiraAuth = new JiraAuth({ store: keyringStore() });
const jiraMcp = new JiraMcp({ auth: jiraAuth });
const jira = new JiraReads(jiraMcp);
// Servers' mid-call confirmations (Google Workspace): auto mode lets routine ones through; the rest wait for the user (mcp_confirm).
const elicitGate = new ElicitGate({ keep, classifier: claudeAutoMode({ oauthToken }), log: (message) => console.error(message) });
const hub = new McpHub({ secret: (name) => keyringStore().get(name), store: keyringStore(), log: (message) => console.error(message), gate: elicitGate });
await hub.configure(settings.mcpServers);
hub.start();
const plugins = new PluginDirectory(`${root}plugins`);
await plugins.start();

// The usage observer reports into whichever orchestrator activate() builds; it is inert until then.
const live: { orchestrator?: Orchestrator } = {};
// The plan's rate-limit windows as the SDK last reported them, and per session the bands its last [budget] line showed.
const budget = createBudget({ stateFile: `${dataDir}/limits.json` });
const usageObserver = createTokenUsageObserver({
  keep,
  threshold: settings.observer.usageThreshold,
  // Cache reads still count against the plan quota (about 0.1x per token), so every turn re-reads the whole context:
  // a long-lived thread's size is its quota cost per turn. Hand off well before the window fills.
  maxTokens: 120_000,
  submit: (source, input) => live.orchestrator?.submit(source, input),
  log: (message) => console.error(message),
});

/**
 * How long a handover's drain waits for running turns and dispatches to reach a suspension point (between tool calls). New
 * messages are not dispatched meanwhile, so the calls that would hold it up are waited for before it begins (untilCalm).
 */
const DRAIN_TIMEOUT_MS = 120_000;
/** What a drain and the stops after it may take of the time the supervisor gives; the rest is for untilCalm. */
const DRAIN_RESERVE_MS = 150_000;
/** How long a self-deploy approval waits for another approval in the same stack before the deploy starts (debounce). */
const DEPLOY_SETTLE_MS = 15_000;
const supervised = typeof process.send === "function";
const standby = process.argv.includes("--standby");
const send = (message: { type: "standby" } | { type: "active"; port: number; stores: true } | { type: "stored"; n: number } | { type: "drained" }) => void process.send?.(message);
/** The build of the panel's web process, told by the supervisor; undefined while none runs and this process's own pages are served. */
let webBuild: string | undefined;
const EXIT_WAIT_MS = 5_000;
let exitRequested: (() => void) | undefined;
const exitAsked = new Promise<void>((resolve) => (exitRequested = resolve));

// Everything that owns mutable state or a singleton resource lives in activate(): a standby process (--standby, under the
// supervisor) holds only what is safe twice and waits for the supervisor to hand it the baton.
const activate = async () => {
  const fileWatcher = new FileWatcher({ emit: (input) => orchestrator.submit(FILE_SOURCE, input), log: (message) => console.error(message) });
  const watcher = new Watch({ keep, stateFile: `${dataDir}/watch-state.json`, subscriptionsFile: `${dataDir}/watch-subscriptions.json`, itemLogFile: `${dataDir}/rss-items.jsonl`, emit: (input) => orchestrator.submit(WATCH_SOURCE, input), log: (message) => console.error(message) });
  const jiraWatch = new JiraWatch({ stateFile: `${dataDir}/jira-state.json`, emit: (input) => orchestrator.submit(JIRA_SOURCE, input), log: (message) => console.error(message), search: (jql, fields, max) => jira.searchRaw(jql, fields, max) });
  const githubWatch = new GithubWatch({ stateFile: `${dataDir}/github-state.json`, emit: (input) => orchestrator.submit(GITHUB_SOURCE, input), log: (message) => console.error(message) });
  const fastmailWatch = new FastmailWatch({
    stateFile: `${dataDir}/fastmail-state.json`,
    emit: (input) => orchestrator.submit(FASTMAIL_SOURCE, input),
    log: (message) => console.error(message),
    search: (server, args) => hub.callTool(`${server}__search_email`, args),
    headers: async (ids) => {
      const m = await import("./mail/unsubscribe.ts");
      const token = async () => (await import("./config/secrets.ts")).keyringStore().get(m.FASTMAIL_TOKEN_SECRET);
      if (!(await token())) return [];
      return m.unsubscribeInfo(ids, { token });
    },
  });
  // Edits of mcpServers, sources, drive and panel.publicHost apply to the next call without a restart; a broken edit is reported and the previous set stays.
  let reloadTimer: ReturnType<typeof setTimeout> | undefined;
  const settingsWatcher = watch(configDir, (_event, name) => {
    if (name !== "settings.json") return;
    clearTimeout(reloadTimer);
    const failed = (what: string) => (error: unknown) => console.error(`${what} not reloaded: ${error instanceof Error ? error.message : String(error)}`);
    reloadTimer = setTimeout(() => {
      readMcpServers(configDir).then((servers) => hub.configure(servers), failed("mcpServers"));
      Promise.all([readSources(configDir), readMcpServers(configDir)]).then(([sources, servers]) => { fileWatcher.configure(sources.files); watcher.configure(sources.watch); jiraWatch.configure(sources.jira); githubWatch.configure(sources.github); fastmailWatch.configure(fastmailSource(sources.fastmail, servers)); }, failed("sources"));
      readDrive(configDir).then((config) => drive.configure(config), failed("drive"));
      readPanelPublicHost(configDir).then((host) => { if (host === undefined) delete settings.panel.publicHost; else settings.panel.publicHost = host; }, failed("panel.publicHost"));
    }, 200);
  });
  const requests = new Requests(`${dataDir}/requests.jsonl`);
  // A schedule with a skill carries the skill's procedure as it stands at the fire (read then, so later skill_patch edits apply).
  const scheduleSkill = (name: string | undefined): { skill?: string; procedure?: string; skillError?: string } => {
    if (name === undefined) return {};
    try {
      return { skill: name, procedure: memory.skillRead(name) };
    } catch (error) {
      return { skill: name, skillError: error instanceof Error ? error.message : String(error) };
    }
  };
  // drive-events (the per-event drive procedure) first, then the event's own skill, as one procedure.
  const driveSkills = (extra?: string): { skill?: string; procedure?: string; skillError?: string } => {
    const parts = ["drive-events", ...(extra === undefined ? [] : [extra])].map(scheduleSkill);
    const procedures = parts.flatMap((part) => (part.procedure === undefined ? [] : [part.procedure]));
    const errors = parts.flatMap((part) => (part.skillError === undefined ? [] : [`${part.skill}: ${part.skillError}`]));
    return {
      skill: parts.map((part) => part.skill).join(" + "),
      ...(procedures.length === 0 ? {} : { procedure: procedures.join("\n\n") }),
      ...(errors.length === 0 ? {} : { skillError: errors.join("; ") }),
    };
  };
  const scheduler = new Scheduler({
    file: `${dataDir}/schedules.jsonl`,
    fire: (s, cause) =>
      orchestrator.submit("Scheduler", {
        type: "schedule.fired",
        // A recurring run carries its earlier runs and their reported outcomes, so the turn can tell a first failure from a pattern.
        payload: { scheduleId: s.id, threadId: s.threadId, text: s.text, ...(s.cron === undefined ? {} : { cron: s.cron, previousRuns: scheduler.history(s.id) }), ...(cause === undefined ? {} : { cause }), ...scheduleSkill(s.skill) },
        // An open scheduling thread gets the event directly; otherwise the router places it.
        ...(orchestrator.threads.has(s.threadId) ? { threadId: s.threadId } : {}),
      }),
  });
  // Initiative: agenda items that fall due go back to their thread; the musing tick (and an item whose thread closed) opens a new
  // thread at the user's interface (driveRoute below). A tick is skipped while the 5-hour quota is at 75% or more.
  const drive = new Drive({
    file: `${dataDir}/drive.jsonl`,
    config: settings.drive,
    due: (item) =>
      orchestrator.submit(DRIVE_SOURCE, {
        type: AGENDA_DUE,
        payload: { agendaId: item.id, threadId: item.threadId, drive: item.drive, what: item.what, why: item.why, createdAt: kst(item.createdAt), ...(item.expires === undefined ? {} : { expires: kst(item.expires) }) },
        ...(orchestrator.threads.has(item.threadId) ? { threadId: item.threadId } : {}),
      }),
    // The drive procedures (drive-events, dreaming) ride on the event instead of sitting in every session's system prompt.
    // triage: one open agenda item drawn at random, judged DEFER | WORK_NOW | DROP by the tick (drive-events skill).
    // juiceShifted: model×effort groups whose reasoning budget per call moved by a third or more (usage ledger); the tick weighs it as a risk for the user.
    tick: (digest) => {
      const triage = drive.triagePick();
      let juiceShifted: Record<string, unknown> = {};
      try {
        juiceShifted = usageLedger.shiftedJuice();
      } catch (error) {
        console.error(`drive tick: juice read failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      orchestrator.submit(DRIVE_SOURCE, { type: DRIVE_TICK, payload: { ...digest, ...(triage === undefined ? {} : { triage }), ...(Object.keys(juiceShifted).length === 0 ? {} : { juiceShifted }), ...driveSkills() } });
    },
    prepare: (digest) => orchestrator.submit(DRIVE_SOURCE, { type: DRIVE_PREPARE, payload: { ...digest, ...driveSkills("dreaming") } }),
    boundary: (input) => orchestrator.submit(DRIVE_SOURCE, { type: DRIVE_BOUNDARY, payload: { ...input, ...driveSkills() } }),
    mayTick: () => (budget.percent("five_hour") ?? 0) < 75,
    // Idle thinking: whenever nothing runs and quota would go unused at this pace, one more piece of self-directed work.
    // A reused idle thread gets the procedure and digest again only when they changed (idlePayload).
    idle: ({ digest, quiet }) => {
      const skill = driveSkills("quota-leftover-experiments");
      const reuse = idleThread();
      const last = idleSeen.get("last");
      const seen = reuse !== undefined && last?.threadId === reuse ? last : undefined;
      idlePending = { ...(skill.procedure === undefined ? {} : { procedure: skill.procedure }), digestKey: digestKey(digest) };
      orchestrator.submit(DRIVE_SOURCE, { type: DRIVE_IDLE, payload: idlePayload({ quiet, slack: { sevenDay: roundSlack(budget.slack("seven_day", 7 * 86_400_000)), fiveHour: roundSlack(budget.slack("five_hour", 5 * 3_600_000)) } }, skill, digest, seen) });
    },
    busy: () => orchestrator.busyThreads().size > 0,
    mayIdle: () => {
      const five = budget.percent("five_hour") ?? 0;
      if (five >= 75) return false;
      const week = budget.slack("seven_day", 7 * 86_400_000);
      const fiveSlack = budget.slack("five_hour", 5 * 3_600_000);
      // A week behind pace, or a 5h window ending within the hour (slack above 80 points) with half of it left.
      return (week !== undefined && week >= 5) || (fiveSlack !== undefined && fiveSlack >= 80 && five < 50);
    },
  });
  // Failures nobody was told of build up here until they wake a turn that looks into them. It waits out quiet hours: what it
  // finds ends in a deploy the user approves.
  const stress = new Stress({
    kept: keep<StressEntry>("stress", 300),
    wakes: keep<number[]>("stress-wakes"),
    may: () => drive.config.enabled && !inQuietHours(drive.config.quietHours, Date.now()) && (budget.percent("five_hour") ?? 0) < 75,
    wake: (wake) => orchestrator.submit(DRIVE_SOURCE, { type: DRIVE_STRESS, payload: { ...wake, ...driveSkills() } }),
  });
  const latency = new Latency({ slow: (kind, text) => stress.slow(kind, text) });
  recordFeedback = (id, outcome) => { drive.feedback({ id, outcome, threadId: "" }); };
  const driveOrigin = () =>
    telegram && settings.telegram.allowedUserIds[0] !== undefined
      ? { interface: telegram.iface.name, address: settings.telegram.allowedUserIds[0] }
      : { interface: WEB_CHAT, address: `drive-${Date.now().toString(36)}` };
  const webChat = createWebChat();
  // 4.5 minutes: under the 5-minute prompt cache lifetime (assumed, not measured), so the compaction reads a warm cache.
  // A wake for a thread closed meanwhile is dropped rather than routed as a new conversation.
  // A fresh session already starts near 55k (system prompt and tools), which compaction cannot shrink: compacting pays
  // only when the conversation itself grew past that base by growTokens (and the whole is at least minTokens). At 100k
  // or more the session hands itself off instead (memory first, then a handoff document); the transcript keeps every
  // verbatim detail for recall.
  const IDLE_COMPACTION: IdleCompaction = { afterMs: 270_000, minTokens: 60_000, growTokens: 30_000, handoffTokens: 100_000, wake: (threadId, mode) => { if (orchestrator.threads.has(threadId)) orchestrator.submit("IdleCompactor", { type: IDLE_EVENT, threadId, payload: { mode } }); } };
  // The conversation archive: every event in and out of every thread, searchable with the recall tool.
  const transcript = new Transcript(`${dataDir}/transcripts`);
  const agentCwd = `${dataDir}/agent-cwd`;
  /** The panel's merged tool calls per thread, keyed by its transcripts' stats (see deps.toolCalls). */
  const mergedToolCalls = mergedSessionCalls();
  // Agent definitions: built-ins per model plus <config>/agents/<id>/AGENT.md, re-read on use; each session keeps a snapshot of its settings.
  // Other Claude accounts (agent `account:`): their tokens are keyring secrets claude-code-oauth-token-<account>.
  const keyring = cachedKeyringGet();
  const accountToken = (account: string) => keyring(accountSecret(account));
  const agents = new AgentCatalog({ dir: `${configDir}/agents`, defaultAgent: settings.defaultAgent, models: settings.models, accountReady: (account) => accountToken(account) !== undefined, log: (message) => console.error(message) });
  if (agents.default !== settings.defaultAgent) console.error(`defaultAgent "${settings.defaultAgent}" is not defined; using ${agents.default}`);
  const agentSettings = { resolve: (id: string) => agents.resolve(id, settings.prompts.agentThread), trials: () => agents.trials(), prompts: new PromptStore(`${dataDir}/prompts`) };
  // Self-editing only under the supervisor (it passes --supervised): elsewhere no one would act on a deploy request.
  // Each thread gets its own worktree at its first file-tool call (ensure is memoized per thread); a failure is that thread's
  // tool denial, never a crash.
  const worktrees = new Map<string, Promise<string>>();
  const ensureWorktree = (threadId: string): Promise<string> => {
    let ready = worktrees.get(threadId);
    if (!ready) {
      ready = ensureThreadWorktree(runCommand, root, dataDir, threadId);
      worktrees.set(threadId, ready);
      ready.catch(() => worktrees.delete(threadId)); // a failed attempt is retried by the next file tool
    }
    return ready;
  };
  const checkedTrees = keep<CheckedTree>("checked-trees", 200);
  const self = process.argv.includes("--supervised") && !process.argv.includes("--probe")
    ? {
        worktreeFor: (threadId: string) => threadWorktree(dataDir, threadId),
        ensure: ensureWorktree,
        forkBefore: (threadId: string, path: string) => forkBeforeWrite(runCommand, threadWorktree(dataDir, threadId), path),
        forkAfter: (threadId: string, path: string) => forkAfterWrite(runCommand, threadWorktree(dataDir, threadId), path),
        check: async (threadId: string) => {
          const worktree = await ensureWorktree(threadId);
          const tree = await worktreeTree(runCommand, worktree); // before the run: an edit made meanwhile was not checked
          const result = await selfCheck(runCommand, process.execPath, worktree, readState(dataDir).good);
          if (tree !== undefined) checkedTrees.set(threadId, { tree, ...(result.ok ? {} : { failed: result.stage }) });
          return result;
        },
      }
    : undefined;
  // The agent reads a GitHub repo only after the user allowed that repo once (asked on the first call).
  const githubGrants = new GithubGrants(`${dataDir}/github-grants.json`);
  sharedWriteApprovals.persistTo(`${dataDir}/shared-write-approvals.json`);
  const githubReads = new GithubReads({ allowed: (repo) => githubGrants.allowed(repo) });
  const githubIssues = new GithubIssues({ keep });
  // The daily scrum board (src/scrum/store.ts), drawn and edited on the panel's 스크럼 page.
  const scrum = new ScrumStore({ dir: `${dataDir}/scrum`, memoryDir: `${dataDir}/memory` });
  // One collection run at a time: the panel key and the agent tool both land here, and two runs would race on the file.
  let scrumRun: Promise<string[]> | undefined;
  const scrumSync = (): Promise<string[]> => (scrumRun ??= syncAll(scrum, { search: (jql, fields, max) => jira.searchRaw(jql, fields, max), gh: runGh }).finally(() => (scrumRun = undefined)));
  void importScrumOnce(scrum, githubReads).then((m) => m && console.error(`scrum: ${m}`), (error: unknown) => console.error(`scrum: import failed: ${error instanceof Error ? error.message : String(error)}`));
  // The Jira and GitHub backends the shared tools (src/threads/tools.ts) reach: the same objects for Claude and Codex agents.
  const jiraFlow = new JiraFlow({ mcp: jiraMcp, cacheFile: `${dataDir}/jira-workflow.json` });
  // One resource ledger for the host: the orchestrator's interface resources and the host locks (a Jira card being written).
  const resources = new ResourceBroker();
  const jiraEdit = new JiraEdit({ mcp: jiraMcp, queueFile: `${dataDir}/jira-edit-queue.json`, lock: (name, holder, fn) => resources.lock(name, holder, fn) });
  // The shared memory (an OKF bundle under the data directory): every thread reads and writes it.
  const memory = new OkfMemory(`${dataDir}/memory`);
  // Every model run's cost and tokens (thread turns, classifier), for the self-review tool.
  const usageLedger = new UsageLedger(`${dataDir}/usage.jsonl`);
  // The relay (relay/, scripts/relay-deploy.ts): an outbound WebSocket to a Cloudflare Durable Object, so OAuth callbacks and secret
  // pages work from any device. Its URL and key live in the keychain and are re-read until they appear. Started below, active only.
  const toThread = (threadId: string, type: string, payload: unknown) => orchestrator.submit(RELAY_SOURCE, { type, payload, ...(orchestrator.threads.has(threadId) ? { threadId } : {}) });
  // Remote compute (src/relay/remote.ts): Claude Code cloud sessions report back through the relay as remote.done.
  const remoteTasks = new RemoteTasks({ store: keyringStore(), relayUrl: () => relay.url(), file: `${dataDir}/remote-tasks.json`, onDone: (threadId, done) => toThread(threadId, REMOTE_DONE_EVENT, done) });
  // Code tasks (src/code/code-tasks.ts): sandboxed coding agents on the user's GitHub repos, each in its own worktree; results as code.done.
  const codeGrants = new GithubGrants(`${dataDir}/code-grants.json`);
  const codeNetwork = new RepoNetwork(`${dataDir}/code-network.json`);
  // The review discussion of each thread's waiting stack (tier.ts REVIEW_MAX_ROUNDS): the rounds so far, carried to the next
  // layer or the next answer of the same stack; cleared when the review approves or hands the stack to the user.
  const reviewRounds = keep<ReviewRound[]>("review-rounds");
  /** How each conversation's windows were last laid out on the panel's canvas (arrange_windows). */
  const layouts = keep<Layout>("panel-layouts", 200);
  // Sidebar titles and topics of threads, read once from each thread's journal (a thread's first message does not change) and
  // kept over restarts: reading every thread's again held up the first page after each deploy. null: a thread without a topic.
  const keptTitles = keep<string>("thread-titles", 1_000);
  const keptTopics = keep<string | null>("thread-topics", 1_000);
  const threadTitles = new Map(keptTitles.entries());
  const threadTopics = new Map(keptTopics.entries());
  const reviewLog = new DeployReviewLog(`${dataDir}/deploy-reviews.jsonl`);
  const reviewing = new Set<string>(); // approvals this process has started a review of
  const heldApprovals = new HeldApprovals({ kept: keep("held-approvals"), settleMs: DEPLOY_SETTLE_MS, release: releaseDeployApprovals });
  const deployReviewer = claudeDeployReviewer({ oauthToken, onStats: (stats) => usageLedger.record({ kind: "classifier", eventType: "deploy.review", ...stats }) });
  const ruleCritic = claudeRuleCritic({ oauthToken, onStats: (stats) => usageLedger.record({ kind: "classifier", eventType: "rule.critic", ...stats }) });
  const supersedeJudge = claudeSupersedeJudge({ oauthToken, onStats: (stats) => usageLedger.record({ kind: "classifier", eventType: "memory.supersede", ...stats }) });
  const codeTasks = new CodeTasks({ keep, memoryLimit: totalmem() / 3, dir: `${dataDir}/code`, run: runCommand, coder: claudeCoder({ env: sdkEnv(oauthToken), privateDirs: [configDir, dataDir] }), judge: claudeJudge({ env: sdkEnv(oauthToken) }), network: (repo) => codeNetwork.domains(repo), onDone: (threadId, done) => toThread(threadId, CODE_DONE_EVENT, done) });
  const devServers = new DevServers({ keep, run: runCommand, place: codeTasks.place.bind(codeTasks), network: (repo) => codeNetwork.domains(repo), env: sdkEnv(oauthToken), privateDirs: [configDir, dataDir] });
  const codeDeps = { start: codeTasks.start.bind(codeTasks), send: codeTasks.send.bind(codeTasks), stop: codeTasks.stop.bind(codeTasks), list: codeTasks.list.bind(codeTasks), stageShip: codeTasks.stageShip.bind(codeTasks), review: codeTasks.review.bind(codeTasks), verify: codeTasks.verify.bind(codeTasks), stageCleanup: codeTasks.stageCleanup.bind(codeTasks), grants: codeGrants, network: codeNetwork, dev: devServers };
  // X search through the user's Grok Bot (src/relay/x-search.ts): a routine webhook out, its result back through the relay's /x/done.
  const grokBotUsage = new GrokBotUsage({ keep });
  const xSearch = new XSearch({ store: keyringStore(), relayUrl: () => relay.url(), usage: grokBotUsage, onAnswer: (run, result) => {
    const file = `${dataDir}/x-bookmarks.jsonl`;
    const tell = (payload: object) => { if (run.threadId !== undefined) toThread(run.threadId, X_RESULT_EVENT, { kind: run.pull === undefined ? run.kind : "import", ...payload }); };
    if (run.kind === "remove") {
      const { error } = settleRemoval(file, run.ids ?? [], result);
      if (error !== undefined) console.error(`bookmark removal: none came off, all stay queued: ${error}`);
    } else if (run.pull !== undefined) {
      void bookPull(file, run, result, (next) => xSearch.requestPage(next)).then((done) => {
        if (done === undefined) return;
        tell({ ...done, flow: bookmarkFlow(file) });
        draftKorean();
      }).catch((error: unknown) => console.error(`bookmark pull: ${error instanceof Error ? error.message : String(error)}`));
    } else {
      try {
        tell(readAnswer(run, result) as object);
      } catch (error) {
        tell({ error: error instanceof Error ? error.message : String(error) });
      }
    }
  } });
  const secretIntake = new SecretIntake({ store: keyringStore(), relayUrl: () => relay.url(), onStored: (threadId, name) => {
    // The Slack socket was opened with the token read at startup; a replaced app-level token takes effect now, not at the next restart.
    if (name === "slack-app-token") void keyringStore().get(name).then((token) => { if (token) slack?.useAppToken(token.trim()); });
    return toThread(threadId, "secret.stored", { name });
  } });
  // Generative UI widgets (show_widget): self-contained HTML pages the relay's /w opens as a Mini App for the allowed user.
  const widgets = new WidgetStore({ dir: `${dataDir}/widgets`, relayUrl: () => relay.url(), verify: (initData) => telegram?.verifyInitData(initData) });
  const relay = new RelayClient({
    config: async () => {
      const [url, key] = await Promise.all([keyringStore().get(RELAY_SECRETS.url), keyringStore().get(RELAY_SECRETS.hostKey)]);
      return url && key ? { url, key } : undefined;
    },
    onSecret: (envelope) => secretIntake.receive(envelope),
    onRemote: (query, body) => remoteTasks.receive(query, body),
    onRemoteProgress: (query, body) => remoteTasks.progress(query, body),
    onXSearch: (query, body) => xSearch.receive(query, body),
    // The Telegram menu button opens the relay's /app (a Mini App): the status board, for the allowed user only.
    onApp: async (initData) => {
      if (telegram === undefined) return { ok: false, message: "텔레그램이 꺼져 있어." };
      if (telegram.verifyInitData(initData) === undefined) return { ok: false, message: "텔레그램 안에서 허용된 사용자만 열 수 있어." };
      return { ok: true, message: statusText?.() ?? "아직 시작 중이야." };
    },
    onWidget: (initData, id) => widgets.open(initData, id),
    // The relay's /xb: the bookmarks not yet triaged (still on X), listed like a mail inbox, for the allowed user only.
    onXBookmarks: (initData, page) => {
      if (telegram?.verifyInitData(initData) === undefined) return { ok: false, message: "텔레그램 안에서 허용된 사용자만 열 수 있어." };
      return { ok: true, message: JSON.stringify(inboxBookmarks(`${dataDir}/x-bookmarks.jsonl`, { ...(page.offset !== undefined ? { offset: page.offset } : {}), ...(page.query !== undefined ? { query: page.query } : {}), sort:(["new", "old", "author"] as const).find((s) => s === page.sort) ?? "saved", limit: 50 })) };
    },
    onReady: (url) => void telegram?.setMenuApp(`${url}/app`),
  });
  const mcpLogin = new McpLogin({ hub });
  const relayTools = {
    mcpLogin: async (threadId: string, server: string) => {
      if (relay.url() === undefined) throw new Error("the relay is not set up: the user runs node scripts/relay-deploy.ts on the host");
      const done = (result: { ok: true } | { ok: false; error: string }) => toThread(threadId, "mcp.login", { server, ...result });
      try {
        return { url: await mcpLogin.startRemote(server, relay.oauthCallback(), done) };
      } catch (error) {
        // Some authorization servers register only loopback redirects (RFC 8252); then the login comes back to this host alone.
        if (!/redirect/i.test(error instanceof Error ? error.message : String(error))) throw error;
        // No callback given: the login opens its own loopback, on the port a pre-registered client is bound to.
        const url = await mcpLogin.startRemote(server, undefined, done);
        const paste = await secretIntake.request(threadId, `oauth-redirect:${server}`, pasteCallback);
        return { url, pasteUrl: paste.url, hostOnly: "the server refused the relay redirect: on another device the final localhost page will not load; send url and pasteUrl as two buttons (pasteUrl with web_app: true): the user pastes that localhost address into the pasteUrl page, which finishes the login without the address entering the chat" };
      }
    },
    mcpAdd: (name: string, url: string, oauth: boolean | { clientId?: string; callbackPort?: number }, bearerSecret?: string, authPrefix?: string) => addMcpServer(configDir, name, { url, oauth, ...(bearerSecret ? { headers: { Authorization: { secret: bearerSecret, prefix: authPrefix ?? "Bearer " } } } : {}) }),
    pasteCallback,
    mcpConfirm: elicitGate,
    secretRequest: (threadId: string, name: string) => secretIntake.request(threadId, name),
    widget: (title: string, html: string) => widgets.save(title, html),
    remote: {
      start: (threadId: string, title: string, instructions: string) => remoteTasks.start(threadId, title, instructions),
      send: (id: string, text: string) => remoteTasks.send(id, text),
      list: (threadId: string) => remoteTasks.list(threadId),
    },
    xSearch: {
      setup: () => xSearch.setupPrompt(),
      usage: (days: number, report?: { percent?: number; resetsAt?: number }) => {
        if (report !== undefined) grokBotUsage.report(report.percent, report.resetsAt);
        return grokBotUsage.summary(days);
      },
      search: (threadId: string, queries: string[], options: { max?: number; sort?: "recency" | "relevancy"; since?: string; until?: string }) => xSearch.search(threadId, queries, options),
      bookmarks: (threadId: string, options: { folderId?: string; next?: string; max?: number; folders?: boolean }) => xSearch.bookmarks(threadId, options),
      editBookmarks: async (threadId: string, edit: Parameters<XSearch["editBookmarks"]>[1]) => {
        // Bookmarking or filing a post again withdraws a removal still waiting.
        if (edit.action === "add") unqueueRemoval(`${dataDir}/x-bookmarks.jsonl`, edit.tweetIds);
        if (edit.action === "move") unqueueRemoval(`${dataDir}/x-bookmarks.jsonl`, [edit.tweetId]);
        return xSearch.editBookmarks(threadId, edit);
      },
      queueRemoval: (ids: string[]) => queueRemoval(`${dataDir}/x-bookmarks.jsonl`, ids),
      markRemoved: (ids: string[]) => markRemoved(`${dataDir}/x-bookmarks.jsonl`, ids),
      classifyBookmarks: (request: ClassifyRequest) => classifyBookmarks(`${dataDir}/x-bookmarks.jsonl`, request, `${dataDir}/x-bookmarks-sorted.json`),
      importBookmarks: async (threadId: string, pages: number) => {
        const file = `${dataDir}/x-bookmarks.jsonl`;
        if (pages > 0 && grokBotUsage.pulling()) throw new Error("a pull is already running; its result goes to the thread that started it");
        if (pages > 0) await startPull(file, threadId, pages, (run) => xSearch.requestPage(run));
        return { ...(pages > 0 ? { pending: `the pull runs on its own; its result arrives in this thread as an ${X_RESULT_EVENT} event` } : {}), flow: bookmarkFlow(file) };
      },
      localBookmarks: (options: { offset?: number; limit?: number; query?: string; chars?: number }) => localBookmarks(`${dataDir}/x-bookmarks.jsonl`, options),
    },
  };
  const watchTools = {
    subscribe: (entry: { url: string; kind: "page" | "rss"; everyMin: number; note?: string; title?: string; group?: string }) => watcher.subscribe(entry),
    unsubscribe: (url: string) => watcher.unsubscribe(url),
    relabel: (url: string, label: { title?: string; group?: string }) => watcher.relabel(url, label),
    list: () => ({ subscriptions: watcher.subscriptions(), polled: watcher.status() }),
  };
  const toolCalls = new ToolCallLedger(`${dataDir}/tool-calls.jsonl`);
  const review = {
    usage: (days: number) => usageLedger.summary(days),
    calls: (row: Parameters<ToolCallLedger["record"]>[0]) => toolCalls.record(row),
    tools: (days: number) => toolCalls.summary(days),
    felt: (tool: string, ms: number) => toolCalls.felt(tool, ms),
    latency: (days: number) => transcript.latency(new Date(Date.now() - days * 86_400_000).toISOString()),
    deploys: (limit: number) => readDeployHistory(dataDir, limit),
    deployReviews: (days: number) => reviewLog.summary(days),
    feedback: (days: number) => summarizeClassified(`${dataDir}/feedback-classified.jsonl`, Date.now() - days * 86_400_000),
    limits: () => budget.snapshot(),
    capture: () => summarizeCapture(`${dataDir}/capture-api-bodies`),
    // Under the supervisor this process runs in <dataDir>/releases/<sha> and its stdout/stderr go to <dataDir>/releases/<sha>.log.
    ...(supervised ? { logs: (options: LogQuery) => tailLog(recentLogs(`${process.cwd()}.log`, dirname(process.cwd()), options.since), options) } : {}),
  };
  // The router's decision model as a batch classifier: the feedback classifier and the intent guard share it.
  const batchClassify =
    settings.router.backend === "jev"
      ? jevBatch({ baseUrl: settings.router.baseUrl, apiKey: await secrets.require(SECRET_NAMES.routerApiKey), model: settings.router.model })
      : claudeBatch({ model: settings.router.model, oauthToken, onStats: (stats) => usageLedger.record({ kind: "classifier", ...stats }) });
  // The intent guard (src/guard/intent.ts): every Jira write is checked against the thread's conversation by that model first.
  const intent = createIntentGuard({ classify: batchClassify, transcript, logFile: `${dataDir}/intent-guard.jsonl` });
  // The Gemini app's native protocol over Google OAuth (opencode-gemini-app); the credential is in the keychain.
  const geminiApp = geminiAppAuth(keyringStore());
  const toolDeps = { touched: (threadId: string, kind: "tool" | "source" | "thread" | "note", names: readonly string[]) => orchestrator.touch(threadId, kind, names), memory, ruleCritic, supersede: supersedeJudge, transcript, drive, review, geminiFetch: () => geminiApp.fetch(), hub, watch: watchTools, routing, intent, relay: relayTools, code: codeDeps, jira: { reads: jira, flow: jiraFlow, edit: jiraEdit }, github: { reads: githubReads, grants: githubGrants, issues: githubIssues }, scrum: { store: scrum, sync: scrumSync }, ...(telegram ? { telegram: telegram.stickers } : {}), ...(slack ? { slack: { read: (url: string, query?: string) => slack.read(url, query), reply: (url: string, text: string) => slack.reply(url, text), profile: (who: string) => slack.profile(who), image: (file: string, channel?: string) => slack.image(file, channel), search: (query: string, opts?: SlackSearchOptions) => slack.search(query, opts) } } : {}) };
  // Codex agents (a gpt-*/o-series model): their own working directory, the only place Codex may write.
  const codex = await codexBackend({ cwd: `${dataDir}/codex-cwd`, systemPromptFile: settings.prompts.agentThread, deps: toolDeps });
  // Gemini app agents (model gemini-app*): rhobot runs the tool loop itself over that protocol (src/threads/gemini-app-backend.ts).
  const geminiAppAgents = geminiAppBackend({ fetch: geminiApp.fetch, turn: geminiApp.turn, usage: geminiApp.usage, sessionsDir: `${dataDir}/gemini-app-sessions`, systemPromptFile: settings.prompts.agentThread, deps: toolDeps, catalog: toolCatalog, memory });
  let repoCache: { at: number; repos: string[] } | undefined;
  // Background tasks in flight (delegate_task), for the /status board.
  const runningTasks = new Map<string, RunningTask>();
  // Every dispatch with its fork's session, for the panel's child-thread view of it.
  const dispatches = new DispatchLog(`${dataDir}/dispatches.json`);
  // Suspend and resume dispatches across a restart (createAgentThread hands these over through tasks.control).
  let taskControl: TaskControl | undefined;
  // The one thread drive.idle keeps going to (driveRoute), learned from where the last one was routed.
  const idleThreads = keep<string>("drive-idle-thread");
  const idleThread = (): string | undefined => {
    const id = idleThreads.get("last");
    return id !== undefined && orchestrator.threads.has(id) ? id : undefined;
  };
  // What the idle thread last got (procedure, digest key), and what the drive.idle being routed carries until onRoute sees it.
  const idleSeen = keep<{ threadId: string; procedure?: string; digestKey: string }>("drive-idle-seen");
  let idlePending: { procedure?: string; digestKey: string } | undefined;
  // The user's main conversation (telegramMainRule): the thread plain Telegram main-chat messages keep going to. Learned from
  // where the router put the first one while none was open, and kept across restarts.
  const mainThreadFile = `${dataDir}/main-thread.json`;
  let mainThreadId: string | undefined = (() => {
    try {
      const id = (JSON.parse(readFileSync(mainThreadFile, "utf8")) as { threadId?: unknown }).threadId;
      return typeof id === "string" ? id : undefined;
    } catch {
      return undefined;
    }
  })();
  let mainPending: string | undefined;
  const mainThread = (): string | undefined => (mainThreadId !== undefined && orchestrator.threads.has(mainThreadId) ? mainThreadId : undefined);
  const setMainThread = (threadId: string): void => {
    mainThreadId = threadId;
    try {
      writeFileSync(`${mainThreadFile}.tmp`, JSON.stringify({ threadId }));
      renameSync(`${mainThreadFile}.tmp`, mainThreadFile);
    } catch (error) {
      console.error(`main thread:${error instanceof Error ? error.message : String(error)}`);
    }
  };
  // The Discord main conversation (discordMainRule): apart from Telegram's, learned the same way and kept across restarts.
  const discordThreadFile = `${dataDir}/discord-main-thread.json`;
  let discordThreadId: string | undefined = (() => {
    try {
      const id = (JSON.parse(readFileSync(discordThreadFile, "utf8")) as { threadId?: unknown }).threadId;
      return typeof id === "string" ? id : undefined;
    } catch {
      return undefined;
    }
  })();
  let discordPending: string | undefined;
  const discordThread = (): string | undefined => (discordThreadId !== undefined && orchestrator.threads.has(discordThreadId) ? discordThreadId : undefined);
  const setDiscordThread = (threadId: string): void => {
    discordThreadId = threadId;
    try {
      writeFileSync(`${discordThreadFile}.tmp`, JSON.stringify({ threadId }));
      renameSync(`${discordThreadFile}.tmp`, discordThreadFile);
    } catch (error) {
      console.error(`discord main thread: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  // The Slack main conversation (slackRule): the owner's DMs, kept like Discord's.
  const slackThreadFile = `${dataDir}/slack-main-thread.json`;
  let slackThreadId: string | undefined = (() => {
    try {
      const id = (JSON.parse(readFileSync(slackThreadFile, "utf8")) as { threadId?: unknown }).threadId;
      return typeof id === "string" ? id : undefined;
    } catch {
      return undefined;
    }
  })();
  let slackPending: string | undefined;
  slackOpenThread = (address) => orchestrator.threads.list().find((t) => t.origin.interface === "Slack" && t.origin.address === address)?.id;
  const slackThread = (): string | undefined => (slackThreadId !== undefined && orchestrator.threads.has(slackThreadId) ? slackThreadId : undefined);
  const setSlackThread = (threadId: string): void => {
    slackThreadId = threadId;
    try {
      writeFileSync(`${slackThreadFile}.tmp`, JSON.stringify({ threadId }));
      renameSync(`${slackThreadFile}.tmp`, slackThreadFile);
    } catch (error) {
      console.error(`slack main thread: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  // The web main conversation: the one panel chat whose history stays, as Telegram's and Discord's do. The panel's chat sends
  // reach it unless debug mode asks for a fresh thread; the first send while none is open starts it. Kept across restarts.
  const webMainFile = `${dataDir}/web-main-thread.json`;
  let webMainId: string | undefined = (() => {
    try {
      const id = (JSON.parse(readFileSync(webMainFile, "utf8")) as { threadId?: unknown }).threadId;
      return typeof id === "string" ? id : undefined;
    } catch {
      return undefined;
    }
  })();
  const webMainThread = (): string | undefined => (webMainId !== undefined && orchestrator.threads.has(webMainId) ? webMainId : undefined);
  const setWebMainThread = (threadId: string): void => {
    webMainId = threadId;
    try {
      writeFileSync(`${webMainFile}.tmp`, JSON.stringify({ threadId }));
      renameSync(`${webMainFile}.tmp`, webMainFile);
    } catch (error) {
      console.error(`web main thread: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const mainThreads = (): string[] => [mainThread(), discordThread(), slackThread(), webMainThread()].filter((id): id is string => id !== undefined);
  // The thread handler's backend (every model's side), kept for what the panel reads of sessions.
  let agentBackend: ReturnType<typeof routedBackend> | undefined;
  statusText = () => statusBoard({ agenda: drive.agendaOpen(), tasks: [...runningTasks.values()], deploys: readDeployHistory(dataDir, 30), stacks: pendingStacks(dataDir), code: codeTasks.list(), todos: { mine: userTodos(memory), asks: requests.awaitingUser() }, now: Date.now() });
  const orchestrator = new Orchestrator({
    router,
    mainThreads,
    mainConversationOn: (iface) => (iface === WEB_CHAT ? webMainThread() : undefined),
    agentRouter,
    limits: () => budget.snapshot(),
    resources,
    // A turn cut by the usage limit comes back as a schedule after the reset, instead of being dropped.
    // Only a turn carrying the user's message says so in the chat: the user is waiting on it. An event turn (rss, a resume
    // schedule) failing again and again stays in the log, or every retry would post the same notice.
    onTurnFailed: ({ threadId, request, error, userMessage }) => {
      if (!orchestrator.threads.has(threadId)) return;
      // A failed resume carries the chain so far: the original request is kept once (not nested) and the chain is capped.
      const { attempt, original } = resumeChain(request);
      const at = limitResumeAt(error, budget.snapshot(), Date.now(), attempt);
      const reason = (error instanceof Error ? error.message : String(error)).split("\n")[0]?.slice(0, 80) ?? "";
      // The provider refused the model for this account: retrying it fails the same way, so it is set aside and the turn
      // resumes now on another agent.
      // A transient failure that outlasted its retries is set aside the same way: retrying the same model only drops the turn.
      const refused = modelUnsupported(error);
      if (refused || transientExhausted(error, attempt)) {
        const moved = attempt < MAX_RESUMES ? orchestrator.agentLimited(threadId, Date.now() + (refused ? UNSUPPORTED_MS : TRANSIENT_ASIDE_MS), "model") : undefined;
        if (moved !== undefined) {
          const cause = refused ? "이 계정에서 모델을 못 씀" : "재시도로 안 풀리는 모델 오류";
          const { id } = scheduler.add(threadId, { at: kst(Date.now() + 5_000), text: `[실제 원인: 사용 한도가 아니라 ${cause} ${reason}] ${RESUME_LEAD}(재시도 ${attempt + 1}/${MAX_RESUMES}). 에이전트를 ${moved}로 바꿨다. 끊긴 요청: ${original.slice(0, 500)}. recall로 그 요청과 직전 대화를 읽고, 이미 한 일은 되풀이하지 말고 끊긴 데서 이어서 처리해라.` });
          console.error(`turn of ${threadId} ${refused ? "refused its model" : "kept failing transiently"} (${reason}); moved to ${moved}, resume scheduled now (${id})`);
          if (!userMessage) return;
          return refused ? "이 스레드 모델을 이 계정에서 못 써서 다른 모델로 바꿔 바로 이어갈게." : "모델 오류가 나서 다른 모델로 바꿔 바로 이어갈게.";
        }
      }
      if (at === undefined) {
        // A transient upstream failure (a stalled Gemini stream) is retried shortly instead of asking the user to resend.
        const retry = transientRetryAt(error, Date.now(), attempt);
        if (retry !== undefined) {
          const { id } = scheduler.add(threadId, { at: kst(retry), text: `[실제 원인: 사용 한도가 아니라 모델 일시 오류 ${reason}] ${RESUME_LEAD}(재시도 ${attempt + 1}/${MAX_TRANSIENT_RETRIES}). 끊긴 요청: ${original.slice(0, 500)}. recall로 그 요청과 직전 대화를 읽고, 이미 한 일은 되풀이하지 말고 끊긴 데서 이어서 처리해라.` });
          console.error(`turn of ${threadId} failed transiently (${reason}); retry scheduled ${kst(retry)} (${id})`);
          if (!userMessage) return;
          return "모델 응답이 중간에 멈춰서 끊겼어. 잠시 뒤 알아서 다시 이어서 할게.";
        }
        if (!userMessage) return;
        return `이번 답이 모델 오류로 끊겼어${reason === "" ? "" : ` (${reason})`}. 다시 보내 주면 이어서 할게.`;
      }
      // Another model's quota is free: the thread moves there and the turn resumes now instead of waiting for the reset.
      const moved = orchestrator.agentLimited(threadId, at);
      if (moved !== undefined && attempt < MAX_RESUMES) {
        const { id } = scheduler.add(threadId, { at: kst(Date.now() + 5_000), text: `${RESUME_LEAD}(재시도 ${attempt + 1}/${MAX_RESUMES}). 모델이 한도라 에이전트를 ${moved}로 바꿨다. 끊긴 요청: ${original.slice(0, 500)}. recall로 그 요청과 직전 대화를 읽고, 이미 한 일은 되풀이하지 말고 끊긴 데서 이어서 처리해라.` });
        console.error(`turn of ${threadId} hit the usage limit; moved to ${moved}, resume scheduled now (${id})`);
        if (!userMessage) return;
        return "이 스레드 모델이 사용 한도에 걸려서 다른 모델로 바꿔 바로 이어갈게.";
      }
      if (attempt >= MAX_RESUMES) {
        console.error(`turn of ${threadId} hit the usage limit again after ${attempt} resumes; giving up`);
        return `사용 한도가 ${attempt}번 다시 깨워도 안 풀려서 재시도를 멈췄어. 다시 말 걸면 이어서 할게.`;
      }
      // One waiting resume covers every turn this limit cuts in the thread: a week's hourly schedules must not all wake at the reset.
      if (resumeWaiting(scheduler.list(threadId))) console.error(`turn of ${threadId} hit the usage limit; the resume already waiting covers it`);
      else {
        const plan = quotaPool(orchestrator.agentModel(threadId) ?? "") === "claude" ? PLAN_WAIT : "";
        const { id } = scheduler.add(threadId, { at: kst(at), text: `${plan}${RESUME_LEAD}(재시도 ${attempt + 1}/${MAX_RESUMES}). 끊긴 요청: ${original.slice(0, 500)}. recall로 그 요청과 직전 대화를 읽고, 이미 한 일은 되풀이하지 말고 끊긴 데서 이어서 처리해라. 그 뒤 한도가 풀릴 때까지 이 스레드에 온 다른 이벤트도 같은 한도로 끊겼으니 recall로 찾아 아직 유효한 것만 함께 처리해라.` });
        console.error(`turn of ${threadId} hit the usage limit; resume scheduled ${kst(at)} (${id})`);
      }
      if (!userMessage) return;
      const when = new Date(at).toLocaleString("ko-KR", { timeZone: "Asia/Seoul", ...(at - Date.now() > 12 * 3_600_000 ? { month: "long", day: "numeric" } : {}), hour: "2-digit", minute: "2-digit", hour12: false });
      return `이 스레드의 모델이 사용 한도에 걸려서 멈췄어. ${when}쯤 리셋되면 이어서 할게.`;
    },
    interfaces: () => plugins.interfaces,
    rules: () => [deployRoute(), driveRoute(driveOrigin, idleThread), telegramNewThreadRule(), telegramMainRule(mainThread, (event) => { mainPending = event.id; }), discordMainRule(discordThread, (event) => { discordPending = event.id; }), slackRule(slackThread, (event) => { slackPending = event.id; }, (address) => slackOpenThread(address)), fileDebounce(), jiraDebounce(), githubDebounce(), rssDebounce(), ...plugins.rules],
    builtinInterfaces: [createConsole(), webChat.iface, ...(telegram ? [telegram.iface] : []), ...(discord ? [discord.iface] : []), ...(slack ? [slack.iface] : [])],
    threadHandler: createAgentThread(agentBackend = routedBackend(claudeAgentSdkBackend({ systemPromptFile: settings.prompts.agentThread, cwd: agentCwd, oauthToken, accountToken, webSearch: settings.webSearch, ...(self ? { self } : {}), deps: toolDeps, onRateLimit: (info) => budget.rateLimit(info) }), codex, geminiAppAgents),{ keep, ...(settings.panel ? { arrangeWindows: (threadId, columns) => void layouts.set(threadId, { id: randomBytes(4).toString("hex"), columns }) } : {}), adoptCodeTasks: codeTasks.adopt.bind(codeTasks), runningCode: (threadId) => codeTasks.list(threadId).filter((t) => t.state === "running"), onUsage: (report) => usageObserver.report(report),...(slack ? { openCodeChannel: slack.openCodeChannel } : {}), transcript, skillsRead: (threadId) => memory.skillsReadBy(threadId, Date.now() - 12 * 3_600_000).slice(0, 8),onRunStats: ({ threadId, eventType, agent, stats }) => usageLedger.record({ kind: "agent", threadId, eventType, ...(agent === undefined ? {} : { agent }), ...stats }), comesToMind: (text) => drive.comesToMind(text), budgetLine: (threadId, sessionId) => { const u = usageObserver.usage(threadId); const same = u !== undefined && u.sessionId === sessionId; return budget.line(sessionId ?? `new:${threadId}`, same ? u.ratio : undefined, same ? Date.now() - u.at : undefined); },scheduler, threads: { list: () => orchestrator.threads.list(), lastActivity: (id: string) => orchestrator.threads.lastActivity(id), rollovers: (id: string) => orchestrator.threads.rollovers(id), busy: () => orchestrator.busyThreads(), close: (id: string) => orchestrator.closeThread(id), markChannel: (id: string, widget?: string | null) => orchestrator.markChannel(id, widget), importHistory: (from, to, pick, by) => orchestrator.importHistory(from, to, pick, by),panelLoginLink: () => (panel && settings.panel.publicHost ? `https://${settings.panel.publicHost}/?login=${panel.loginCode()}` : undefined), inbox: { list: () => orchestrator.inbox(), send: (id: string, to: { threadId: string } | { newThread: true }) => orchestrator.sendParked(id, to), drop: (id: string) => orchestrator.dropParked(id) } }, requests, mainThread: mainThreads, withdrawRequest: (threadId: string, id: string, why: string) => { const r = requests.get(id); if (r === undefined || r.question.startsWith("rhobot self-deploy")) return false; if (r.threadId !== threadId) console.error(`request ${id} of thread ${r.threadId} withdrawn by ${threadId}: ${why}`); requests.close(id); void retireRequest(id, why); return true; }, chatOrigin: (chat: "telegram" | "discord" | "slack-lounge") => { if (chat === "slack-lounge") return slack !== undefined && lounge[0] !== undefined ? { interface: "Slack", address: `guest:${lounge[0]}` } : undefined; const id = chat === "discord" ? discordThread() : mainThread(); return id === undefined ? undefined : orchestrator.threads.origin(id); }, idle: IDLE_COMPACTION, continueAfterHandoff: (threadId) => { if (orchestrator.threads.has(threadId)) orchestrator.submit("HandoffContinue", { type: CONTINUE_EVENT, threadId, payload: {} }); }, review: { every: 3, log: (m: string) => console.error(m) }, tasks: { max: 3, control: (c: TaskControl) => { taskControl = c; }, session: (id: string, sessionId: string) => dispatches.session(id, sessionId), suspended: (_threadId: string, task: { id: string; sessionId: string }) => { runningTasks.delete(task.id); dispatches.suspend(task.id, task.sessionId); }, started: (threadId: string, task: { id: string; title: string; instructions: string; agentId?: string }) => { runningTasks.set(task.id, { id: task.id, title: task.title, threadId, at: Date.now() }); dispatches.start({ ...task, threadId }); }, done: (threadId: string, result: { id: string; title: string; ok: boolean; text: string; sessionId?: string; backend?: string }) => { runningTasks.delete(result.id); dispatches.finish(result.id, result); if (orchestrator.threads.has(threadId)) orchestrator.submit("BackgroundTask", { type: TASK_DONE_EVENT, threadId, payload: { id: result.id, title: result.title, ok: result.ok, text: result.text } }); } }, agents: agentSettings,...(self ? { selfWithdraw: async (threadId: string, requestId: string, why: string) => {
      // The agent withdrawing its own waiting layer goes down the user's discard path (worktree reset, restack), only for this thread's layers.
      const item = readDeployQueue(dataDir).find((entry) => entry.box === "pending" && entry.id === requestId);
      if (item === undefined || item.threadId !== threadId) throw new Error(`no self-deploy of this thread is waiting under ${requestId}; nothing was withdrawn`);
      const accepted = submit("SelfWithdraw", { type: "user.decision", payload: { requestId, choice: DEPLOY_CHOICES[1], withdrawnByAgent: why } });
      if (accepted === false) throw new Error(`approval ${requestId} is no longer open; nothing was withdrawn`);
      void retireRequest(requestId, `철회됨: ${why}`);
      return { withdrawn: true };
    }, selfDeploy: async (threadId: string, message: string, approve: (question: string, held?: boolean) => string, reviewReply?: string, expect?: string, ran?: string) => {
      const worktree = await self.ensure(threadId);
      // With no layer waiting, an undeployed history (a failed or gate-refused try) is squashed into this one commit.
      const { sha, committed } = await selfCommitClean(runCommand, process.execPath, worktree, dataDir, message, { squash: pendingLayers(dataDir, threadId).length === 0 });
      // Stacking, like stacked PRs: this thread's approvals still waiting stay open as the lower layers; this one is a new layer
      // on top with its own approval. A waiting layer this commit no longer carries (the worktree was reset past it) is stale.
      const layers: DeployQueueItem[] = [];
      for (const layer of pendingLayers(dataDir, threadId)) {
        if (await isAncestor(runCommand, worktree, layer.sha, sha)) layers.push(layer);
        else closeDeployApproval(layer.id, "superseded", "새 배포 요청으로 대체됨");
      }
      // Nothing new since the top layer: asked again (its approval got lost from the chat, or was pressed away by mistake), so
      // that layer's approval is posted afresh in place of the old one rather than pointing at a request the user cannot see.
      // A stack with nothing waiting starts a fresh review discussion; one still waiting carries its rounds, and a review_reply
      // answers the latest of them.
      if (layers.length === 0) reviewRounds.delete(threadId);
      const carried = [...(reviewRounds.get(threadId) ?? [])];
      const last = carried.at(-1);
      if (reviewReply !== undefined && last !== undefined) {
        carried[carried.length - 1] = { ...last, reply: reviewReply };
        reviewRounds.set(threadId, carried); // a restart mid-review reads the reply back (resumeDeployReviews)
      }
      const stale = layers.at(-1);
      if (stale !== undefined && stale.sha === sha) {
        closeDeployApproval(stale.id, "superseded", "같은 층을 다시 요청함");
        layers.pop();
      }
      const top = layers.at(-1);
      // The approval is the stack log (newest on top, like git log --oneline): one line per layer, this one marked, so the
      // user reviews layer by layer.
      const stat = await layerStat(runCommand, worktree, top?.sha ?? readState(dataDir).good, sha);
      const log = stackLog([...layers, { sha, reason: message, ...(stat === "" ? {} : { stat }) }], { mark: sha });
      // Risk-tiered review (src/supervisor/tier.ts): the whole stack's diff from the running version decides the tier.
      const good = readState(dataDir).good;
      const files = await changedFiles(runCommand, worktree, good, sha);
      // Adaptive widening: areas with a run of incident-free deploys may move a small core change down to AI review.
      // A thread that read third-party text (an RSS item, a GitHub notification) never approves itself: prompt injection.
      const tier = files === undefined ? undefined : classifyTier(files, await changedLines(runCommand, worktree, good, sha), areaStreaks(readDeployHistory(dataDir, 500)), untrustedInputs(transcript.incomingTypes(threadId)), await appendOnlyFiles(runCommand, worktree, good, sha));
      // Only a layer the user must decide on reaches the chat. The review tier is held: the AI reviewer answers first, and only a
      // verdict it will not approve sends it to the user (askReleased). The auto tier approves itself below and is never sent.
      const aiReview = tier?.tier === "review";
      const round = carried.length + 1;
      const tierText = tier === undefined ? "리뷰 등급: 사람(diff 확인 실패)" : tierLine(tier);
      // The approver judges the layer by its effect, not only its intent: what should look different, and what would mean rolling back.
      const effect = expect === undefined ? "" : `\n${expect}`;
      const approvalRequest = approve(top === undefined ? `rhobot self-deploy\n${log.join("\n")}${effect}\n${tierText}` : `rhobot self-deploy 스택 ${layers.length + 1}층 (●를 승인하면 아래 층도 함께 배포돼)\n${log.join("\n")}${effect}\n${tierText}`, aiReview || tier?.tier === "auto");
      stagePendingDeploy(dataDir, approvalRequest, { sha, reason: message, threadId, ...(top === undefined ? {} : { base: top.sha }), ...(stat === "" ? {} : { stat }) });
      // Observed only, "none" included, so changes nobody ran can be asked for later; it holds nothing back.
      recordDeploy(dataDir, approvalRequest, { step: "stamped", check: await checkStamp(runCommand, worktree, sha, checkedTrees.get(threadId)), ran: ran ?? "none" });
      if (tier !== undefined) recordDeploy(dataDir, approvalRequest, { step: "tiered", tier: tier.tier, areas: [...new Set(tier.files.map(areaOf))], ...(tier.adaptive ? { adaptive: true as const } : {}) });
      // An auto-tier stack approves itself the way a user's press does.
      if (tier?.tier === "auto") {
        requests.close(approvalRequest);
        heldApprovals.hold(threadId, approvalRequest);
        return { sha, committed, approvalRequest, autoApproved: true, ...(layers.length === 0 ? {} : { stackedOn: layers.map((layer) => layer.reason) }) };
      }
      // The middle tier: an LLM reviewer reads the stack's diff in the background. A safe verdict approves the way a press does.
      // An unsafe one goes to the agent first, like review comments to a PR's author (deploy.reviewed with the round): it fixes
      // (a new layer) or answers (self_deploy with review_reply), and the reviewer judges again with the discussion so far.
      // Only after REVIEW_MAX_ROUNDS without agreement, or when no thread is there to answer, does the user get the buttons.
      if (aiReview) startDeployReview({ approvalRequest, threadId, worktree, base: good, sha, carried });
      return { sha, committed, approvalRequest, ...(tier?.tier === "review" ? { llmReview: true, reviewRound: round } : {}), ...(layers.length === 0 ? {} : { stackedOn: layers.map((layer) => layer.reason) }) };
    } } : {}) }),
    unspecifiedFile: `${dataDir}/unspecified.jsonl`,
    dataDir,
    agents,
    transcript,
    // Main/worker split: a fast tool-less model answers a user at once while the thread's worker turn is busy.
    // Debounced read: messages sent one after another (within 2 s of each other) become one turn.
    chatSettleMs: 2_000,
    // Opus: the front speaks to the user, and only frontier models read the user's intent (smaller ones took a reply
    // marked "정답:" or a correction as small talk and chatted back).
    front: claudeFront({ oauthToken, model: "opus", onStats: (stats, threadId) => usageLedger.record({ kind: "front", ...(threadId === undefined ? {} : { threadId }), ...stats }) }),
    onRoute: (record) => {
      // The main-chat message the router placed while no main thread was open names the new main conversation.
      if (record.eventId === mainPending && record.destination.startsWith("thread:")) {
        mainPending = undefined;
        setMainThread(record.destination.slice("thread:".length));
      }
      if (record.eventId === discordPending && record.destination.startsWith("thread:")) {
        discordPending = undefined;
        setDiscordThread(record.destination.slice("thread:".length));
      }
      if (record.eventId === slackPending && record.destination.startsWith("thread:")) {
        slackPending = undefined;
        setSlackThread(record.destination.slice("thread:".length));
      }
      // The thread the latest drive.idle went to is the idle thread; the next drive.idle reuses it while it is open.
      if (record.type === DRIVE_IDLE && record.destination.startsWith("thread:")) {
        const threadId = record.destination.slice("thread:".length);
        idleThreads.set("last", threadId);
        if (idlePending !== undefined) idleSeen.set("last", { threadId, ...idlePending });
        idlePending = undefined;
      }
      routeLog.append({ kind: "dispatch", id: routeLog.nextId(), at: new Date().toISOString(), ...record });
    },
    onArchive: (threadId) => {
      // A thread that exits right after self_deploy (drive.idle does) must not take its waiting approvals with it: the
      // deploy layers stay open for the user, and the worktree stays for their restack; the rest of its requests close.
      const deploys = new Set(pendingLayers(dataDir, threadId).map((layer) => layer.id));
      if (self && deploys.size === 0) {
        const ready = worktrees.get(threadId) ?? Promise.resolve();
        worktrees.delete(threadId);
        void ready.catch(() => undefined).then(() => removeThreadWorktree(runCommand, root, dataDir, threadId)).catch((error: unknown) => console.error(`archive: worktree of ${threadId} not removed: ${error instanceof Error ? error.message : String(error)}`));
      }
      for (const request of requests.all()) if (request.threadId === threadId && !deploys.has(request.id)) { requests.close(request.id); void retireRequest(request.id, "스레드가 닫혀 취소됨"); }
      // With layers still waiting, their deploy result is what the schedules waiting on this thread want.
      if (deploys.size === 0) scheduler.threadDone({ thread: threadId, what: "ended" });
    },
  });
  live.orchestrator = orchestrator;
  // --probe (the supervisor's deploy gate): settings, prompts, secrets and the full wiring load, then exit before anything runs.
  if (process.argv.includes("--probe")) {
    await plugins.stop();
    settingsWatcher.close();
    await hub.stop();
    console.error("probe: wiring ok");
    process.exit(0);
  }
  // Notes from before uuids, or put there by hand or a git pull, get theirs.
  const named = memory.assignIds();
  if (named > 0) console.log(`memory: gave ${named} notes a uuid`);
  // Untrusted-input marks (deploy tier, memory-block confirm) count only the current session: a handoff is the rewind.
  transcript.sessionStartFrom((id) => orchestrator.threads.rollovers(id)?.last?.at);
  // Threads from before the archive existed: their history is rebuilt once from the event journals, so recall reaches it too.
  for (const t of orchestrator.threads.list()) {
    if (transcript.has(t.id)) continue;
    try {
      for (const { direction, event, importedFrom } of orchestrator.threadLog(t.id)?.log ?? []) transcript.record(t.id, direction, event, importedFrom);
    } catch (error) {
      console.error(`transcript backfill ${t.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  orchestrator.start();
  // Korean drafts for the bookmark inbox, filled in the background on a cheap model; a restart resumes where it stopped.
  let drafting = false;
  function draftKorean(): void {
    if (drafting) return;
    drafting = true;
    void translateBookmarks(`${dataDir}/x-bookmarks.jsonl`, claudeTranslate({ oauthToken, onStats: (stats) => usageLedger.record({ kind: "classifier", eventType: "bookmark.translate", ...stats }) }), { log: (message) => console.error(message) })
      .then((r) => { if (r.done > 0) console.error(`bookmark translate: ${r.done} drafted${r.failed ? `, stopped: ${r.failed}` : ""}`); })
      .catch((error) => console.error(`bookmark translate: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => { drafting = false; });
  }
  draftKorean();
  // Queued bookmarks come off X in batches (removalDue). The request only goes out here; its answer is booked in xSearch's onAnswer.
  const removalTimer = setInterval(() => {
    xSearch.expire();
    const ids = removalDue(`${dataDir}/x-bookmarks.jsonl`, grokBotUsage);
    if (ids.length > 0) void xSearch.removeBookmarks(ids).catch((error: unknown) => console.error(`bookmark removal: ${error instanceof Error ? error.message : String(error)}`));
  }, 60_000);
  // Code tasks a restart cut off: their threads hear so (code_send resumes them).
  codeTasks.recover();
  void devServers.recover();
  // Dispatches (delegate_task) a restart cut off: their threads would otherwise wait forever for the task.done.
  for (const d of dispatches.takeInterrupted()) {
    if (orchestrator.threads.has(d.threadId)) orchestrator.submit("BackgroundTask", { type: TASK_DONE_EVENT, threadId: d.threadId, payload: { id: d.id, title: d.title, ok: false, text: d.text ?? "" } });
  }
  // Dispatches the last process suspended at a suspension point (or lost with a known session): they carry on in their own session.
  for (const d of dispatches.takeResumable()) {
    if (!orchestrator.threads.has(d.threadId) || taskControl === undefined || d.sessionId === undefined) {
      dispatches.abandon(d.id, "rhobot이 재시작돼서 파견이 도중에 끊겼어. 결과는 없으니 필요하면 다시 파견해라.");
      continue;
    }
    runningTasks.set(d.id, { id: d.id, title: d.title, threadId: d.threadId, at: Date.now() });
    console.error(`dispatch ${d.id}: resuming session ${d.sessionId} after the restart`);
    taskControl.resume({ id: d.id, threadId: d.threadId, title: d.title, sessionId: d.sessionId, ...(d.agentId === undefined ? {} : { agentId: d.agentId }) });
  }
  // Worktrees of threads archived while deploy layers waited (onArchive keeps those) go once the thread is gone and no layer waits.
  if (self) void sweepThreadWorktrees(runCommand, root, dataDir, (id) => orchestrator.threads.has(id) || pendingLayers(dataDir, id).length > 0)
    .then((removed) => { if (removed.length > 0) console.error(`worktree sweep: removed ${removed.join(", ")}`); })
    .catch((error: unknown) => console.error(`worktree sweep failed: ${error instanceof Error ? error.message : String(error)}`));
  // Deploy history rows stuck at "queued" whose commit already runs get their "succeeded" (the panel and deploys review read them).
  if (self) void settleStaleQueued(runCommand, process.cwd(), dataDir)
    .then((ids) => { if (ids.length > 0) console.error(`deploy history: settled ${ids.join(", ")}`); })
    .catch((error: unknown) => console.error(`deploy history settle failed: ${error instanceof Error ? error.message : String(error)}`));
  // Deploy results the supervisor left in its outbox become deploy.succeeded / deploy.failed events.
  // The good version moving is also when a waiting approval can start to conflict: those go back to their thread, reopened if it ended.
  let stacksCheckedOn: string | undefined;
  const checkStacks = (): void => {
    const good = readState(dataDir).good;
    if (!self || good === undefined || good === stacksCheckedOn) return;
    stacksCheckedOn = good;
    void bounceConflicts(runCommand, process.cwd(), dataDir, (id, note) => {
      const threadId = readDeployQueue(dataDir).find((item) => item.box === "pending" && item.id === id)?.threadId;
      if (threadId !== undefined) orchestrator.reviveThread(threadId);
      closeDeployApproval(id, "superseded", note);
    })
      .then((ids) => {
        if (ids.length > 0) console.error(`deploy approvals conflict with ${good.slice(0, 8)}, back to their threads: ${ids.join(", ")}`);
        return resumeDeployReviews(good);
      })
      .catch((error: unknown) => console.error(`deploy conflict check failed: ${error instanceof Error ? error.message : String(error)}`));
  };
  const outbox = setInterval(() => { checkStacks(); const rebatch = deliverOutcomes(dataDir, (input) => {
    const ok = input.type === "deploy.succeeded";
    if (ok) drive.deployDone();
    else stress.deployFailed(input.payload);
    const event = orchestrator.submit(SUPERVISOR_SOURCE, input);
    // A failure in an open thread is that thread's to fix and deploy again, so those waiting on it keep waiting.
    const { threadId: from, sha } = input.payload;
    if (from !== undefined && (ok || input.threadId === undefined)) scheduler.threadDone({ thread: from, what: ok ? "deploy.succeeded" : "deploy.failed", sha });
    return event;
  }, (id) => orchestrator.threads.has(id), (message) => console.error(message));
    if (rebatch) void coalesceQueue(runCommand, process.cwd(), dataDir, (message) => console.error(message));
  }, 3_000);
  // The plan's 5h / 7d windows (self_review_data limits, the budget line, drive's quota check): read off the API's own
  // rate-limit headers every 20 minutes, since the SDK reports them only near a limit. Logged on the first result and on a change of outcome.
  let quotaOk: boolean | undefined;
  const pollQuota = () =>
    probeQuota(oauthToken).then(
      (windows) => {
        for (const w of windows) budget.rateLimit(w);
        // The user can reset the plan early: what waits on the old reset time goes on now instead of days later.
        if (planLifted(budget.snapshot())) {
          orchestrator.poolLifted("claude");
          for (const s of scheduler.listAll()) {
            if (s.next === null || !s.text.startsWith(PLAN_WAIT)) continue;
            scheduler.run(s.threadId, s.id);
            scheduler.cancel(s.threadId, s.id);
            console.error(`the plan's limit lifted early; resumed ${s.threadId} (${s.id})`);
          }
        }
        if (quotaOk !== true) console.error(`quota: ${budget.snapshot().map((s) => `${s.type} ${s.percent}%`).join(", ")}`);
        quotaOk = true;
      },
      (error: unknown) => {
        if (quotaOk !== false) console.error(`quota probe failed: ${error instanceof Error ? error.message : String(error)}`);
        quotaOk = false;
      },
    );
  void pollQuota();
  const quotaTimer = setInterval(() => void pollQuota(), 20 * 60_000);
  // Feedback classifier (src/feedback): hourly, the router's decision model turns worded replies to initiatives into outcomes,
  // in batches.
  const feedbackClassifier = new FeedbackClassifier({
    classify: batchClassify,
    unanswered: () => drive.unanswered(30 * 60_000),
    record: (id, outcome) => { drive.feedback({ id, outcome, threadId: "" }); },
    transcript,
    logFile: `${dataDir}/feedback-classified.jsonl`,
  });
  const classifyTimer = setInterval(() => void feedbackClassifier.run(), 60 * 60_000);
  // Card news: once a week the important ones among the news notes come as one message in the channel that declared the "cards"
  // widget, with no agent turn (src/news/cards.ts). The timer only looks whether a drop is due.
  const newsCards = new NewsCards({
    newsDir: `${dataDir}/memory/news`,
    file: `${dataDir}/news-cards.json`,
    ...claudeCards({ oauthToken, model: () => "claude-opus-5-6", onStats: (stats) => usageLedger.record({ kind: "classifier", eventType: "news.cards", ...stats }) }),
    channel: () => orchestrator.threads.list().find((t) => orchestrator.threads.widget(t.id) === "cards")?.id,
    say: (id, message) => orchestrator.say(id, message),
    log: (message) => console.error(message),
  });
  if (settings.panel.enabled) void newsCards.run();
  const cardsTimer = setInterval(() => { if (settings.panel.enabled) void newsCards.run(); }, 10 * 60_000);
  // A to-do whose time comes near is told once in the main conversation, with no agent turn.
  const todoNudger = new TodoNudger({
    todos: () => userTodos(memory),
    kept: keep("todo-nudges"),
    say: (text) => {
      const id = mainThread();
      return id !== undefined && orchestrator.say(id, { text });
    },
  });
  const nudgeTimer = setInterval(() => {
    try {
      todoNudger.run();
    } catch (error) {
      console.error(`todo nudge: ${error instanceof Error ? error.message : String(error)}`);
    }
  }, 60_000);
  // A daily snapshot of the data directory off this machine (the relay's R2 account, or RHOBOT_BACKUP_DIR), so a dead disk is recoverable.
  const relayDir = fileURLToPath(new URL("../relay", import.meta.url));
  const stopBackups = startBackups({
    dataDir,
    dest: async () => backupDestination(backupEnv(),(await keyringStore().get(RELAY_SECRETS.url)) !== undefined),
    wrangler: (args, timeoutMs) => runWrangler(args, relayDir, timeoutMs),
    log: (message) => console.error(message),
    notify: ({ kind, state }) => void orchestrator.submit("Backup", { type: `backup.${kind}`, payload: state }),
  });
  fileWatcher.configure(settings.sources.files);
  watcher.configure(settings.sources.watch);
  jiraWatch.configure(settings.sources.jira);
  githubWatch.configure(settings.sources.github);
  fastmailWatch.configure(fastmailSource(settings.sources.fastmail, settings.mcpServers));
  // Answers to user requests get their thread from the request registry; unknown or repeated answers are dropped there.
  // closeDeployApproval: a stack layer's approval ends without the user's answer (included in a deploy above, stale or lost in
  // a restack): its staged deploy is dropped, the request closed and its Telegram buttons retired.
  function closeDeployApproval(id: string, why: "superseded" | "discarded", note: string): void {
    if (resolvePendingDeploy(dataDir, id, false, why) === undefined) return;
    void retireRequest(id, note);
    requests.close(id);
  }
  // One round of the AI review of a held approval, in the background: base..sha is the diff, carried the rounds before it.
  function startDeployReview({ approvalRequest, threadId, worktree, base, sha, carried }: { approvalRequest: string; threadId: string; worktree: string; base: string | undefined; sha: string; carried: ReviewRound[] }): void {
    const round = carried.length + 1;
    const waiting = () => readDeployQueue(dataDir).some((item) => item.box === "pending" && item.id === approvalRequest);
    reviewing.add(approvalRequest);
    void deployReviewer(runCommand, worktree, base, sha, carried).then((verdict) => {
      const open = waiting();
      console.error(`deploy review ${approvalRequest} ${sha.slice(0, 7)} round ${round}: safe=${verdict.safe} confidence=${verdict.confidence} findings=${verdict.findings.length}${open ? "" : " (already answered)"}`);
      if (!open) return;
      // A rebuttal: this round reviewed the same commit the last one did, so only the agent's written answer changed.
      const rebuttal = carried.at(-1)?.sha === sha;
      const logRound = (outcome: "approved" | "to-agent" | "to-user") => reviewLog.record({ id: approvalRequest, sha, threadId, round, safe: verdict.safe, confidence: verdict.confidence, findings: verdict.findings.length, outcome, rebuttal });
      if (reviewApproves(verdict)) {
        logRound("approved");
        reviewRounds.delete(threadId);
        requests.close(approvalRequest);
        heldApprovals.hold(threadId, approvalRequest);
        return;
      }
      const rounds = [...carried, { findings: verdict.findings, sha }];
      // A safe verdict with no findings that only falls short on confidence gives the agent nothing to fix or rebut:
      // sent to the agent it left the approval stuck at "AI 리뷰 중…", so it goes to the user at once.
      const nothingToAnswer = verdict.safe && verdict.findings.length === 0;
      if (nothingToAnswer || round >= REVIEW_MAX_ROUNDS || !orchestrator.threads.has(threadId)) {
        logRound("to-user");
        reviewRounds.delete(threadId);
        const dispute = round > 1 ? `rhobot과 ${round}라운드 핑퐁했는데 합의 못 했어. ` : "";
        askReleased(approvalRequest, nothingToAnswer
          ? `⚠️ AI 리뷰는 지적 없이 safe인데 확신이 ${verdict.confidence}/10이라 직접 승인해 줘: ${verdict.summary}`
          : `⚠️ ${dispute}AI 리뷰가 직접 확인해 달래(확신 ${verdict.confidence}/10): ${verdict.summary}\n${verdict.findings.map((f) => `• ${f}`).join("\n")}`);
        toThread(threadId, DEPLOY_REVIEWED_EVENT, { id: approvalRequest, sha, round, maxRounds: REVIEW_MAX_ROUNDS, escalated: true, ...verdict });
        return;
      }
      logRound("to-agent");
      reviewRounds.set(threadId, rounds);
      toThread(threadId, DEPLOY_REVIEWED_EVENT, { id: approvalRequest, sha, round, maxRounds: REVIEW_MAX_ROUNDS, escalated: false, ...verdict, next: "지적마다 코드로 확인해: 맞으면 고쳐 self_deploy, 틀리면 고치지 말고 같은 message와 review_reply(지적별 반박과 file:line 근거)로 self_deploy. 사용자에게 알리지 않는다." });
    }, (error: unknown) => {
      console.error(`deploy review ${approvalRequest} failed: ${error instanceof Error ? error.message : String(error)}`);
      reviewRounds.delete(threadId);
      if (waiting()) askReleased(approvalRequest, "⚠️ AI 리뷰가 실패해서 직접 승인이 필요해");
    });
  }
  // A held approval now needs the user: it is sent for the first time, with its buttons. The thread may have ended while the
  // review ran, and its journal carries the message, so it is reopened first.
  function askReleased(id: string, note: string): void {
    const request = requests.release(id);
    if (request === undefined) return;
    orchestrator.reviveThread(request.threadId);
    if (!orchestrator.say(request.threadId, askPayload(request, note))) console.error(`approval ${id} of thread ${request.threadId} needs the user but could not be sent; it waits in the panel`);
  }
  // A review runs in this process, so a restart (every deploy) loses it and its approval would wait forever: an approval
  // still held whose review left no verdict is reviewed again. The diff starts at the merge base: the good version may
  // have moved past what the layer was built on.
  async function resumeDeployReviews(good: string): Promise<void> {
    for (const item of unreviewedDeploys(readDeployQueue(dataDir), requests.all(), reviewLog.reviewed(), reviewing)) {
      const base = await runCommand("git", ["merge-base", good, item.sha], process.cwd());
      if (base.code !== 0 || reviewing.has(item.id)) continue;
      console.error(`deploy review ${item.id}: lost in a restart, started again`);
      startDeployReview({ approvalRequest: item.id, threadId: item.threadId, worktree: threadWorktree(dataDir, item.threadId), base: base.output.trim(), sha: item.sha, carried: reviewRounds.get(item.threadId) ?? [] });
    }
  }
  // When a thread's approvals settle, the highest approved layer still pending deploys and every layer below it closes as
  // included (the same as approving the top layer alone).
  function releaseDeployApprovals(threadId: string, ids: ReadonlySet<string>): void {
    const stack = pendingLayers(dataDir, threadId);
    const top = stack.findLastIndex((layer) => ids.has(layer.id));
    if (top < 0) return;
    if (resolvePendingDeploy(dataDir, stack[top]!.id, true) === undefined) return;
    for (const layer of stack.slice(0, top)) closeDeployApproval(layer.id, "superseded", "위 층 승인으로 함께 배포됨");
    void coalesceQueue(runCommand, process.cwd(), dataDir, (message) => console.error(message));
  }
  const resumedApprovals = heldApprovals.resume();
  if (resumedApprovals.length > 0) console.error(`deploy approvals held before the restart, taken up again: ${resumedApprovals.join(", ")}`);
  // false tells an interface its answer went to no open request (answered or closed elsewhere), so it need not show it as taken.
  const intake = createIntake(orchestrator, requests, (_source, accepted, keep) => {
    // A user's chat message moves the work boundary (drive.boundary) past the end of this conversation.
    if (OWNER_CHAT.has(accepted.type)) drive.userActive();
    // The user's answer to a self-deploy approval releases (or drops) the staged deploy; the agent still sees the answer.
    const answer = accepted.payload as { requestId?: unknown; choice?: unknown } | undefined;
    // The answer to a GitHub repo grant records it before the agent hears of it, so its retry already reads.
    if (accepted.type === "user.decision" && typeof answer?.requestId === "string") {
      githubGrants.resolve(answer.requestId, answer.choice === GRANT_CHOICES[0]);
      codeGrants.resolve(answer.requestId, answer.choice === GRANT_CHOICES[0]);
      codeNetwork.resolve(answer.requestId, answer.choice === NETWORK_CHOICES[0]);
      // An MCP server's confirmation is allowed here, from the user's answer, never from the model.
      elicitGate.resolve(answer.requestId, String(answer.choice));
      // A shared-prompt write (block, skill) from a thread that read third-party text runs only once the user approved that exact write.
      // The approved call rides on the answer, so a thread that lost the arguments (a handoff) retries them exactly instead of asking again.
      const sharedCall = sharedWriteApprovals.call(answer.requestId);
      if (sharedWriteApprovals.resolve(answer.requestId, answer.choice === SHARED_WRITE_CHOICES[0]) && answer.choice === SHARED_WRITE_CHOICES[0] && sharedCall !== undefined) (answer as Record<string, unknown>).approvedCall = sharedCall;
      // A PR approval pushes and opens it here, from the user's answer, never from the model; the outcome follows as code.shipped.
      codeTasks.resolveShip(answer.requestId, answer.choice === SHIP_CHOICES[0], (threadId, shipped) => toThread(threadId, CODE_SHIPPED_EVENT, shipped));
      void githubIssues.resolve(answer.requestId, answer.choice === ISSUE_CHOICES[0], (threadId, filed) => toThread(threadId, ISSUES_FILED_EVENT, filed));
      // A cleanup approval removes the worktrees here, from the user's answer; the agent hears the answer as usual.
      void codeTasks.resolveCleanup(answer.requestId, answer.choice === CLEANUP_CHOICES[0]).then((r) => Promise.all((r?.removed ?? []).map((id) => devServers.stop(id)))).catch((error: unknown) => console.error(`code cleanup failed: ${error instanceof Error ? error.message : String(error)}`));
    }
    const approved = answer?.choice === DEPLOY_CHOICES[0];
    const requestId = accepted.type === "user.decision" && typeof answer?.requestId === "string" ? answer.requestId : undefined;
    // The stack this answer belongs to, read before the answer takes its layer out of pending/.
    const answered = requestId === undefined ? undefined : readDeployQueue(dataDir).find((item) => item.box === "pending" && item.id === requestId);
    const stack = answered?.threadId === undefined ? [] : pendingLayers(dataDir, answered.threadId);
    const at = stack.findIndex((layer) => layer.id === requestId);
    // A stack layer's approval is debounced per thread: approvals pressed one after another (deploy 연타) become one deploy
    // of the highest approved layer once DEPLOY_SETTLE_MS pass without another, instead of one restart per layer.
    if (approved && answered !== undefined && answered.threadId !== undefined && requestId !== undefined) {
      heldApprovals.hold(answered.threadId, requestId);
      // The layers below are in this deploy whatever comes next (the highest approved layer wins), so their approvals close
      // now rather than after the settle window, and their buttons stop asking.
      for (const layer of stack.slice(0, Math.max(at, 0))) closeDeployApproval(layer.id, "superseded", "위 층 승인으로 함께 배포됨");
      // The agent has nothing to do on an approval (deploy.succeeded/failed follows), and waking a big thread for it cost
      // ~$1 a time (reviews/2026-12-07: user.decision 67 runs $72 in a week), so an approval stays out of the thread.
      return keep.only();
    }
    const pending = requestId === undefined ? undefined : resolvePendingDeploy(dataDir, requestId, approved);
    const good = readState(dataDir).good;
    // Approving a layer deploys every layer below with it: their approvals close as included. The layers above keep waiting.
    if (pending && approved) for (const layer of stack.slice(0, Math.max(at, 0))) closeDeployApproval(layer.id, "superseded", "위 층 승인으로 함께 배포됨");
    if (pending && approved) void coalesceQueue(runCommand, process.cwd(), dataDir, (message) => console.error(message));
    // A discard fixes the agent's worktree before the agent hears of it, so a rejected change cannot ride along with a later deploy:
    // the discarded layer's commits go, and the layers above are replayed onto its base (restack) and keep their approvals.
    if (pending && !approved && self && good !== undefined && pending.threadId !== undefined) {
      const worktree = threadWorktree(dataDir, pending.threadId);
      const base = pending.base ?? good;
      const above = at < 0 ? [] : stack.slice(at + 1);
      const fix = async () => {
        if (above.length === 0) return selfDiscard(runCommand, worktree, base);
        const shas = await selfRestack(runCommand, worktree, { base, sha: pending.sha }, above.map((layer) => layer.sha));
        if (shas === undefined) {
          for (const layer of above) closeDeployApproval(layer.id, "discarded", "아래 층을 버리다 충돌해 함께 버려짐");
          return;
        }
        above.forEach((layer, i) => restagePendingDeploy(dataDir, layer.id, { sha: shas[i]!, ...(i === 0 ? (pending.base === undefined ? {} : { base: pending.base }) : { base: shas[i - 1]! }) }));
      };
      fix()
        .catch((error: unknown) => console.error(`self-deploy discard: worktree not reset: ${error instanceof Error ? error.message : String(error)}`))
        .then(() => keep.event())
        // The request asks again, here or in the next process.
        .catch((error: unknown) => console.error(`self-deploy discard: not taken: ${error instanceof Error ? error.message : String(error)}`));
      return;
    }
    // The entered event goes back to the interface: TelegramDM keys its reply topic on the event id (an undefined here left every answer in the main chat).
    return keep.event();
  });
  const { submit } = intake;
  telegram?.start(submit);
  slack?.start(submit).catch((error: unknown) => console.error(`slack: ${error instanceof Error ? error.message : String(error)}`));
  discord?.start(submit).catch((error: unknown) => console.error(`discord: ${error instanceof Error ? error.message : String(error)}`));
  scheduler.start();
  drive.start();
  onLogLine = (line) => stress.line(line);
  stress.start();
  latency.start();
  void memory.warm().catch((error: unknown) => console.error(`memory: reading ahead failed: ${error instanceof Error ? error.message : String(error)}`));
  relay.start();
  // A deploy that changed relay/ also redeploys the Worker, in the background with the host's wrangler login.
  void relayAutoDeploy({
    relayDir: fileURLToPath(new URL("../relay", import.meta.url)),
    stateFile: `${dataDir}/relay-deploy.json`,
    configured: async () => (await keyringStore().get(RELAY_SECRETS.url)) !== undefined,
    log: (message) => console.error(message),
  }).then((result) => {
    // The socket opened before the deploy may still talk to the Durable Object running the old code: reconnect to the new one.
    if (result !== "deployed") return;
    relay.stop();
    relay.start();
  });
  /** The catalog as a thread would see it (core tools are stubs; only names and schemas are read), for the panel to list. */
  const listedTools = () => {
    const no = (): never => {
      throw new Error("the panel only lists tools");
    };
    const stub: AgentTools = { handoff: no, exit: no, startMessage: no, sendMessage: no, sendFile: no, react: no, sendSticker: no, schedule: no, listSchedules: no, cancelSchedule: no, listThreads: no, requestInput: no, requestDecision: no, showUi: no };
    return toolCatalog({ tools: stub, deps: toolDeps, threadId: "storybook" });
  };
  /** Read once: rhobot's own tools change only with a deploy. */
  let ownTools: { name: string; description: string; cli: boolean }[] | undefined;
  // The panel is the user's own door to the host: loopback only, and the token in this URL is the key.
  const panel = settings.panel.enabled
    ? await startPanel({
        keep,
        answered: (path, ms) => latency.answered(path, ms),
        webBuild: () => webBuild,
        uploadDir: `${dataDir}/uploads`,
        readMarks: new ReadMarks(`${dataDir}/panel-read.json`, (message) => console.error(message)),
        // Tweets linked in chat show in Korean; each translation is one small Haiku call, kept on disk by URL.
        linkPreviews: fileLinkPreviewStore(`${dataDir}/link-previews.json`, (() => {
          const translate = claudeTranslate({ oauthToken, onStats: (stats) => usageLedger.record({ kind: "classifier", eventType: "link.translate", ...stats }) });
          return async (text: string) => (isKorean(text) ? "" : (await translate([{ id: "t", text }]))["t"]?.trim() || undefined);
        })()),
        // Words picked out of a rhobot message get replies written for them; Haiku, one bare request each.
        quickReplies: claudeQuickReplies({ oauthToken, onStats: (stats) => usageLedger.record({ kind: "classifier", eventType: "panel.quick-replies", ...stats }) }),
        // The words of an unsent message rhobot would have to guess about; one Haiku request per pause in the typing.
        feedforward: claudeFeedforward({ oauthToken, onStats: (stats) => usageLedger.record({ kind: "classifier", eventType: "panel.feedforward", ...stats }) }),
        // Under the supervisor the panel takes a free port and the supervisor's proxy owns settings.panel.port.
        port: supervised ? 0 : settings.panel.port,
        // One token kept in the keychain, so the browser cookie survives service restarts; `pnpm panel` opens it.
        token: await (async () => {
          const stored = await keyringStore().get(SECRET_NAMES.panelToken);
          if (stored) return stored;
          const fresh = randomBytes(24).toString("base64url");
          await keyringStore().set(SECRET_NAMES.panelToken, fresh);
          return fresh;
        })(),
        deps: {
          inbox: () => orchestrator.inbox(),
          agents: () => agents.list().map((a) => ({ id: a.id, model: a.model, description: [a.description, agents.modelNote(a.model)].filter((s) => s !== undefined && s !== "").join(" / "), builtin: a.builtin, ...(a.tools === undefined ? {} : { tools: a.tools }) })),
          defaultAgent: () => agents.default,
          limits: () => budget.snapshot(),
          modelId: (name) => usageLedger.modelId(name),
          threads:() => { const parents = orchestrator.threadParents(); return orchestrator.threads.list().map((t) => ({ id: t.id, origin: t.origin, agent: t.agent, createdAt: t.createdAt, ...(parents.has(t.id) ? { parent: parents.get(t.id) as string } : {}),...(t.cause === undefined ? {} : { causeType: t.cause.type }),...(t.cause?.channel === true || orchestrator.threads.widget(t.id) !== undefined ? { channel: true } : {}),...(orchestrator.threads.widget(t.id) === undefined ? {} : { widget: orchestrator.threads.widget(t.id) as string }),...(t.auto ? { auto: true } : {}), ...(orchestrator.threads.lastActivity(t.id) === undefined ? {} : { lastActivity: orchestrator.threads.lastActivity(t.id) as string }), ...(usageObserver.usage(t.id) === undefined ? {} : { usageRatio: (usageObserver.usage(t.id) as { ratio: number }).ratio }), ...(() => { const r = orchestrator.threads.rollovers(t.id); return r && r.count > 0 ? { rollovers: r } : {}; })() })); },
          schedules: () => scheduler.listAll(),
          // A self-deploy approval carries its stack, so the page shows one question per stack and the user picks how far up to deploy.
          requests: () => {
            const open = requests.awaitingUser();
            if (!open.some((r) => r.question.startsWith("rhobot self-deploy"))) return open;
            const stacks = pendingStacks(dataDir);
            return open.map((r) => {
              const stack = stacks.find((layers) => layers.some((l) => l.id === r.id));
              if (stack === undefined) return r;
              const layers = stack.slice(0, stack.findIndex((l) => l.id === r.id) + 1).map((l) => {
                const own = requests.get(l.id);
                const held = own === undefined ? ("approved" as const) : own.held === true ? ("review" as const) : undefined;
                return { id: l.id, sha: l.sha, reason: l.reason, ...(l.stat === undefined ? {} : { stat: l.stat }), ...(held === undefined ? {} : { held }) };
              });
              return { ...r, layers };
            });
          },
          userTodos: () => userTodos(memory),
          calendar: calendarReader((name, args) => hub.callTool(name, args), { log: (m) => console.error(m) }),
          todoAdd: (title, when) => addTodo(memory, title, when),
          todoWhen: (path, when) => setTodoWhen(memory, path, when),
          todoDone: (path) => {
            if (!path.startsWith("todo/") || !memory.list("todo/").some((c) => c.path === path)) return false;
            memory.remove(path, "사용자가 패널에서 끝냄");
            return true;
          },
          answer: (id, text) => {
            const request = requests.get(id);
            const input = requests.answerInput(id, text);
            if (!request || !input) return false;
            if (request.kind === "decision" && !request.options?.includes(String((input.payload as { choice?: unknown }).choice))) return false;
            submit("Panel", input);
            void retireRequest(id, `패널에서 답함: ${String((input.payload as { choice?: unknown; text?: unknown }).choice ?? "")}`.trim());
            return true;
          },
          close: (id) => {
            const closed = requests.close(id);
            void retireRequest(id, "패널에서 닫음");
            resolvePendingDeploy(dataDir, id, false, "closed");
            return closed;
          },
          journal: (n) => orchestrator.journalTail(n),
          mcp: () => hub.status(),
          sources: () => [...fileWatcher.status(), ...watcher.status(), ...jiraWatch.status(), ...githubWatch.status(), ...fastmailWatch.status()],
          jira: async () => {
            const status = await jiraAuth.status();
            if (status.state !== "ok") return status;
            // Who is logged in; a slow or failed lookup leaves the panel without it rather than holding the page.
            const account = await Promise.race([jiraMcp.account().catch(() => undefined), new Promise<undefined>((r) => setTimeout(r, 3_000))]);
            return account === undefined ? status : { ...status, account };
          },
          conversation: (id) => orchestrator.threadLog(id),
          // Storybook. Grouped by the MCP server a thread sees the tool under (rhobot-core, rhobot-jira, ...).
          tools: () => listedTools().map((t) => ({ ...toolEntry(t), group: CORE_TOOLS.has(t.name) ? "core" : domainServer(t.name).replace(/^rhobot-/, "") })),
          toolbox: () => ({ own: (ownTools ??= listedTools().map((t) => ({ name: t.name, description: t.description, cli: ownDirectory(t.name) !== undefined }))), servers: hub.serverNames(), remote: hub.knownTools() }),
          // What's New: the weekly issues rhobot writes to the shared memory (whats-new-weekly skill), newest first.
          scrum,
          scrumSync,
          scrumSubmitted: submittedReader((name, args) => hub.callTool(name, args), { log: (m) => console.error(m) }),
          // The panel's Claude section: the cloud sessions remote_task started, with what their hooks pushed.
          remote: { sessions: () => remoteTasks.sessions(), transcript: (id) => remoteTasks.transcript(id), send: (id, text) => remoteTasks.send(id, text) },
          bookmarks: (page) => ({
            ...inboxBookmarks(`${dataDir}/x-bookmarks.jsonl`, { offset: page.offset, query: page.query, sort: (["new", "old", "author"] as const).find((s) => s === page.sort) ?? "saved", limit: 50 }),
            ...(page.offset === 0 ? { flow: bookmarkFlow(`${dataDir}/x-bookmarks.jsonl`, 30), grokBot: grokBotUsage.summary(30) } : {}),
          }),
          layout: (threadId) => layouts.get(threadId),
          bookmarkStamp: () => [bookmarkStamp(`${dataDir}/x-bookmarks.jsonl`), grokBotUsage.summary(30)],
          mail: () => fastmailWatch.inbox(),
          notes: noteTree(memory),
          projects: () => projects(memory),
          whatsNew: () => {
            const dir = `${dataDir}/memory/rhobot/whats-new`;
            if (!existsSync(dir)) return [];
            return readdirSync(dir)
              .filter((n) => n.endsWith(".md") && n !== "index.md")
              .sort()
              .reverse()
              .map((n) => ({ path: `rhobot/whats-new/${n}`, text: readFileSync(`${dir}/${n}`, "utf8") }));
          },
          followers: () => {
            const dir = `${dataDir}/followers/days`;
            if (!existsSync(dir)) return [];
            return readDays(readdirSync(dir).filter((n) => n.endsWith(".json")).map((name) => ({ name, text: readFileSync(`${dir}/${name}`, "utf8") })));
          },
          threadTitle: (id) => {
            if (threadTitles.has(id)) return threadTitles.get(id);
            const log = orchestrator.threadLog(id)?.log;
            const title = log === undefined ? undefined : titleOf(log);
            if (title !== undefined) {
              threadTitles.set(id, title);
              keptTitles.set(id, title);
            }
            return title;
          },
          // A thread's topic is fixed when it is split off, so it is read from the log once and cached like its title.
          threadTopic: (id) => {
            if (threadTopics.has(id)) return threadTopics.get(id) ?? undefined;
            const log = orchestrator.threadLog(id)?.log;
            if (log === undefined || log.length === 0) return undefined;
            const topic = topicOf(log);
            threadTopics.set(id, topic ?? null);
            keptTopics.set(id, topic ?? null);
            return topic;
          },
          uiAction: (threadId, action) => {
            if (!orchestrator.threads.has(threadId)) return false;
            orchestrator.submit("Panel", { type: "ui.action", threadId, payload: action });
            return true;
          },
          uiEdit: (threadId, message) => {
            if (!orchestrator.threads.has(threadId)) return false;
            orchestrator.threads.recordUi(threadId, message);
            return true;
          },
          endedThreads: () => orchestrator.endedThreads(60, TOPIC_LINGER_MS),
          closeThread: (id) => orchestrator.closeThread(id),
          toolCalls: async (id, since) => {
            // Every session the thread ran on, so turns from before a rollover keep their calls; a later session wins an event both hold.
            // A running turn's session (a new thread's first, or one after a handoff) is recorded only when the turn ends: read it live too.
            const live = agentBackend?.liveSession?.(id);
            const sessions = orchestrator.threadLog(id)?.sessions ?? [];
            const all = live === undefined || sessions.some((x) => x.sessionId === live.sessionId) ? sessions : [...sessions, live];
            return mergedToolCalls(id, all.flatMap((s) => {
              const sessionId = s.sessionId;
              return sessionId === undefined ? [] : [{ id: sessionId, stamp: transcriptStamp(sessionId, agentCwd), read: async () => agentBackend?.toolCalls?.(sessionId, s.backend) }];
            }), since);
          },
          dispatches: () => dispatches.list(),
          mainThread: mainThreads,
          dispatchCalls: async (id) => {
            const d = dispatches.get(id);
            if (d?.sessionId === undefined) return [];
            return (await agentBackend?.toolCalls?.(d.sessionId, d.backend))?.get(id) ?? [];
          },
          codeTasks: () => codeTasks.list().map((t) => ({ id: t.id, threadId: t.threadId, title: t.title, startedAt: t.startedAt, running: t.state === "running", ...(t.progress === undefined ? {} : { progress: t.progress }) })),
          devPort: (key) => devServers.port(key),
          codeTaskStamp: (id) => {
            const t = codeTasks.get(id);
            return t?.sessionId === undefined ? undefined : transcriptStamp(t.sessionId, t.dir);
          },
          codeTaskCalls: async (id) => {
            const t = codeTasks.get(id);
            return t?.sessionId === undefined ? [] : ((await sessionToolCalls(t.sessionId, t.dir, true)).get("") ?? []);
          },
          busy: () => orchestrator.busyThreads(),
          composing: (id) => {
            const origin = orchestrator.threads.origin(id);
            if (origin?.interface !== WEB_CHAT) return false;
            return webChat.composing(origin.address, id);
          },
          // A new chat opens its WebChat thread here, so the first message cannot be routed into some other thread.
          // Its agent is the router's pick for the first message.
          chatSent: (id) => orchestrator.known(`web:${id}`)?.threadId,
          chatSend: async (to, text, agent, todo, id) => {
            const chatId = webChat.newAddress();
            // Repos mentioned as @owner/repo ride along in the payload, so the thread knows which repositories are meant.
            // Threads mentioned as #id ride along the same way, so a message can point at another thread without a panel link.
            // A message opened from a to-do names its memory note (payload.todo), so the thread reads it and deletes it once done.
            const mentions = [...repoMentions(text), ...threadMentions(text)];
            const extra = { ...(mentions.length === 0 ? {} : { mentions }), ...(todo === undefined ? {} : { todo }) };
            const opening = { id: `chat-${chatId}`, type: "webchat.message", source: WEB_CHAT, payload: { chatId, text, ...extra }, createdAt: new Date().toISOString() };
            // Writing into an ended thread reopens it: the same thread and session pick up where they left off.
            const reopened = "threadId" in to && !orchestrator.threads.has(to.threadId) && orchestrator.reviveThread(to.threadId);
            // A plain new chat is the web main conversation: it goes there while one is open, and otherwise becomes it.
            // An ended web main conversation is revived rather than replaced, so its history carries on.
            const webMain = "newThread" in to && to.fresh !== true ? (webMainThread() ?? (webMainId !== undefined && orchestrator.reviveThread(webMainId) ? webMainId : undefined)) : undefined;
            const threadId = webMain ?? ("threadId" in to && orchestrator.threads.has(to.threadId) ? to.threadId : (await orchestrator.openThread({ interface: WEB_CHAT, address: chatId }, opening)).id);
            if ("newThread" in to && to.fresh !== true && webMain === undefined) setWebMainThread(threadId);
            // Reopened on another agent: the next event hands the old session off (compacted) and goes on in a new one on that agent.
            if (reopened && agent !== undefined && agent !== orchestrator.threads.agent(threadId) && agents.list().some((a) => a.id === agent)) orchestrator.threads.setAgent(threadId, agent);
            const origin = orchestrator.threads.origin(threadId);
            submit(WEB_CHAT, { ...(id === undefined ? {} : { id: `web:${id}` }), type: "webchat.message", threadId, payload: { chatId: origin?.interface === WEB_CHAT ? origin.address : chatId, text, ...extra, ...(reopened ? { reopened: true } : {}) } });
            return threadId;
          },
          // Mention candidates: the gh login's repos (cached for 10 minutes) plus every repo already allowed for reading.
          githubRepos: async () => {
            if (!repoCache || Date.now() - repoCache.at > 10 * 60_000) repoCache = { at: Date.now(), repos: await githubReads.repos().catch(() => repoCache?.repos ?? []) };
            const seen = new Set(repoCache.repos.map((r) => r.toLowerCase()));
            return [...repoCache.repos, ...githubGrants.list().filter((r) => !seen.has(r))];
          },
          deploy: () => readState(dataDir),
          // The Git card works on the checkout this code runs from (a release worktree of the repo, sharing its refs), as
          // the self-deploys do; only under the supervisor, which owns pushing main.
          git: self ? { status: (marks) => gitStatus(runCommand, root, { node: process.execPath, marks }), show: (sha) => gitShow(root, sha), push: (request) => gitPush(runCommand, process.execPath, root, request) } : undefined,
          // A deploy.* event that went to the router names the thread it landed in, read back from the event journal.
          deployHistory: () => {
            const history = readDeployHistory(dataDir, 30);
            const routed = orchestrator.destinations(new Set(history.flatMap((r) => (r.eventId === undefined ? [] : [r.eventId]))));
            return { queue: readDeployQueue(dataDir), history: history.map((r) => (r.eventId !== undefined && routed.has(r.eventId) ? { ...r, routedTo: routed.get(r.eventId) as string } : r)) };
          },
          // The Status page's deploy/discard on a waiting layer: an open request is answered as a press would; a lost one
          // (its thread closed, or a restart) still releases or drops the staged deploy.
          deployDecide: (id, approve) => {
            const item = readDeployQueue(dataDir).find((q) => q.box === "pending" && q.id === id);
            if (item === undefined) return false;
            const choice = DEPLOY_CHOICES[approve ? 0 : 1];
            const input = requests.get(id) === undefined ? undefined : requests.answerInput(id, choice);
            if (input !== undefined) submit("Panel", input);
            else if (!approve) closeDeployApproval(id, "discarded", "패널에서 버림");
            else if (item.threadId !== undefined) heldApprovals.hold(item.threadId, id);
            else {
              if (resolvePendingDeploy(dataDir, id, true) === undefined) return false;
              void coalesceQueue(runCommand, process.cwd(), dataDir, (message) => console.error(message));
            }
            void retireRequest(id, `패널에서 답함: ${choice}`);
            return true;
          },
          mcpLogin,
          jiraLogin: new JiraLogin({ auth: jiraAuth, sites: () => jiraMcp.sites(), reset: () => jiraMcp.forget() }),
          geminiApp: { loginState: geminiApp.loginState, login: geminiApp.login, complete: geminiApp.complete },
        },
      })
    : undefined;
  if (panel) console.error(`panel: ${panel.url}`);

  // Manual test input: each stdin line becomes an event of type "stdin".
  const lines = createInterface({ input: process.stdin });
  lines.on("line", (line) => {
    const answer = parseAnswer(line);
    if (!answer) return void submit("Console", { type: "stdin", payload: line });
    const input = requests.answerInput(answer.id, answer.text);
    if (input) submit("Console", input);
    else console.error(`no open request ${answer.id}`);
  });

  // launchd stops the service with SIGTERM; a terminal stops it with SIGINT. Both shut down cleanly.
  const shutdown = async () => {
    heldApprovals.flush();
    clearInterval(outbox);
    clearInterval(quotaTimer);
    clearInterval(classifyTimer);
    clearInterval(cardsTimer);
    clearInterval(nudgeTimer);
    clearInterval(removalTimer);
    newsCards.stop();
    stopBackups();
    lines.close();
    telegram?.stop();
    discord?.stop(); slack?.stop();
    relay.stop();
    scheduler.stop();
    drive.stop();
    stress.stop();
    latency.stop();
    requests.stop();
    codeTasks.stopping();
    await devServers.stopping();
    await plugins.stop();
    settingsWatcher.close();
    fileWatcher.stop();
    watcher.stop();
    jiraWatch.stop();
    githubWatch.stop();
    fastmailWatch.stop();
    await panel?.close();
    await orchestrator.stop();
    await hub.stop();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  // The supervisor's handover: stop taking new work, finish what runs, leave the rest journaled for the next process.
  drainNow = async (withinMs) => {
    // Everything still serves here: a long tool call ends in the process that started it, and nobody waits for it.
    await untilCalm(() => taskControl?.callSince(), withinMs - DRAIN_RESERVE_MS);
    heldApprovals.flush();
    clearInterval(outbox);
    clearInterval(quotaTimer);
    clearInterval(classifyTimer);
    clearInterval(cardsTimer);
    clearInterval(nudgeTimer);
    clearInterval(removalTimer);
    newsCards.stop();
    stopBackups();
    lines.close();
    telegram?.stop();
    discord?.stop(); slack?.stop();
    // The next process connects its own; the relay lets the newer connection replace this one anyway.
    relay.stop();
    scheduler.stop();
    drive.stop();
    stress.stop();
    latency.stop();
    settingsWatcher.close();
    fileWatcher.stop();
    watcher.stop();
    jiraWatch.stop();
    githubWatch.stop();
    fastmailWatch.stop();
    // Turns and dispatches stop at their next suspension point (between tool calls) and go on from there in the next process.
    // One that does not get there in time is cut with the process and replays from its recorded session.
    await Promise.race([Promise.all([orchestrator.drain(), taskControl?.suspendAll()]), new Promise((resolve) => setTimeout(resolve, DRAIN_TIMEOUT_MS))]);
    requests.stop();
    codeTasks.stopping();
    await devServers.stopping();
    await plugins.stop();
    // Tell the supervisor the work is done so it holds requests at the proxy, then wait for its go before the panel closes
    // (an older supervisor never answers, hence the cap).
    intake.close();
    send({ type: "drained" });
    await Promise.race([exitAsked, new Promise((resolve) => setTimeout(resolve, EXIT_WAIT_MS))]);
    await panel?.close();
    await hub.stop();
    process.exit(0);
  };
  send({ type: "active", port: panel?.port ?? 0, stores: true });
};

let drainNow: ((withinMs: number) => Promise<void>) | undefined;
let activating: Promise<void> | undefined;
if (supervised) {
  process.on("message", (message: { type?: string; t?: unknown; d?: unknown; ack?: unknown; n?: unknown; build?: unknown; dir?: unknown; withinMs?: unknown }) => {
    // A Discord gateway dispatch from the supervisor, which holds the connection across deploys, and the dispatch until it is on disk here.
    if (message.type === "discord" && typeof message.t === "string") {
      const { t, d, ack, n } = message;
      const take = (): void =>
        void discord?.dispatch(t, d, ack === 5 || ack === 6 ? ack : undefined).then(
          () => typeof n === "number" && send({ type: "stored", n }),
          (error: unknown) => {
            console.error(`discord: ${t} not taken, tried again: ${error instanceof Error ? error.message : String(error)}`);
            setTimeout(take, 5_000).unref();
          },
        );
      take();
    }
    else if (message.type === "web") webBuild = typeof message.build === "string" ? message.build : undefined;
    else if (message.type === "prompts" && typeof message.dir === "string") usePrompts(message.dir);
    else if (message.type === "exit") exitRequested?.();
    else if (message.type === "activate") activating ??= activate();
    // A supervisor from before withinMs kills at 150 s: no time to wait before the drain.
    else if (message.type === "drain") void (activating ?? Promise.resolve()).then(() => drainNow?.(typeof message.withinMs === "number" ? message.withinMs : DRAIN_RESERVE_MS));
  });
}
if (standby && supervised) send({ type: "standby" });
else activating = activate();
