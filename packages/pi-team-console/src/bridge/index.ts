import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";

import type { ExtensionAPI, ExtensionTheme, ToolRenderResultOptions } from "@oh-my-pi/pi-coding-agent";
import { Type } from "@oh-my-pi/omptype/typebox";

import { createControlCommands, isControlMessage, runControlMessage } from "pi-discord-remote/extensions/control-commands.ts";
import type { ControlCommand, ControlEnv } from "pi-discord-remote/extensions/control-commands.ts";
import { beginSessionTransition } from "pi-agentic-team/src/session-transition.ts";

import { consoleDir, consolePaths } from "../config.ts";
import { teamRegistrySource } from "../hub/registry.ts";
import { MAX_IMAGE_BYTES, sniffImage } from "../image.ts";
import { STATUS_ITEMS_MAX } from "../protocol.ts";
import { MAX_MODEL_OPTIONS, parseModelPreset } from "../model-picker.ts";
import { allowsModelSwitch, isModelSwitchList, webModelArgs } from "../model-switch.ts";
import { summariseWorklist, type TaskSummary } from "./tasks.ts";
import type { AgentStatus, ModelReply, ModelRequest, PromptFromWeb, SessionCloseReply, StatusItem, TaskItem } from "../protocol.ts";
import { tmuxHint } from "../tmux.ts";
import { BridgeClient } from "./client.ts";
import { createModelCatalogRefresher } from "./model-catalog.ts";
import { currentPreset, modelOption, modelRef, pickerModels, thinkingLevels } from "./model-options.ts";
import { isSubagentTool } from "../subagent-model.ts";
import { NativeSubagents } from "./native-subagents.ts";
import { renderCallText, renderResultText, textRows } from "./render.ts";
import type { Style, WebTool } from "./render.ts";
import { classifyForeignUserText, customNoteText, formatLimit, formatWebPrompt, noteBody, toolDetail, toolLabel } from "./format.ts";

const JOB_REQUEST_CHANNEL = "pi-background-jobs:request:v1";
const JOB_RESPONSE_CHANNEL = "pi-background-jobs:response:v1";
const JOB_REQUEST_SCHEMA = "pi-background-jobs.extension-request.v1";
const JOB_RESPONSE_SCHEMA = "pi-background-jobs.extension-response.v1";
const WATCH_REQUEST_CHANNEL = "pi-watch:request:v1";
const WATCH_RESPONSE_CHANNEL = "pi-watch:response:v1";
const WATCH_REQUEST_SCHEMA = "pi-watch.extension-request.v1";
const WATCH_RESPONSE_SCHEMA = "pi-watch.extension-response.v1";
const WORKLIST_REQUEST_CHANNEL = "pi-worklist:request:v1";
const WORKLIST_CHANGED_CHANNEL = "pi-worklist:changed:v1";
/** pi-compact-at is optional; the console only talks to it over pi.events. */
const COMPACT_REQUEST_CHANNEL = "pi-compact-at:request:v1";
const COMPACT_RESPONSE_CHANNEL = "pi-compact-at:response:v1";
const COMPACT_CHANGED_CHANNEL = "pi-compact-at:changed:v1";
const COMPACT_TRIGGERED_CHANNEL = "pi-compact-at:triggered:v1";
const COMPACT_REQUEST_SCHEMA = "pi-compact-at.extension-request.v1";
const COMPACT_RESPONSE_SCHEMA = "pi-compact-at.extension-response.v1";
/** How long a "limit reached" notice stays valid for the compaction it announces. */
const LIMIT_TRIGGER_TTL_MS = 10_000;
const STATUS_TIMEOUT_MS = 500;
/**
 * After a session start the jobs and watch extensions may not have set up their session yet (they answer with an
 * error until they have), so the first count is retried at these delays until both have answered twice.
 * Exported so tests can shorten them.
 */
export const STARTUP_COUNT_RETRY_MS: number[] = [500, 1500, 4000, 10_000, 20_000];
/**
 * OMP reports no model or thinking-level change event, and has no subagent events: while connected the bridge
 * compares both, and reads the session's background subagent jobs, at this interval. Exported so tests can shorten it.
 */
export const STATUS_POLL_MS = { value: 3000 };
const TOKEN_PUSH_MS = 2000;
/**
 * One bridge per process. Two copies of this extension can load in one omp (the installed plugin and the
 * session launcher's `-e` path of another checkout); only the first main session's copy connects, until it shuts down.
 */
const OWNER_KEY = Symbol.for("pi-team-console.bridge-owner");

const WEB_COMMANDS = createControlCommands({
	prefix: "/",
	interrupt: "stop",
	include: ["help", "model", "thinking", "compact", "interrupt"],
});

/**
 * Agents kept writing the card's content again as an ordinary reply right after the call (in a
 * measured session, 7 of 9 cards were followed by a text sharing 40 to 70 percent of the card's
 * words), so the rule says what the card is, what to put in it and what the reply may be.
 */
const CARD_IS_THE_MESSAGE =
	"The card IS your message: the person reads its title and details right in the chat. Put everything you want them to read in `details`, " +
	"and after this call write at most one short line (for example what you will do next), or nothing. " +
	"Do not restate, summarize or continue the card's content in a following message, even in other words, and do not explain how tagging works to them.";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyCtx = any;

