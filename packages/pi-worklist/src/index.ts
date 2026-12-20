import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { sendNativeNotification } from "pi-durable-inbox";
import type { Worklist } from "./api.ts";
import { worklistPath } from "./database.ts";
import type { Resolution, Resolver } from "./identity.ts";
import { registerWorklistTools } from "./tools.ts";
import { LocalWorklist } from "./worklist.ts";

function teamResolver(pi: ExtensionAPI, sessionId: string): Resolver {
	return async (agentIds) => {
		let answer: Promise<Resolution> | undefined;
		// The in-process event bus dispatches synchronously. No listener means solo operation,
		// not a timeout on every tool call. A registered listener may need asynchronous I/O.
		pi.events.emit("pi-agentic-team:resolve:v1", {
			sessionId, agentIds, respond: (result: Promise<Resolution>) => { answer = result; },
		});
		return answer;
	};
}

interface Runtime {
	sessionId: string;
	store: LocalWorklist;
	tools: Worklist;
	version?: string;
	timer?: NodeJS.Timeout;
	lastError?: string;
	identityRevision: number;
	retryIdentity?: boolean;
}

const taskNames = new Set(["TaskCreate", "TaskList", "TaskGet", "TaskUpdate"]);

/** Inspect registrations (built-in and extension tools, extension, prompt and skill commands), not installed
 * packages or just the tools currently active for the model. At session_start all extension factories have run,
 * regardless of the order in settings. */
function conflictWarning(pi: ExtensionAPI): string | undefined {
	const tools = pi.getAllTools().filter((tool) => taskNames.has(tool.name));
	const commands = pi.getCommands().filter((command) => command.name === "tasks");
	if (!tools.length && !commands.length) return;
	// The legacy Pi package loads through OMP's Pi compatibility; it is recognized by its install path.
	const legacy = [...tools.map(({ sourceInfo }) => sourceInfo.path), ...commands.map(({ path }) => path)]
		.some((path) => /(?:^|[/\\])pi-tasks[/\\]/.test(path ?? ""));
	const names = [...tools.map(({ name }) => name), ...(commands.length ? ["/tasks"] : [])].join(", ");
	const provider = legacy ? "@tintinweb/pi-tasks" : "another extension";
	return `pi-worklist did not start: ${provider} already provides ${names}. ` +
		"Your existing tasks are unchanged. In /extensions, disable pi-worklist to keep your current provider, " +
		`or disable ${legacy ? "@tintinweb/pi-tasks" : "the conflicting extension"} to switch. Then restart omp.`;
}

export default function worklistExtension(pi: ExtensionAPI): void {
	let active: Runtime | undefined;
	let registered = false;
	/** The main session this runtime last started for, whether or not a conflict kept the worklist off. */
	let boundSession: string | undefined;

	function publish(runtime: Runtime): void {
		if (active !== runtime) return;
		const version = runtime.store.version();
		if (runtime.version !== version) {
			runtime.version = version;
			pi.events.emit("pi-worklist:changed:v1", { sessionId: runtime.sessionId });
		}
	}
	function report(runtime: Runtime, error: unknown): void {
		if (active !== runtime) return;
		const text = error instanceof Error ? error.message : "Could not refresh tasks";
		if (text !== runtime.lastError) console.error(`[pi-worklist] ${text}`);
		runtime.lastError = text;
	}
	function notifyChange(runtime: Runtime): void {
		// A failed UI refresh must not turn a committed mutation into a failed tool call.
		try { publish(runtime); } catch (error) { report(runtime, error); }
	}
	async function syncIdentity(runtime: Runtime): Promise<void> {
		const revision = ++runtime.identityRevision;
		delete runtime.retryIdentity;
		try {
			await runtime.store.refreshIdentity();
			if (runtime.identityRevision === revision) notifyChange(runtime);
		} catch (error) {
			// A transient lookup failure on startup must not strand mail until the next tool call.
			if (runtime.identityRevision !== revision) return;
			runtime.retryIdentity = true;
			report(runtime, error);
		}
	}
	function stop(): void {
		const previous = active;
		active = undefined;
		if (!previous) return;
		clearInterval(previous.timer);
		previous.store.close();
	}

	pi.events.on("pi-worklist:request:v1", (data) => {
		const request = data as { sessionId: string; respond: (summary: unknown) => void } | undefined;
		if (!active || request?.sessionId !== active.sessionId || typeof request.respond !== "function") return;
		request.respond(active.store.summary());
	});
	pi.events.on("pi-agentic-team:identity-changed:v1", (data) => {
		const runtime = active;
		if (!runtime || (data as { sessionId?: string } | undefined)?.sessionId !== runtime.sessionId) return;
		void syncIdentity(runtime);
	});
	async function start(ctx: ExtensionContext): Promise<void> {
		boundSession = ctx.sessionManager.getSessionId();
		// /new, /resume and forks reuse this extension's registrations. A conflict is checked again,
		// so a provider disabled meanwhile gets a fresh decision.
		if (!registered) {
			const warning = conflictWarning(pi);
			if (warning) {
				if (ctx.hasUI) ctx.ui.notify(warning, "warning");
				else console.error(warning);
				return;
			}
			registerWorklistTools(pi, (caller) => {
				if (!active || active.sessionId !== caller.sessionManager.getSessionId()) throw new Error("Worklist is not ready in this session.");
				return active.tools;
			});
			registered = true;
		}
		const sessionId = ctx.sessionManager.getSessionId();
		const store = new LocalWorklist(worklistPath(), sessionId, teamResolver(pi, sessionId));
		const runtime: Runtime = {
			sessionId, store, identityRevision: 0,
			tools: {
				async create(options) { const change = await store.create(options); notifyChange(runtime); return change; },
				async update(options) { const change = await store.update(options); notifyChange(runtime); return change; },
				get: (id, history) => store.get(id, history),
				list: (options) => store.list(options),
			},
		};
		active = runtime;
		await syncIdentity(runtime);
		if (active !== runtime) return;
		// Other sessions may write while this one is idle. A cheap data_version read skips list
		// rendering when unchanged. Check for expired notice leases even without a new write.
		runtime.timer = setInterval(async () => {
			if (active !== runtime) return;
			try {
				if (runtime.retryIdentity) await syncIdentity(runtime);
				if (active !== runtime || runtime.retryIdentity) return;
				publish(runtime);
				await store.drain((id, body) => sendNativeNotification(pi, {
					customType: "worklist-notification",
					content: `Worklist update: ${body}`, details: { noticeId: id },
				}));
				delete runtime.lastError;
			} catch (error) { report(runtime, error); }
		}, 1500).unref();
	}

	// A subagent session carries no identity of its own: its tasks and notices belong to the main session.
	pi.on("session_start", async (_event, ctx) => {
		if (ctx.agent.kind === "main") await start(ctx);
	});
	// The runtime outlives /new, /resume and forks: hand the worklist over to the session now open.
	// Re-opening the same session (ctx.reload()) keeps delivery running.
	const switched = async (_event: unknown, ctx: ExtensionContext): Promise<void> => {
		if (ctx.agent.kind !== "main" || ctx.sessionManager.getSessionId() === boundSession) return;
		stop();
		await start(ctx);
	};
	pi.on("session_switch", switched);
	pi.on("session_branch", switched);
	pi.on("session_shutdown", stop);
}