export default function piTeamConsole(pi: ExtensionAPI): void {
	let ctxRef: AnyCtx | null = null;
	let sessionId: string | null = null;
	let client: BridgeClient | null = null;
	let enabled = false;
	let busy = false;
	/** Blocking prompts OMP reports (tool approvals, the plan review) still open, by id. Only their presence is mirrored. */
	const openPrompts = new Set<string>();
	let activity: string | null = null;
	/** Set from the moment compaction starts until it ends, whatever triggered it. */
	let compacting = false;
	/** Why the running automatic compaction started, for its start note; undefined for one started by hand. */
	let autoCompactReason: string | undefined;
	/** The /compact command already told the user, so the start event does not say it again. */
	let compactAnnounced = false;
	/** The pi-compact-at limit: a number, null for "available, none set", undefined when it is not loaded (or has not answered yet). */
	let compactAt: number | null | undefined;
	/** The limit that is about to cause a compaction, so its start note can say why. */
	let limitTrigger: { limit: number; tokens: number; at: number } | undefined;
	/** True when the limit in force is the default from pi-compact-at's file, not this session's own. */
	let compactAtDefault = false;
	type CompactAtReply = { ok: boolean; message?: string; result?: { limit?: unknown; source?: unknown }; error?: string };
	const pendingCompactAt = new Map<string, (reply: CompactAtReply | undefined) => void>();
	let jobs = 0;
	let watches = 0;
	let jobItems: StatusItem[] = [];
	let watchItems: StatusItem[] = [];
	/** OMP's native subagents: foreground `task` calls and background task jobs. */
	const subagents = new NativeSubagents((toolCallId, models) => client?.send({ type: "toolModels", toolCallId, models }));
	let tokenPushTimer: NodeJS.Timeout | undefined;
	/** Retries of the first job/watch count after a session start (see settleCounts). */
	let settleTimer: NodeJS.Timeout | undefined;
	/** The model/thinking/subagent poll (see STATUS_POLL_MS), a timer of the session's ctx. */
	let pollTimer: { ctx: AnyCtx; timer: unknown } | undefined;
	/** Model and thinking level as last sent to the hub, to notice changes OMP does not announce. */
	let publishedModel = "";
	let tasks = 0;
	let tasksDone = 0;
	let taskBreakdown: TaskSummary["breakdown"];
	let worklistTaskDetails: TaskSummary["details"];
	let taskItems: TaskItem[] = [];
	const refreshModelCatalog = createModelCatalogRefresher();
	let applyingModel = false;
	let closingSession = false;
	let releaseShutdown: (() => void) | undefined;
	let epoch = 0;
	/** Texts we injected from the web, so message_end does not echo them back as terminal input. */
	const injected: string[] = [];
	let responseUnsubscribers: Array<() => void> = [];
	const pendingStatus = new Map<string, (tasks: Array<Record<string, unknown>> | undefined) => void>();
	let toolRegistered = false;
	const WEB_TOOL_NAMES = ["web_send_image", "web_request_review", "web_highlight", "web_list_users"];
	/** The main agent of an omp process; subagent sessions (which load every extension too) never connect. */
	let isMain = false;
	/** Identity of this copy, for the process-wide owner slot. */
	const self = {};

	function claimProcess(): boolean {
		const owner = Reflect.get(globalThis, OWNER_KEY);
		if (owner !== undefined && owner !== self) return false;
		Reflect.set(globalThis, OWNER_KEY, self);
		return true;
	}

	// ── status ────────────────────────────────────────────────────────────────

	function currentStatus(): AgentStatus {
		const ctx = ctxRef;
		// null: omp says the size is unknown (right after compaction, until the next response). It has to be
		// sent, because the hub merges updates and would otherwise keep showing the pre-compaction figure.
		let contextPercent: number | null | undefined;
		let contextTokens: number | null | undefined;
		let contextWindow: number | undefined;
		try {
			const usage = ctx?.getContextUsage?.();
			if (usage && typeof usage.contextWindow === "number") {
				contextPercent = typeof usage.percent === "number" ? Math.round(usage.percent) : null;
				contextTokens = typeof usage.tokens === "number" ? Math.round(usage.tokens) : null;
			}
			if (typeof usage?.contextWindow === "number" && usage.contextWindow > 0) contextWindow = Math.round(usage.contextWindow);
		} catch {
			// Context usage is best-effort.
		}
		const { model, thinking } = modelState();
		publishedModel = `${model ?? ""}|${thinking ?? ""}`;
		// Compaction spends tokens and can run while no turn is active, so it reads as working.
		return {
			modelPicker: true,
			modelSwitchPolicy: true,
			sessionClose: !!ctx && canRequestShutdown(ctx),
			busy: working(),
			waitingForInput: openPrompts.size > 0,
			activity: compacting ? "compacting context…" : activity,
			...(model ? { model } : {}),
			...(thinking ? { thinking } : {}),
			...(contextPercent !== undefined ? { contextPercent } : {}),
			...(contextTokens !== undefined ? { contextTokens } : {}),
			...(contextWindow !== undefined ? { contextWindow } : {}),
			...(compactAt !== undefined ? { compactAt } : {}),
			// Sent as false too: the hub merges updates, so an omitted field would keep showing "default".
			...(compactAt !== undefined ? { compactAtDefault: compactAt !== null && compactAtDefault } : {}),
			jobs,
			watches,
			subagents: subagents.count,
			tasks,
			tasksDone,
			taskBreakdown: taskBreakdown ?? null,
			worklistTaskDetails: worklistTaskDetails ?? null,
			taskItems,
			jobItems,
			watchItems,
			subagentItems: subagents.items(),
		};
	}

	function modelState(): { model?: string; thinking?: string } {
		const ctx = ctxRef;
		const model = ctx?.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
		const thinking = pi.getThinkingLevel();
		return { ...(model ? { model } : {}), ...(thinking ? { thinking } : {}) };
	}

	/** OMP announces no model or thinking change (a terminal /model, a model role switch): compare with what was sent. */
	function pushIfModelChanged(): void {
		const { model, thinking } = modelState();
		if (`${model ?? ""}|${thinking ?? ""}` !== publishedModel) pushStatus();
	}

	/** One poll tick: unannounced model changes and the session's background subagent jobs. */
	function pollStatus(): void {
		const ctx = ctxRef;
		if (!enabled || !ctx) return;
		if (subagents.jobs(ctx.getAsyncJobSnapshot())) pushStatus();
		else pushIfModelChanged();
	}

	const clip = (value: unknown, max = 80): string => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "");

	/** A turn or a compaction is running. */
	const working = (): boolean => busy || compacting;

	function pushStatus(): void {
		if (client?.connected) client.sendStatus();
	}

	function queryStatus(requestChannel: string, schema: string): Promise<Array<Record<string, unknown>> | undefined> {
		const requestId = randomUUID();
		return new Promise((resolveQuery) => {
			const timer = setTimeout(() => {
				pendingStatus.delete(requestId);
				resolveQuery(undefined);
			}, STATUS_TIMEOUT_MS);
			timer.unref();
			pendingStatus.set(requestId, (list) => {
				clearTimeout(timer);
				pendingStatus.delete(requestId);
				resolveQuery(list);
			});
			try {
				pi.events.emit(requestChannel, { schema_version: schema, request_id: requestId, operation: "status", payload: {} });
			} catch {
				clearTimeout(timer);
				pendingStatus.delete(requestId);
				resolveQuery(undefined);
			}
		});
	}

	/** Reads the session's worklist (pi-worklist answers on the bus); true when the displayed summary changes. */
	function refreshTasks(): boolean {
		if (!sessionId) return false;
		let summary: TaskSummary | null | undefined;
		// pi.events dispatches synchronously; no answer means pi-worklist is not loaded.
		pi.events.emit(WORKLIST_REQUEST_CHANNEL, {
			sessionId,
			respond: (data: unknown) => { if (summary === undefined) summary = summariseWorklist(data) ?? null; },
		});
		if (summary === undefined) return false;
		const open = summary?.open ?? 0;
		const done = summary?.done ?? 0;
		const items = summary?.items ?? [];
		// A dependency outside the preview can change the counts without changing any visible row.
		if (open === tasks && done === tasksDone && JSON.stringify(summary?.breakdown) === JSON.stringify(taskBreakdown)
			&& JSON.stringify(items) === JSON.stringify(taskItems)
			&& JSON.stringify(summary?.details) === JSON.stringify(worklistTaskDetails)) return false;
		tasks = open;
		tasksDone = done;
		taskBreakdown = summary?.breakdown;
		worklistTaskDetails = summary?.details;
		taskItems = items;
		return true;
	}

	/** Asks pi-compact-at; undefined when it is not loaded (or not ready), which is normal. */
	function askCompactAt(operation: "status" | "set", extra: Record<string, unknown> = {}): Promise<CompactAtReply | undefined> {
		const requestId = randomUUID();
		return new Promise((resolveAsk) => {
			const timer = setTimeout(() => {
				pendingCompactAt.delete(requestId);
				resolveAsk(undefined);
			}, STATUS_TIMEOUT_MS);
			timer.unref();
			pendingCompactAt.set(requestId, (reply) => {
				clearTimeout(timer);
				pendingCompactAt.delete(requestId);
				resolveAsk(reply);
			});
			try {
				pi.events.emit(COMPACT_REQUEST_CHANNEL, { schema_version: COMPACT_REQUEST_SCHEMA, request_id: requestId, operation, ...extra });
			} catch {
				clearTimeout(timer);
				pendingCompactAt.delete(requestId);
				resolveAsk(undefined);
			}
		});
	}

	/** Takes the limit in force from the extension: a sane token count, or null for none, and where it came from. True when it changed. */
	function takeCompactAt(limit: unknown, source?: unknown): boolean {
		const next = limit === null ? null : typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0 ? limit : undefined;
		if (next === undefined) return false;
		const fromDefault = next !== null && source === "default";
		if (next === compactAt && fromDefault === compactAtDefault) return false;
		compactAt = next;
		compactAtDefault = fromDefault;
		return true;
	}

	/** True when both status APIs answered. `probe`: also look for pi-compact-at, which is only worth asking after a session start. */
	async function refreshCounts(probe = false): Promise<boolean> {
		if (!enabled) return false;
		const myEpoch = epoch;
		const tasksChanged = refreshTasks();
		const [jobList, watchList, limitReply] = await Promise.all([
			queryStatus(JOB_REQUEST_CHANNEL, JOB_REQUEST_SCHEMA),
			queryStatus(WATCH_REQUEST_CHANNEL, WATCH_REQUEST_SCHEMA),
			probe || compactAt !== undefined ? askCompactAt("status") : Promise.resolve(undefined),
		]);
		if (myEpoch !== epoch || !enabled) return false;
		let changed = tasksChanged;
		if (ctxRef && subagents.jobs(ctxRef.getAsyncJobSnapshot())) changed = true;
		if (limitReply?.ok && takeCompactAt(limitReply.result?.limit, limitReply.result?.source)) changed = true;
		if (jobList) {
			const running = jobList.filter((task) => task.status === "running");
			const items = running.slice(0, STATUS_ITEMS_MAX).map((task) => ({ name: clip(task.name) || "(unnamed job)" }));
			if (running.length !== jobs || JSON.stringify(items) !== JSON.stringify(jobItems)) {
				jobs = running.length;
				jobItems = items;
				changed = true;
			}
		}
		if (watchList) {
			const running = watchList.filter((watch) => watch.status === "running");
			const items = running.slice(0, STATUS_ITEMS_MAX).map((watch) => {
				const every = typeof watch.every_seconds === "number" ? ` every ${watch.every_seconds}s` : "";
				return { name: clip(watch.name) || "(unnamed watch)", detail: `${String(watch.mode ?? "watch")}${every}` };
			});
			if (running.length !== watches || JSON.stringify(items) !== JSON.stringify(watchItems)) {
				watches = running.length;
				watchItems = items;
				changed = true;
			}
		}
		if (changed) pushStatus();
		return Boolean(jobList && watchList);
	}

	/** Keeps asking after a session start until both APIs have answered twice (see STARTUP_COUNT_RETRY_MS). */
	function settleCounts(): void {
		const myEpoch = epoch;
		let answered = 0;
		const attempt = (index: number): void => {
			const delay = STARTUP_COUNT_RETRY_MS[index];
			if (delay === undefined) return;
			settleTimer = setTimeout(() => {
				if (myEpoch !== epoch || !enabled) return;
				void refreshCounts(true).then((both) => {
					answered = both ? answered + 1 : 0;
					// pi-compact-at may simply not be loaded, so its silence only ends the retries with the schedule.
					if (answered < 2 || compactAt === undefined) attempt(index + 1);
				});
			}, delay);
			settleTimer.unref();
		};
		attempt(0);
	}

	// Subscriptions live while the bridge runs and are released when it stops.
	function subscribeBus(): void {
		unsubscribeBus();
		const respond = (schema: string, key: "tasks" | "watches") => (event: AnyCtx) => {
			if (event?.schema_version !== schema || event?.operation !== "status") return;
			const settle = pendingStatus.get(event?.request_id);
			if (!settle) return;
			const list = event?.ok ? event?.result?.[key] : undefined;
			settle(Array.isArray(list) ? list : undefined);
		};
		responseUnsubscribers.push(pi.events.on(JOB_RESPONSE_CHANNEL, respond(JOB_RESPONSE_SCHEMA, "tasks")));
		responseUnsubscribers.push(pi.events.on(WATCH_RESPONSE_CHANNEL, respond(WATCH_RESPONSE_SCHEMA, "watches")));
		responseUnsubscribers.push(
			pi.events.on(WORKLIST_CHANGED_CHANNEL, (event: AnyCtx) => {
				if (sessionId && event?.sessionId === sessionId && refreshTasks()) pushStatus();
			}),
			pi.events.on(COMPACT_RESPONSE_CHANNEL, (event: AnyCtx) => {
				if (event?.schema_version !== COMPACT_RESPONSE_SCHEMA) return;
				pendingCompactAt.get(event?.request_id)?.({
					ok: event?.ok === true,
					result: event?.result,
					...(typeof event?.message === "string" ? { message: event.message } : {}),
					...(typeof event?.error === "string" ? { error: event.error } : {}),
				});
			}),
		);
		responseUnsubscribers.push(
			pi.events.on(COMPACT_CHANGED_CHANNEL, (event: AnyCtx) => {
				if (takeCompactAt(event?.limit, event?.source)) pushStatus();
			}),
		);
		responseUnsubscribers.push(
			pi.events.on(COMPACT_TRIGGERED_CHANNEL, (event: AnyCtx) => {
				const limit = Number(event?.limit);
				const tokens = Number(event?.tokens);
				if (Number.isFinite(limit) && Number.isFinite(tokens)) limitTrigger = { limit, tokens, at: Date.now() };
			}),
		);
	}

	function unsubscribeBus(): void {
		clearTimeout(tokenPushTimer);
		tokenPushTimer = undefined;
		clearTimeout(settleTimer);
		settleTimer = undefined;
		for (const unsubscribe of responseUnsubscribers.splice(0)) {
			try {
				unsubscribe();
			} catch {
				// Already released with the old runtime.
			}
		}
	}

	// ── connection ────────────────────────────────────────────────────────────

	function bridgeAllowed(ctx: AnyCtx): boolean {
		return process.env.PI_TEAM_CONSOLE?.trim().toLowerCase() !== "off" && ctx.mode !== "print" && ctx.mode !== "json";
	}

	function canRequestShutdown(ctx: AnyCtx): boolean {
		return isMain && (ctx.mode === "tui" || ctx.mode === "rpc") && bridgeAllowed(ctx);
	}

	async function handleSessionClose(requestId: string, expiresAt: number, current: () => boolean): Promise<void> {
		if (typeof requestId !== "string" || !/^[0-9a-f-]{36}$/.test(requestId)) return;
		const connection = client;
		const id = sessionId;
		const currentEpoch = epoch;
		const send = (result: Pick<Extract<SessionCloseReply, { ok: false }>, "reason"> | true): void => {
			if (client !== connection || epoch !== currentEpoch || !current()) return;
			connection?.send({ type: "sessionCloseResult", requestId, ...(result === true ? { ok: true } : { ok: false, ...result }) });
		};
		if (!connection?.connected || !id || closingSession || !Number.isSafeInteger(expiresAt) || Date.now() >= expiresAt) {
			return send({ reason: "unavailable" });
		}
		const release = beginSessionTransition(id);
		if (!release) return send({ reason: "busy" });
		closingSession = true;
		let accepted = false;
		try {
			const readRegistry = teamRegistrySource();
			const tools = new Set(pi.getAllTools().map((tool) => tool.name));
			const [registry, jobList, watchList] = await Promise.all([
				readRegistry(), queryStatus(JOB_REQUEST_CHANNEL, JOB_REQUEST_SCHEMA), queryStatus(WATCH_REQUEST_CHANNEL, WATCH_REQUEST_SCHEMA),
			]);
			if (registry.some((agent) => agent.status !== "deleted" && agent.sessionId === id)) return send({ reason: "registered" });
			if ((!jobList && tools.has("job_status")) || (!watchList && tools.has("watch_list"))) return send({ reason: "unavailable" });
			const ctx = ctxRef;
			if (!ctx || client !== connection || !current() || epoch !== currentEpoch || Date.now() >= expiresAt ||
				ctx.sessionManager?.getSessionId?.() !== id || !canRequestShutdown(ctx)) return send({ reason: "unavailable" });
			if (working() || openPrompts.size > 0 || applyingModel || jobs > 0 || watches > 0 || subagents.count > 0 ||
				jobList?.some((item) => item.status === "running") || watchList?.some((item) => item.status === "running") ||
				ctx.isIdle() !== true || ctx.hasPendingMessages() !== false) return send({ reason: "busy" });
			releaseShutdown = release;
			ctx.shutdown();
			accepted = true;
			send(true);
		} catch {
			send({ reason: "unavailable" });
		} finally {
			if (!accepted) {
				if (releaseShutdown === release) releaseShutdown = undefined;
				release();
				if (epoch === currentEpoch) closingSession = false;
			}
		}
	}

	// This is a per-run capability hint, not a message or a permanent system prompt edit.
	pi.on("before_agent_start", ({ systemPrompt }) => {
		if (!client?.supportsMermaid) return;
		return { systemPrompt: [...systemPrompt, "Team Console renders fenced `mermaid` code blocks as diagrams in your replies. Use Mermaid when a diagram would communicate something more clearly than text alone."] };
	});

	function startBridge(ctx: AnyCtx): void {
		if (!sessionId || client) return;
		enabled = true;
		closingSession = false;
		epoch++;
		subscribeBus();
		const interactive = ctx.mode === "tui" || ctx.mode === "rpc";
		const tmux = ctx.mode === "tui" && process.stdin.isTTY && process.stdout.isTTY ? tmuxHint(process.env) : undefined;
		client = new BridgeClient({
			socketPath: consolePaths(consoleDir()).socket,
			sessionId,
			cwd: ctx.cwd ?? process.cwd(),
			status: () => {
				// Read the current list for each hello, including reconnects that missed a change event.
				if (!client?.connected) refreshTasks();
				return currentStatus();
			},
			...(interactive ? { ephemeral: true } : {}),
			...(tmux ? { tmux } : {}),
			// Child omp processes can inherit the environment; only the launch ID qualifies.
			...(interactive && process.env.PI_TEAM_CONSOLE_SCRATCH_ID === sessionId ? { scratch: true } : {}),
			onPrompt: (prompt) => handlePrompt(prompt),
			onModelRequest: (request) => void handleModelRequest(request),
			onSessionClose: (requestId, expiresAt, current) => void handleSessionClose(requestId, expiresAt, current),
			onConnectionChange: (connected) => {
				if (ctx.hasUI) ctx.ui.setStatus("pi-team-console", connected ? "🌐 web" : "🌐 web (waiting for hub)");
				if (connected) onConnected();
			},
			onHubError: (message) => {
				if (ctx.hasUI) ctx.ui.notify(`pi-team-console: ${message}`, "warning");
			},
		});
		client.start();
		pollTimer = { ctx, timer: ctx.setInterval(pollStatus, STATUS_POLL_MS.value) };
		void refreshCounts(true);
		settleCounts();
	}

	function stopBridge(ctx?: AnyCtx): void {
		enabled = false;
		epoch++;
		client?.stop();
		client = null;
		if (pollTimer) pollTimer.ctx.clearTimer(pollTimer.timer);
		pollTimer = undefined;
		unsubscribeBus();
		for (const settle of pendingStatus.values()) settle(undefined);
		pendingStatus.clear();
		for (const settle of pendingCompactAt.values()) settle(undefined);
		pendingCompactAt.clear();
		if (ctx?.hasUI) ctx.ui.setStatus("pi-team-console", undefined);
	}

	function onConnected(): void {
		// A prompt may have opened or closed between the hello snapshot and welcome.
		pushStatus();
		registerWebTools();
		void refreshCounts();
	}

	// ── prompts from the web ──────────────────────────────────────────────────

	function handlePrompt(prompt: PromptFromWeb): void {
		if (!client) return;
		if (isControlMessage(prompt.text, "/")) {
			void runControl(prompt);
			return;
		}
		const text = formatWebPrompt(prompt);
		injected.push(text);
		if (injected.length > 50) injected.shift();
		const connection = client;
		// A person typed this in the web UI. OMP rejects a prompt it does not admit; say so in the chat.
		pi.sendUserMessage(text, { ...(working() ? { deliverAs: "steer" as const } : {}), attribution: "user" }).catch((error: unknown) => {
			const index = injected.indexOf(text);
			if (index >= 0) injected.splice(index, 1);
			if (client !== connection) return;
			const reason = error instanceof Error && error.message ? `: ${error.message.slice(0, 300)}` : "";
			connection.send({ type: "message", role: "note", text: `⚠️ The agent did not accept the message${reason}` });
		});
	}

	async function handleModelRequest(request: ModelRequest): Promise<void> {
		const connection = client;
		const ctx = ctxRef;
		if (!connection || !ctx) return;
		const { requestId } = request;
		const resultType = request.type === "modelCatalog" ? "modelCatalogResult" : "modelApplyResult";
		const send = (reply: ModelReply): void => {
			if (client === connection) connection.send(reply);
		};
		const fail = (error: string): void => send({ type: resultType, requestId, ok: false, error });
		if (request.type === "modelCatalog") {
			try {
				const stale = !(await refreshModelCatalog(ctx.modelRegistry));
				if (client !== connection) return;
				const models = pickerModels(ctx).slice(0, MAX_MODEL_OPTIONS).flatMap((model) => modelOption(model) ?? []);
				const current = currentPreset(ctxRef?.model, pi.getThinkingLevel());
				send({ type: "modelCatalogResult", requestId, ok: true, models, stale, ...(current ? { current } : {}) });
			} catch {
				fail("Could not read this agent’s model catalog.");
			}
			return;
		}
		const isBusy = (): boolean => working() || !ctx.isIdle();
		if (isBusy()) return fail("The agent is busy. Wait until it is idle to apply.");
		if (applyingModel) return fail("A model change is already in progress.");
		const preset = parseModelPreset(request.preset);
		if (!preset) return fail("Invalid model preset.");
		applyingModel = true;
		try {
			const model = pickerModels(ctx).find((entry) => modelRef(entry) === preset.ref);
			if (!model) return fail("This model is not available for this agent.");
			if (preset.thinking !== undefined && !thinkingLevels(model).includes(preset.thinking)) return fail("This model does not support the chosen thinking level.");
			const old = currentPreset(ctx.model, pi.getThinkingLevel());
			const switching = old?.ref !== preset.ref;
			if (switching && !(await pi.setModel(model))) return fail("omp could not switch to this model. Check the provider sign-in.");
			if (client !== connection) return;
			const activeModel = ctxRef?.model;
			if (!activeModel || modelRef(activeModel) !== preset.ref) return fail("The active model changed during this request. Check its current settings.");
			if (preset.thinking !== undefined && pi.getThinkingLevel() !== preset.thinking) {
				if (isBusy()) return fail("The model switched, but the agent started working before the thinking level could be changed.");
				pi.setThinkingLevel(preset.thinking);
			}
			const current = currentPreset(ctxRef?.model, pi.getThinkingLevel());
			if (!current) return fail("omp did not report the resulting model.");
			send({ type: "modelApplyResult", requestId, ok: true, current });
		} catch {
			fail("Could not apply the selection. The status chip shows the resulting settings.");
		} finally {
			applyingModel = false;
			if (client === connection) pushStatus();
		}
	}

	async function runControl(prompt: PromptFromWeb): Promise<void> {
		const commandClient = client;
		const { text, modelSwitch } = prompt;
		let reply: string;
		try {
			if (modelSwitch !== undefined && !isModelSwitchList(modelSwitch)) throw new Error("invalid model switch policy");
			const args = webModelArgs(text);
			const listing = args?.split(/\s+/, 1)[0]?.toLowerCase() === "list";
			reply = await runControlMessage(text, buildControlEnv(modelSwitch, listing), [...WEB_COMMANDS, compactAtCommand], "/");
		} catch (error) {
			reply = `❌ Command failed: ${error instanceof Error ? error.message : String(error)}`;
		}
		if (!commandClient || client !== commandClient) return;
		commandClient.send({ type: "message", role: "note", text: reply });
		pushStatus();
	}

	const compactAtCommand: ControlCommand = {
		name: "compact-at",
		usage: "/compact-at [250k|off|default|global 250k]",
		description: "Show or set the token limit at which the conversation is compacted: for this session, or (global) as the default for sessions without their own",
		run: async (args) => {
			const text = args.trim();
			const missing = "ℹ️ The pi-compact-at extension is not loaded in this agent, so there is no compaction limit. Enable it and restart omp.";
			const reply = await askCompactAt(text === "" ? "status" : "set", text === "" ? {} : { text });
			if (!reply) return missing;
			if (!reply.ok) return `❌ ${(reply.error ?? "Could not set the limit").slice(0, 300)}`;
			if (takeCompactAt(reply.result?.limit, reply.result?.source)) pushStatus();
			// The extension words the answer, so the TUI and the console say the same thing.
			return (reply.message ?? "Done.").slice(0, 600);
		},
	};

	function buildControlEnv(modelSwitch: readonly string[] | undefined, listing: boolean): ControlEnv {
		const commandClient = client;
		const ctx = ctxRef;
		if (!ctx) throw new Error("the session is not ready yet; try again in a moment");
		return {
			isBusy: working,
			statusLines: () => [],
			currentModel: () => (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined),
			availableModels: () => {
				const models = pickerModels(ctx).map((m) => ({
					ref: `${m.provider}/${m.id}`,
					provider: m.provider,
					id: m.id,
					...(m.name !== undefined ? { name: m.name } : {}),
				}));
				// Filtering a fuzzy query could make it choose a different model. Only filter listings;
				// authorize switches against the canonical target after normal resolution.
				return listing ? models.filter((m) => allowsModelSwitch(modelSwitch, m.ref)) : models;
			},
			refreshModels: () => refreshModelCatalog(ctx.modelRegistry),
			setModel: async (m) => {
				if (client !== commandClient) throw new Error("the session changed; retry the model command");
				if (working() || !ctx.isIdle()) throw new Error("the agent is busy; retry when idle");
				if (applyingModel) throw new Error("a model change is already in progress");
				const found = ctx.modelRegistry.find(m.provider, m.id);
				if (!found) throw new Error(`model ${m.ref} is no longer available`);
				if (!allowsModelSwitch(modelSwitch, `${found.provider}/${found.id}`)) throw new Error("this model is not allowed for your account");
				applyingModel = true;
				try {
					return await pi.setModel(found);
				} finally {
					applyingModel = false;
				}
			},
			currentThinking: () => pi.getThinkingLevel() ?? "off",
			setThinking: (level) => {
				if (applyingModel) throw new Error("a model change is already in progress");
				pi.setThinkingLevel(level);
				return pi.getThinkingLevel() ?? "off";
			},
			// abort() also cancels a running compaction.
			interrupt: () => {
				if (!working()) return false;
				ctx.abort();
				return true;
			},
			compact: (instructions) => {
				if (working()) return "busy";
				compactAnnounced = true;
				// Success is reported by session_compact. A compaction OMP refuses or that fails rejects (after onError).
				ctx.compact(instructions ? { customInstructions: instructions } : {}).catch((error: unknown) => {
					compactAnnounced = false;
					endCompaction();
					const aborted = error instanceof Error && error.name === "AbortError";
					client?.send({ type: "message", role: "note", text: compactFailureText(aborted, error instanceof Error ? error.message : undefined) });
				});
				return "started";
			},
		};
	}

	// ── agent tools (registered only while connected)

	/** Terminal display for a web tool: a one-line call and a result that shows the card text, as wrapped rows. */
	function toolRenderers(tool: WebTool) {
		const styleFor = (theme: ExtensionTheme): Style => ({ fg: (color, value) => theme.fg(color as Parameters<ExtensionTheme["fg"]>[0], value), bold: (value) => theme.bold(value) });
		return {
			renderCall: (args: unknown, _options: ToolRenderResultOptions, theme: ExtensionTheme) => textRows(renderCallText(tool, args ?? undefined, styleFor(theme))),
			renderResult: (result: unknown, options: ToolRenderResultOptions, theme: ExtensionTheme, args?: unknown) =>
				textRows(renderResultText(tool, args ?? undefined, result ?? {}, { expanded: options.expanded, isPartial: options.isPartial }, styleFor(theme))),
		};
	}

	let requestCounter = 0;
	const nextRequestId = (): string => `${sessionId ?? "session"}-${++requestCounter}`;

	function registerMarkTool(name: "web_request_review" | "web_highlight", kind: "flag" | "highlight"): void {
		const review = kind === "flag";
		pi.registerTool({
			name,
			label: review ? "Request Review In Web UI" : "Highlight In Web UI",
			description: review
				? "Ask the person using the web UI for a decision or review. Posts a card with your title and details in the chat " +
					"and lists it on their review board until they answer. Their reply arrives as a message that starts with " +
					"[Re: <title>]. Use it sparingly, only when you need their input to continue or a decision only they can make; " +
					"for everything else just write your message. Also use it when a person asks to be tagged or notified about something " +
					"that needs their decision. `to` names who it is for: their id, shown as `(id: …)` in the prefix of their messages " +
					"(or see web_list_users). It is required when the web UI has more than one user, and [\"all\"] addresses everyone. " +
					"Never type @name to notify someone; use this tool. " + CARD_IS_THE_MESSAGE
				: "Highlight a key result in the web UI so it stays easy to find: posts a card with your title and details and " +
					"lists it on the board's Highlights tab. Use it sparingly, for a finished result worth keeping (a table, a " +
					"number, a conclusion), not for routine progress. Also use it when a person asks to be tagged, pinged or notified. " +
					"`to` names who it is for: their id, shown as `(id: …)` in the prefix of their messages (or see web_list_users). " +
					"It is required when the web UI has more than one user, and [\"all\"] addresses everyone. " +
					"Never type @name to notify someone; use this tool. " + CARD_IS_THE_MESSAGE,
			// It posts to the chat and the board: a write, and a top-level tool as the web UI's main channel to people.
			approval: "write",
			loadMode: "essential",
			...toolRenderers(name),
			parameters: Type.Object({
				title: Type.String({ description: "One-line summary, at most 100 characters. It becomes the card title and the reply tag." }),
				details: Type.Optional(Type.String({ description: "Markdown body shown in the card: the question, options or the result itself." })),
				to: Type.Optional(
					Type.Array(Type.String(), {
						description: 'User ids this is for (see web_list_users), or ["all"] for everyone. Required unless there is only one user.',
					}),
				),
			}),
			async execute(_toolCallId, params) {
				const fail = (text: string) => ({ content: [{ type: "text" as const, text }], details: { ok: false, error: text } });
				if (!client?.connected) return fail("The web UI is not connected.");
				try {
					const reply = await client.request({
						type: "flag",
						requestId: nextRequestId(),
						kind,
						title: params.title,
						...(params.details !== undefined ? { details: params.details } : {}),
						...(params.to !== undefined ? { to: params.to } : {}),
					});
					if (reply.type !== "flagResult") return fail("Unexpected answer from the web UI hub.");
					if (!reply.ok) return fail(reply.error ?? "The web UI rejected the request.");
					const text = review
						? "Review requested. The card is your message and the person already reads it in the chat: do not restate or summarize it, and end with at most one short line. The answer will arrive as a message that starts with [Re: " + params.title.trim() + "]."
						: "Highlighted. The card is your message and the person already reads it in the chat: do not restate or summarize it, and end with at most one short line.";
					return { content: [{ type: "text" as const, text }], details: { ok: true } };
				} catch (error) {
					return fail(error instanceof Error ? error.message : String(error));
				}
			},
		});
	}

	function registerWebTools(): void {
		if (toolRegistered) return;
		toolRegistered = true;
		pi.registerTool({
			name: "web_send_image",
			label: "Send Image To Web UI",
			description:
				"Send one image to this session's web UI chat. Use only when the user asks to show an image or chart. " +
				"Provide a local file path or base64 data. PNG, JPEG, GIF and WebP up to 8 MiB are accepted.",
			approval: "write",
			loadMode: "essential",
			...toolRenderers("web_send_image"),
			parameters: Type.Object({
				path: Type.Optional(Type.String({ description: "Local image file path" })),
				base64: Type.Optional(Type.String({ description: "Base64 image data" })),
				filename: Type.Optional(Type.String()),
				caption: Type.Optional(Type.String()),
			}),
			async execute(_toolCallId, params, _signal, _onUpdate, ctx: AnyCtx) {
				const fail = (text: string) => ({ content: [{ type: "text" as const, text }], details: { ok: false, error: text } });
				if (!client?.connected) return fail("The web UI is not connected.");
				if (Boolean(params.path) === Boolean(params.base64)) return fail("Provide exactly one of path or base64.");
				let bytes: Buffer;
				let filename = params.filename;
				try {
					if (params.path) {
						const file = resolve(ctx?.cwd ?? process.cwd(), params.path);
						const info = await stat(file);
						if (!info.isFile() || info.size > MAX_IMAGE_BYTES) return fail("Image must be a regular file of at most 8 MiB.");
						bytes = await readFile(file);
						filename ??= basename(file);
					} else {
						bytes = Buffer.from(params.base64 as string, "base64");
					}
				} catch (error) {
					return fail(`Could not read the image: ${error instanceof Error ? error.message : String(error)}`);
				}
				if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) return fail("Image must be non-empty and at most 8 MiB.");
				const mediaType = sniffImage(bytes);
				if (!mediaType) return fail("Not a supported image (PNG, JPEG, GIF or WebP).");
				client.send({
					type: "image",
					mediaType,
					...(filename ? { filename } : {}),
					...(params.caption ? { caption: params.caption } : {}),
					dataBase64: bytes.toString("base64"),
				});
				return { content: [{ type: "text" as const, text: "Image sent to the web UI." }], details: { ok: true, mediaType, bytes: bytes.length } };
			},
		});
		registerMarkTool("web_request_review", "flag");
		registerMarkTool("web_highlight", "highlight");
		pi.registerTool({
			name: "web_list_users",
			label: "List Web UI Users",
			description:
				"List the people who use the web UI, as {id, displayName}. Use it to find the id to pass as `to` in " +
				"web_request_review or web_highlight when a specific person should see an item.",
			approval: "read",
			loadMode: "essential",
			...toolRenderers("web_list_users"),
			parameters: Type.Object({}),
			async execute(): Promise<{ content: Array<{ type: "text"; text: string }>; details: { ok: boolean; error?: string; users?: Array<{ id: string; displayName: string }> } }> {
				const unavailable = (text: string) => ({ content: [{ type: "text" as const, text }], details: { ok: false, error: text } });
				if (!client?.connected) return unavailable("The web UI is not connected.");
				try {
					const reply = await client.request({ type: "listUsers", requestId: nextRequestId() });
					if (reply.type !== "usersResult") return unavailable("Unexpected answer from the web UI hub.");
					const lines = reply.users.map((user) => `${user.id}: ${user.displayName}`);
					return { content: [{ type: "text" as const, text: lines.join("\n") || "No users." }], details: { ok: true, users: reply.users } };
				} catch (error) {
					return unavailable(error instanceof Error ? error.message : String(error));
				}
			},
		});
		const active = pi.getActiveTools();
		const missing = WEB_TOOL_NAMES.filter((name) => !active.includes(name));
		if (missing.length > 0) {
			pi.setActiveTools([...active, ...missing]).catch((error: unknown) => {
				if (ctxRef?.hasUI) ctxRef.ui.notify(`pi-team-console: could not activate the web tools: ${error instanceof Error ? error.message : String(error)}`, "warning");
			});
		}
	}

	// ── mirrored events ───────────────────────────────────────────────────────

	// The blocking prompts OMP reports: tool approvals and the plan review. Only their presence
	// is mirrored, never their text or answers (they can contain private data).
	function promptOpened(id: string): void {
		if (!isMain || openPrompts.has(id)) return;
		openPrompts.add(id);
		if (openPrompts.size === 1) pushStatus();
	}
	function promptClosed(id: string): void {
		if (openPrompts.delete(id) && openPrompts.size === 0) pushStatus();
	}
	pi.on("tool_approval_requested", (event) => promptOpened(`approval:${event.approvalId}`));
	pi.on("tool_approval_resolved", (event) => promptClosed(`approval:${event.approvalId}`));
	pi.on("plan_review_requested", (event) => promptOpened(`plan:${event.reviewId}`));
	pi.on("plan_review_resolved", (event) => promptClosed(`plan:${event.reviewId}`));

	pi.on("agent_start", async (_event: AnyCtx, ctx: AnyCtx) => {
		if (ctx) ctxRef = ctx;
		busy = true;
		// A run starts only once any compaction is over, including one OMP did not report the end of.
		if (compacting) endCompaction();
		pushStatus();
		void refreshCounts();
	});

	pi.on("turn_start", async () => pushIfModelChanged());

	pi.on("tool_execution_start", async (event: AnyCtx) => {
		if (!client) return;
		activity = String(event.toolName ?? "").slice(0, 60) || null;
		const detail = toolDetail(String(event.toolName ?? ""), event.args);
		client.send({
			type: "tool",
			label: toolLabel(event.toolName, event.args),
			...(typeof event.toolCallId === "string" ? { toolCallId: event.toolCallId } : {}),
			toolName: String(event.toolName ?? "").slice(0, 60),
			...(detail ? { detail } : {}),
		});
		pushStatus();
	});

	// Show changes to the running subagents right away; only token-only changes are throttled.
	pi.on("tool_execution_update", async (event: AnyCtx) => {
		if (!client || !isSubagentTool(event.toolName)) return;
		const change = subagents.update(event.toolCallId, event.partialResult);
		if (change === "items") pushStatus();
		else if (change === "tokens" && !tokenPushTimer) {
			tokenPushTimer = setTimeout(() => {
				tokenPushTimer = undefined;
				pushStatus();
			}, TOKEN_PUSH_MS);
			tokenPushTimer.unref();
		}
	});

	pi.on("tool_execution_end", async (event: AnyCtx) => {
		if (!client) return;
		if (isSubagentTool(event.toolName)) subagents.end(event.toolCallId, event.result);
		activity = null;
		pushStatus();
		if (typeof event.toolCallId === "string") {
			client.send({
				type: "toolEnd",
				toolCallId: event.toolCallId,
				isError: event.isError === true,
				...(typeof event.durationMs === "number" ? { durationMs: event.durationMs } : {}),
				// A reply learns who it went to from its own result.
				...(event.toolName === "team_reply" && typeof event.result?.details?.to === "string" && event.result.details.to.length <= 60 ? { target: event.result.details.to } : {}),
			});
		}
		if (/^(job_|watch_)/.test(String(event.toolName)) || isSubagentTool(event.toolName)) void refreshCounts();
	});

	pi.on("message_end", async (event: AnyCtx) => {
		if (!client) return;
		const message = event.message;
		const content = (Array.isArray(message.content) ? message.content : []) as Array<{ type: string; text?: string }>;
		const text = content
			.filter((part) => part.type === "text" && typeof part.text === "string")
			.map((part) => part.text as string)
			.join("")
			.trim();

		if (message.role === "custom") {
			if (message.display === false) return;
			const body = noteBody(message.content);
			client.send({ type: "message", role: "note", text: customNoteText(message.customType, message.details), ...(body ? { body } : {}) });
			void refreshCounts();
			return;
		}
		if (message.role === "user") {
			if (!text) return;
			const index = injected.indexOf(text);
			if (index >= 0) {
				injected.splice(index, 1);
				return;
			}
			const foreign = classifyForeignUserText(text);
			client.send({ type: "message", role: "user", text: foreign.text, author: foreign.author });
			return;
		}
		if (message.role === "assistant") {
			if (message.stopReason === "error") {
				const detail = typeof message.errorMessage === "string" ? message.errorMessage.slice(0, 300) : "request failed";
				client.send({ type: "message", role: "note", text: `⚠️ Provider error: ${detail}` });
			} else if (message.stopReason === "aborted") {
				client.send({ type: "message", role: "note", text: "🛑 Agent interrupted" });
			}
			if (text) client.send({ type: "message", role: "assistant", text });
		}
	});

	// ── compaction ────────────────────────────────────────────────────────────
	// Handlers must return nothing: a return value would cancel or replace another extension's compaction.

	// OMP announces an automatic compaction (and why) before the compaction itself starts.
	pi.on("auto_compaction_start", async (event) => {
		autoCompactReason = event.reason;
	});

	pi.on("session_before_compact", async () => {
		compacting = true;
		if (!compactAnnounced && client) {
			const trigger = limitTrigger && Date.now() - limitTrigger.at < LIMIT_TRIGGER_TTL_MS ? limitTrigger : undefined;
			const why = trigger
				? ` (the context reached your ${formatLimit(trigger.limit)} limit, at ${formatLimit(trigger.tokens)})`
				: autoCompactReason === "threshold"
					? " (the context is nearly full)"
					: autoCompactReason === "overflow"
						? " (the context overflowed; the turn is retried afterwards)"
						: autoCompactReason === undefined
							? " (requested manually)"
							: "";
			client.send({ type: "message", role: "note", text: `🗜️ Compacting the conversation${why}…` });
		}
		compactAnnounced = false;
		limitTrigger = undefined;
		pushStatus();
	});

	pi.on("session_compact", async (event: AnyCtx) => {
		endCompaction();
		const before = Number(event?.compactionEntry?.tokensBefore);
		const detail = Number.isFinite(before) && before > 0 ? ` (it was ${Math.round(before / 1000)}k tokens)` : "";
		client?.send({ type: "message", role: "note", text: `✅ Conversation compacted${detail}.` });
	});

	// Success was already reported by session_compact; a failed or cancelled one is reported only here.
	pi.on("auto_compaction_end", async (event) => {
		autoCompactReason = undefined;
		const failed = !event.skipped && (event.aborted || Boolean(event.errorMessage));
		if (compacting) endCompaction();
		if (failed) client?.send({ type: "message", role: "note", text: compactFailureText(event.aborted, event.errorMessage) });
	});

	function compactFailureText(aborted: boolean, errorMessage: string | undefined): string {
		return aborted ? "🛑 Compaction cancelled." : `⚠️ ${(errorMessage || "Compaction failed").slice(0, 300)}`;
	}

	function endCompaction(): void {
		compacting = false;
		compactAnnounced = false;
		pushStatus();
	}

	// The run settled: OMP continues on its own only when `willContinue` is set.
	pi.on("agent_end", async (event) => {
		if (event.willContinue === true) return;
		busy = false;
		activity = null;
		pushStatus();
		void refreshCounts();
	});

	// ── lifecycle ─────────────────────────────────────────────────────────────

	/**
	 * Binds the bridge to the session `ctx` is on. Every main session connects by default when a hub is
	 * configured on this machine; with no config the extension stays inert. Subagent sessions never connect.
	 * /web stop lasts until the next session start or switch.
	 */
	function bindSession(ctx: AnyCtx): void {
		ctxRef = ctx;
		sessionId = ctx.sessionManager.getSessionId() ?? null;
		busy = false;
		openPrompts.clear();
		compacting = false;
		compactAnnounced = false;
		autoCompactReason = undefined;
		activity = null;
		tasks = 0;
		tasksDone = 0;
		taskBreakdown = undefined;
		worklistTaskDetails = undefined;
		taskItems = [];
		subagents.clear();
		isMain = ctx.agent.kind === "main" && claimProcess();
		if (isMain && bridgeAllowed(ctx) && existsSync(consolePaths(consoleDir()).config)) startBridge(ctx);
	}

	/** The old session is over for this bridge: its connection goes, as when omp exits. */
	function releaseSession(): void {
		releaseShutdown?.();
		releaseShutdown = undefined;
		stopBridge();
		openPrompts.clear();
		ctxRef = null;
		sessionId = null;
	}

	pi.on("session_start", async (_event, ctx) => bindSession(ctx));

	// /new, /resume and /fork keep the runtime but change the session. Re-opening the same session
	// (OMP's ctx.reload()) keeps the bridge connected.
	const onSessionChange = async (_event: unknown, ctx: AnyCtx): Promise<void> => {
		if (ctx.sessionManager.getSessionId() === sessionId) return;
		releaseSession();
		bindSession(ctx);
	};
	pi.on("session_switch", onSessionChange);
	pi.on("session_branch", onSessionChange);

	pi.on("session_shutdown", async () => {
		releaseSession();
		if (isMain && Reflect.get(globalThis, OWNER_KEY) === self) Reflect.deleteProperty(globalThis, OWNER_KEY);
		isMain = false;
	});

	pi.registerCommand("web", {
		description: "Connect this session to the pi-team-console hub: /web start | stop | status",
		handler: async (args: string, ctx: AnyCtx) => {
			ctxRef = ctx;
			const sub = (args ?? "").trim().split(/\s+/)[0] || "status";
			const say = (text: string, level: "info" | "warning" | "error" = "info"): void => {
				if (ctx.hasUI) ctx.ui.notify(text, level);
			};
			if (sub === "start") {
				if (client) return say("Already connected to the web hub.");
				if (!bridgeAllowed(ctx)) return say("Team Console is disabled for this session.", "warning");
				if (ctx.agent.kind !== "main") return say("This is a subagent session, so it does not connect.", "warning");
				if (!isMain) return say("Another copy of pi-team-console in this omp process already connects it.", "warning");
				sessionId = ctx.sessionManager.getSessionId() ?? sessionId;
				startBridge(ctx);
				return say(`Connecting to the web hub at ${consolePaths(consoleDir()).socket}. If it is not running, start it with \`pi-team-console serve\`; this session reconnects automatically.`);
			}
			if (sub === "stop") {
				if (!client) return say("Not connected.");
				stopBridge(ctx);
				return say("Disconnected from the web hub.");
			}
			if (sub === "status") {
				return say(client ? (client.connected ? "Connected to the web hub." : "Waiting for the web hub (retrying).") : (existsSync(consolePaths(consoleDir()).config) ? "Not connected. Use /web start." : "Not connected: no web UI config on this machine (run pi-team-console init)."));
			}
			return say("Usage: /web start | stop | status", "warning");
		},
	});
}
