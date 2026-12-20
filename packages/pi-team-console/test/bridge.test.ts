import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { parseAccess, type AccessConfig } from "../src/access.ts";
import piTeamConsole, { STARTUP_COUNT_RETRY_MS, STATUS_POLL_MS } from "../src/bridge/index.ts";
import { BridgeClient } from "../src/bridge/client.ts";
import { classifyForeignUserText, customNoteText, formatLimit, formatWebPrompt, toolLabel } from "../src/bridge/format.ts";
import type { HubOptions } from "../src/hub/hub.ts";
import type { AgentStatus, HubToBrowser } from "../src/protocol.ts";
import { KEY, KEY2, PNG, agentOf, agentsMsg, fixture, login, openBrowser } from "./helpers.ts";

// ─── pure helpers ────────────────────────────────────────────────────────────

test("web prompts are attributed like Discord and replies name the item they answer", () => {
	const author = { id: "arnab", name: "Arnab", origin: "web" as const };
	assert.equal(formatWebPrompt({ author, text: "go" }), "[Arnab (id: arnab)]: go");
	assert.equal(formatWebPrompt({ author, text: "approved", replyTo: { title: "Spend ]cap" } }), "[Arnab (id: arnab)]: [Re: Spend cap] approved");
	// Names cannot forge extra attribution brackets or newlines.
	assert.equal(formatWebPrompt({ author: { ...author, name: "A]\n[B" }, text: "x" }), "[A   B (id: arnab)]: x");
});

test("foreign user text is classified as Discord or terminal", () => {
	assert.deepEqual(classifyForeignUserText("[Johnny (<@123456789012345678>)]: hi"), {
		author: { id: "123456789012345678", name: "Johnny", origin: "discord" },
		text: "hi",
	});
	assert.equal(classifyForeignUserText("[<@123456789012345678>]: hi").author.origin, "discord");
	assert.deepEqual(classifyForeignUserText("plain typed text"), {
		author: { id: "terminal", name: "Terminal", origin: "terminal" },
		text: "plain typed text",
	});
});

test("token limits read as 250k and 1.5m", () => {
	assert.deepEqual([250_000, 262_144, 1_500_000, 1_000_000, 999, 50_000].map(formatLimit), ["250k", "262k", "1.5m", "1m", "999", "50k"]);
});

test("tool chips show paths but never commands or output", () => {
	assert.equal(toolLabel("bash", { command: "cat /etc/shadow" }), "🔧 running a command");
	assert.equal(toolLabel("read", { path: "/a/b.ts" }), "📄 reading /a/b.ts");
	assert.equal(toolLabel("job_run", { command: "secret" }), "⚙️ job_run");
	assert.equal(toolLabel("team_send_message", { to: "x", text: "secret" }), "📨 team message", "the hub names the recipient");
	assert.equal(toolLabel("team_reply", { reply_to: "m", text: "secret" }), "📨 ↩ reply", "learned from the result");
	assert.equal(toolLabel("team_broadcast", { teams: ["dev", "ml"], text: "secret" }), "📨 → dev, ml");
	assert.equal(toolLabel("team_broadcast", { all: true, text: "secret" }), "📨 → everyone");
	assert.equal(toolLabel("team_broadcast", { text: "secret" }), "📨 → broadcast", "no audience: the call is refused, so it is not called everyone");
	assert.equal(toolLabel("team_broadcast", { agents: ["a", "b"], text: "x" }), "📨 → 2 agents");
	assert.equal(toolLabel("team_broadcast", { teams: ["dev"], agents: ["a"], text: "x" }), "📨 → dev, 1 agent");
	assert.equal(toolLabel("team_broadcast", { teams: ["a", 1, null, "b"] }), "📨 → a, b");
	assert.equal(customNoteText("team-message", { senderName: "Dev Agent", status: "ok", secret: "x" }), "🔔 team-message · Dev Agent · ok");
});

// ─── client ──────────────────────────────────────────────────────────────────

test("the bridge client queues while the hub is down, then delivers after connecting with a status snapshot", async () => {
	let fx = await fixture();
	const dir = fx.dir;
	const registry = fx.registry;
	const socketPath = fx.hub.socketPath;
	await fx.hub.stop();

	const connections: boolean[] = [];
	let onConnected: () => void = () => undefined;
	const connectedOnce = new Promise<void>((resolveConnected) => {
		onConnected = resolveConnected;
	});
	let busy = false;
	const client = new BridgeClient({
		socketPath,
		sessionId: KEY,
		cwd: "/work/ml",
		status: () => ({ busy }),
		onPrompt: () => undefined,
		onConnectionChange: (connected) => {
			connections.push(connected);
			if (connected) onConnected();
		},
		reconnectBaseMs: 20,
	});
	client.start();
	client.send({ type: "message", role: "assistant", text: "while down" });
	client.send({ type: "status", status: { busy: true } });
	busy = true;

	fx = await fixture(dir, registry);
	try {
		await connectedOnce;
		const browser = await openBrowser(fx, (await login(fx)).cookie ?? "");
		browser.send({ type: "open", agentKey: KEY });
		// The queued message was delivered after the reconnect and the snapshot reflects state at connect time.
		const history = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "history" }> => m.type === "history");
		assert.deepEqual(history.messages.map((m) => m.text), ["while down"]);
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.state === "busy");
		assert.deepEqual(connections, [true]);
		client.stop();
		await browser.next((m) => agentsMsg(m) && agentOf(m)?.state === "offline");
		browser.close();
	} finally {
		client.stop();
		await fx.cleanup();
	}
});

// ─── extension against a real hub, with a fake omp ───────────────────────────

type Handler = (event: any, ctx: any) => unknown;

function fakePi() {
	const handlers = new Map<string, Handler[]>();
	const busHandlers = new Map<string, Array<(event: any) => void>>();
	const commands = new Map<string, { handler: (args: string, ctx: any) => unknown }>();
	const tools = new Map<string, any>();
	const sent: Array<{ text: string; options?: any }> = [];
	const sentWaiters: Array<{ count: number; resolve: () => void }> = [];
	const modelCalls: string[] = [];
	/** The next prompt OMP does not admit (sendUserMessage rejects with it). */
	const refusals: Error[] = [];
	let thinking = "medium";
	const events = {
		on(channel: string, handler: (event: any) => void) {
			const list = busHandlers.get(channel) ?? [];
			list.push(handler);
			busHandlers.set(channel, list);
			return () => {
				busHandlers.set(channel, (busHandlers.get(channel) ?? []).filter((h) => h !== handler));
			};
		},
		emit(channel: string, payload: any) {
			for (const handler of busHandlers.get(channel) ?? []) handler(payload);
		},
	};
	const pi: any = {
		events,
		on(name: string, handler: Handler) {
			handlers.set(name, [...(handlers.get(name) ?? []), handler]);
		},
		registerCommand(name: string, spec: any) {
			commands.set(name, spec);
		},
		registerTool(spec: any) {
			tools.set(spec.name, spec);
		},
		sendUserMessage(text: string, options?: any): Promise<void> {
			sent.push({ text, options });
			for (const waiter of sentWaiters.splice(0)) {
				if (sent.length >= waiter.count) waiter.resolve();
				else sentWaiters.push(waiter);
			}
			const refusal = refusals.shift();
			return refusal ? Promise.reject(refusal) : Promise.resolve();
		},
		getThinkingLevel: () => thinking,
		setThinkingLevel: (level: string) => {
			thinking = level;
		},
		setModel: async (model: any) => {
			modelCalls.push(`${model.provider}/${model.id}`);
			return true;
		},
		getActiveTools: () => ["read", ...tools.keys()],
		setActiveTools: async () => undefined,
	};
	const fire = async (name: string, event: any, ctx: any) => {
		for (const handler of handlers.get(name) ?? []) await handler(event, ctx);
	};
	/** Like fire, but returns what each handler returned (a returned value would change Pi's behaviour). */
	const results = async (name: string, event: any, ctx: any): Promise<unknown[]> => {
		const out: unknown[] = [];
		for (const handler of handlers.get(name) ?? []) out.push(await handler(event, ctx));
		return out;
	};
	const waitSent = (count: number): Promise<void> =>
		sent.length >= count ? Promise.resolve() : new Promise<void>((resolve) => sentWaiters.push({ count, resolve }));
	return { pi, fire, results, commands, tools, sent, modelCalls, events, busHandlers, waitSent, refusals };
}

function fakeCtx(cwd: string, abort: () => void = () => undefined) {
	const status: Record<string, string | undefined> = {};
	const timers = new Set<NodeJS.Timeout>();
	const ctx = {
		cwd,
		hasUI: true,
		mode: "tui",
		agent: { kind: "main" as "main" | "sub", id: "Main", name: "main", depth: 0 },
		model: { provider: "anthropic", id: "sonnet" } as any,
		modelRegistry: {
			getAvailable: (): any[] => [
				{ provider: "anthropic", id: "sonnet", name: "Sonnet" },
				{ provider: "anthropic", id: "opus", name: "Opus" },
			],
			find: (provider: string, id: string) => ({ provider, id }),
			refresh: async (): Promise<void> => undefined,
		},
		// OMP's selectable models: here the registry's available ones, so a test can change either.
		models: { list: (): any[] => ctx.modelRegistry.getAvailable() },
		sessionManager: { getSessionId: (): string => KEY },
		isIdle: () => true,
		hasPendingMessages: () => false,
		shutdown: () => undefined,
		compact: async (_options?: { customInstructions?: string }): Promise<void> => undefined,
		getContextUsage: (): { tokens: number | null; contextWindow: number; percent: number | null } => ({ tokens: 100, contextWindow: 1000, percent: 10 }),
		/** Background task jobs OMP reports for this session. */
		jobs: [] as any[],
		getAsyncJobSnapshot() {
			return { running: ctx.jobs, recent: [], delivery: {} };
		},
		setInterval(callback: () => void, ms: number) {
			const timer = setInterval(callback, ms);
			timer.unref();
			timers.add(timer);
			return timer;
		},
		clearTimer(timer: NodeJS.Timeout) {
			clearInterval(timer);
			timers.delete(timer);
		},
		abort,
		ui: {
			setStatus: (key: string, value: string | undefined) => {
				status[key] = value;
			},
			notify: () => undefined,
		},
		status,
	};
	return ctx;
}

async function withExtension(
	run: (env: {
		fx: Awaited<ReturnType<typeof fixture>>;
		browser: Awaited<ReturnType<typeof openBrowser>>;
		fake: ReturnType<typeof fakePi>;
		ctx: ReturnType<typeof fakeCtx>;
		cwd: string;
	}) => Promise<void>,
	access?: AccessConfig,
	hub: Partial<HubOptions> = {},
): Promise<void> {
	const fx = await fixture(undefined, undefined, { ...hub, ...(access ? { access } : {}) });
	const cwd = await mkdtemp(join(tmpdir(), "pwu-cwd-"));
	await writeFile(join(fx.dir, "config.json"), "{}");
	const previous = process.env.PI_TEAM_CONSOLE_DIR;
	process.env.PI_TEAM_CONSOLE_DIR = fx.dir;
	const fake = fakePi();
	piTeamConsole(fake.pi);
	const ctx = fakeCtx(cwd);
	try {
		const browser = await openBrowser(fx, (await login(fx)).cookie ?? "");
		browser.send({ type: "open", agentKey: KEY });
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "history" }> => m.type === "history");
		await fake.fire("session_start", {}, ctx);
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.connected === true, "bridge connect");
		try {
			await run({ fx, browser, fake, ctx, cwd });
		} finally {
			await fake.fire("session_shutdown", {}, ctx);
		}
		browser.close();
	} finally {
		if (previous === undefined) delete process.env.PI_TEAM_CONSOLE_DIR;
		else process.env.PI_TEAM_CONSOLE_DIR = previous;
		await fx.cleanup();
		await rm(cwd, { recursive: true, force: true });
	}
}

const messageWith = (text: string) => (m: HubToBrowser): m is Extract<HubToBrowser, { type: "message" }> =>
	m.type === "message" && m.message.text === text;

test("a supporting hub gives a transient Mermaid prompt hint; an older hub on reconnect does not", async () => {
	const webRoot = fileURLToPath(new URL("../web", import.meta.url));
	const vendor = { "/vendor/mermaid.min.js": createRequire(import.meta.url).resolve("mermaid/dist/mermaid.min.js") };
	await withExtension(async ({ fx, browser, fake, ctx }) => {
		const run = () => fake.results("before_agent_start", { systemPrompt: ["Other hooks remain."] }, ctx);
		const hint = "Team Console renders fenced `mermaid` code blocks as diagrams in your replies. Use Mermaid when a diagram would communicate something more clearly than text alone.";
		browser.close();
		for (let i = 0; i < 2; i++) assert.deepEqual(await run(), [{ systemPrompt: ["Other hooks remain.", hint] }]);
		assert.deepEqual(fake.sent, []);
		const worker = await fetch(`${fx.base}/mermaid-worker.js`, { method: "HEAD" });
		assert.equal(worker.status, 200);
		assert.equal(worker.headers.get("content-security-policy"), "default-src 'none'; script-src 'self'; connect-src 'none'");
		const bundle = await fetch(`${fx.base}/vendor/mermaid.min.js`, { method: "HEAD" });
		assert.equal(bundle.status, 200);
		assert.match(bundle.headers.get("content-type") ?? "", /javascript/);
		const restarted = await fx.restart();
		const nextBrowser = await openBrowser(restarted, (await login(restarted)).cookie!);
		try {
			await nextBrowser.waitFor((m) => agentsMsg(m) && agentOf(m)?.connected === true, "connected to old hub");
			assert.deepEqual(await run(), [undefined]);
		} finally {
			nextBrowser.close();
			await restarted.cleanup();
		}
	}, undefined, { webRoot, vendor });
});

test("with no hub config on the machine the bridge stays inert", async () => {
	const fx = await fixture();
	const cwd = await mkdtemp(join(tmpdir(), "pwu-cwd-"));
	const previous = process.env.PI_TEAM_CONSOLE_DIR;
	process.env.PI_TEAM_CONSOLE_DIR = fx.dir;
	const fake = fakePi();
	piTeamConsole(fake.pi);
	const ctx = fakeCtx(cwd);
	try {
		const browser = await openBrowser(fx, (await login(fx)).cookie ?? "");
		await browser.waitFor(agentsMsg);
		await fake.fire("session_start", {}, ctx);
		// A second, deterministic round trip proves nothing connected in between.
		browser.send({ type: "pin", agentKey: KEY, on: true });
		const after = await browser.next(agentsMsg);
		assert.equal(agentOf(after as Extract<HubToBrowser, { type: "agents" }>)?.connected, false);
		assert.equal(fake.tools.size, 0);
		browser.close();
	} finally {
		await fake.fire("session_shutdown", {}, ctx);
		if (previous === undefined) delete process.env.PI_TEAM_CONSOLE_DIR;
		else process.env.PI_TEAM_CONSOLE_DIR = previous;
		await fx.cleanup();
		await rm(cwd, { recursive: true, force: true });
	}
});

test("root TUI and RPC advertise ephemeral sessions, but print, JSON and opt-out do not connect", async () => {
	const access = parseAccess({ default: { ephemeral: "chat" } }, ["arnab", "johnny"]);
	const fx = await fixture(undefined, { agents: [] }, { access });
	const oldDir = process.env.PI_TEAM_CONSOLE_DIR;
	const oldMode = process.env.PI_TEAM_CONSOLE;
	process.env.PI_TEAM_CONSOLE_DIR = fx.dir;
	try {
		await writeFile(join(fx.dir, "config.json"), "{}");
		const browser = await openBrowser(fx, (await login(fx)).cookie!);
		await browser.waitFor(agentsMsg);
		for (const [mode, off] of [["tui", false], ["rpc", false], ["print", false], ["json", false], ["tui", true]] as const) {
			const key = `sample-${mode}-${off ? "off" : "on"}`;
			if (off) process.env.PI_TEAM_CONSOLE = " OFF ";
			else delete process.env.PI_TEAM_CONSOLE;
			const fake = fakePi();
			piTeamConsole(fake.pi);
			let said = "";
			const ctx = { ...fakeCtx("/work/fixture"), mode, sessionManager: { getSessionId: () => key } };
			const cmdCtx = { ...ctx, ui: { ...ctx.ui, notify: (text: string) => { said = text; } } };
			const command = fake.commands.get("web")!;
			try {
				await fake.fire("session_start", {}, ctx);
				if (!off && (mode === "tui" || mode === "rpc")) {
					await browser.waitFor((m) => agentsMsg(m) && agentOf(m, key)?.ephemeral === true && agentOf(m, key)?.connected === true);
				} else {
					await command.handler("status", cmdCtx);
					assert.match(said, /Not connected/);
					await command.handler("start", cmdCtx);
					assert.match(said, /disabled/);
					assert.equal(fx.hub.store.knownAgents()[key], undefined);
				}
			} finally {
				await fake.fire("session_shutdown", {}, ctx);
			}
		}
	} finally {
		if (oldDir === undefined) delete process.env.PI_TEAM_CONSOLE_DIR;
		else process.env.PI_TEAM_CONSOLE_DIR = oldDir;
		if (oldMode === undefined) delete process.env.PI_TEAM_CONSOLE;
		else process.env.PI_TEAM_CONSOLE = oldMode;
		await fx.cleanup();
	}
});

test("only the main session of a process connects; subagent sessions never do", async () => {
	await withExtension(async ({ browser, ctx, cwd }) => {
		// OMP binds every extension into each subagent session too; its ctx says it is a subagent.
		const child = fakePi();
		piTeamConsole(child.pi);
		const childCtx = fakeCtx(cwd);
		childCtx.sessionManager = { getSessionId: () => KEY2 };
		childCtx.agent = { kind: "sub", id: "0-Explore", name: "explore", depth: 1 };
		await child.fire("session_start", {}, childCtx);
		await child.fire("agent_start", {}, childCtx);
		await child.fire("message_end", { message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "child output" }] } }, childCtx);
		// A deterministic round trip through the hub: the child produced nothing and did not connect.
		browser.send({ type: "pin", agentKey: KEY2, on: true });
		const agents = (await browser.next(agentsMsg)) as Extract<HubToBrowser, { type: "agents" }>;
		assert.equal(agentOf(agents, KEY2)?.connected, false);
		assert.equal(agentOf(agents, KEY)?.connected, true);
		assert.equal(child.tools.size, 0);
		const manual = child.commands.get("web");
		let said = "";
		await manual?.handler("start", { ...childCtx, ui: { ...childCtx.ui, notify: (text: string) => void (said = text) } });
		assert.match(said, /subagent session/);
		// The child shutting down must not disconnect the main session.
		await child.fire("session_shutdown", {}, childCtx);
		browser.send({ type: "pin", agentKey: KEY2, on: false });
		const after = (await browser.next(agentsMsg)) as Extract<HubToBrowser, { type: "agents" }>;
		assert.equal(agentOf(after, KEY)?.connected, true);
		void ctx;
	});
});

test("/web stop disconnects one session and /web start reconnects it", async () => {
	await withExtension(async ({ browser, fake, ctx }) => {
		const web = fake.commands.get("web");
		await web?.handler("stop", ctx);
		await browser.next((m) => agentsMsg(m) && agentOf(m)?.connected === false);
		await web?.handler("start", ctx);
		await browser.next((m) => agentsMsg(m) && agentOf(m)?.connected === true);
	});
});

const approvalAsked = (approvalId: string) => ({ type: "tool_approval_requested", sessionId: KEY, approvalId, toolCallId: `call-${approvalId}`, toolName: "bash", approvalMode: "always-ask", prompt: { title: "private prompt fixture" }, safetyChecks: false, answerable: true });
const approvalAnswered = (approvalId: string) => ({ type: "tool_approval_resolved", sessionId: KEY, approvalId, toolCallId: `call-${approvalId}`, toolName: "bash", approved: true, by: "local" });

test("tool approvals and the plan review show as waiting for input, separate from turn state, without their text", async () => {
	await withExtension(async ({ browser, fake, ctx }) => {
		await fake.fire("agent_start", {}, ctx);
		const appeared = browser.next((m) => agentsMsg(m) && agentOf(m)?.waitingForInput === true, "tool approval");
		await fake.fire("tool_approval_requested", approvalAsked("a1"), ctx);
		const waiting = await appeared;
		assert.ok(agentsMsg(waiting));
		assert.equal(agentOf(waiting)?.state, "busy");
		assert.ok(!JSON.stringify(waiting).includes("private prompt fixture"));

		// Two approvals open at once: answering one leaves the agent waiting on the other.
		await fake.fire("tool_approval_requested", approvalAsked("a2"), ctx);
		await fake.fire("tool_approval_resolved", approvalAnswered("a1"), ctx);
		const cleared = browser.next(agentsMsg, "both closed while still busy");
		await fake.fire("tool_approval_resolved", approvalAnswered("a2"), ctx);
		const after = await cleared;
		assert.ok(agentsMsg(after));
		assert.equal(agentOf(after)?.waitingForInput, undefined);
		assert.equal(agentOf(after)?.state, "busy");

		await fake.fire("agent_end", { messages: [] }, ctx);
		const review = browser.next((m) => agentsMsg(m) && agentOf(m)?.waitingForInput === true, "plan review while idle");
		await fake.fire("plan_review_requested", { type: "plan_review_requested", reviewId: "r1", sessionId: KEY, title: "Plan", planFilePath: "/p.md", planContent: "secret plan", options: [] }, ctx);
		const idle = await review;
		assert.ok(agentsMsg(idle));
		assert.equal(agentOf(idle)?.state, "idle");
		assert.ok(!JSON.stringify(idle).includes("secret plan"));
		const reviewed = browser.next((m) => agentsMsg(m) && agentOf(m)?.waitingForInput === undefined, "plan review answered");
		await fake.fire("plan_review_resolved", { type: "plan_review_resolved", reviewId: "r1", sessionId: KEY, choice: "execute", by: "local" }, ctx);
		await reviewed;
	});
});

test("a blocking prompt is re-advertised on reconnect and never appears offline", async () => {
	await withExtension(async ({ browser, fake, ctx }) => {
		const web = fake.commands.get("web");
		assert.ok(web);
		const appeared = browser.next((m) => agentsMsg(m) && agentOf(m)?.waitingForInput === true);
		await fake.fire("tool_approval_requested", approvalAsked("a1"), ctx);
		await appeared;

		const offline = browser.next((m) => agentsMsg(m) && agentOf(m)?.connected === false);
		await web.handler("stop", ctx);
		const disconnected = await offline;
		assert.ok(agentsMsg(disconnected));
		assert.equal(agentOf(disconnected)?.waitingForInput, undefined);

		const resumed = browser.next((m) => agentsMsg(m) && agentOf(m)?.connected === true);
		await web.handler("start", ctx);
		const reconnected = await resumed;
		assert.ok(agentsMsg(reconnected));
		assert.equal(agentOf(reconnected)?.waitingForInput, true);

		const offlineAgain = browser.next((m) => agentsMsg(m) && agentOf(m)?.connected === false);
		await web.handler("stop", ctx);
		await offlineAgain;
		await fake.fire("tool_approval_resolved", approvalAnswered("a1"), ctx);
		const resumedAgain = browser.next((m) => agentsMsg(m) && agentOf(m)?.connected === true);
		await web.handler("start", ctx);
		const afterClose = await resumedAgain;
		assert.ok(agentsMsg(afterClose));
		assert.equal(agentOf(afterClose)?.waitingForInput, undefined);
	});
});

test("web prompts reach the agent attributed, are not echoed back, and the reply is mirrored", async () => {
	await withExtension(async ({ browser, fake, ctx }) => {
		browser.send({ type: "send", agentKey: KEY, text: "run the tests" });
		await browser.waitFor(messageWith("run the tests"));
		// The prompt is injected by the bridge; wait for it through the fake.
		await fake.waitSent(1);
		assert.equal(fake.sent[0]?.text, "[Arnab (id: arnab)]: run the tests");
		assert.deepEqual(fake.sent[0]?.options, { attribution: "user" }, "a person typed it");

		await fake.fire("agent_start", {}, ctx);
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.state === "busy");
		// omp reports the injected prompt as a user message; it must not appear twice.
		await fake.fire("message_end", { message: { role: "user", content: [{ type: "text", text: "[Arnab (id: arnab)]: run the tests" }] } }, ctx);
		await fake.fire("tool_execution_start", { toolCallId: "call-1", toolName: "read", args: { path: "/a.ts" } }, ctx);
		await fake.fire("tool_execution_end", { toolCallId: "call-1", toolName: "read", isError: false, durationMs: 42 }, ctx);
		await fake.fire("message_end", { message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "All green." }] } }, ctx);
		const tool = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "message" }> => m.type === "message" && m.message.role === "tool");
		assert.equal(tool.message.text, "📄 reading /a.ts");
		assert.deepEqual(tool.message.tool, { callId: "call-1", name: "read", state: "running", detail: 'path: "/a.ts"' });
		const finished = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "toolUpdate" }> => m.type === "toolUpdate");
		assert.deepEqual([finished.tool.state, finished.tool.durationMs], ["ok", 42]);
		const reply = await browser.waitFor(messageWith("All green."));
		assert.equal(reply.message.role, "assistant");

		// While busy, a second web prompt steers the running turn.
		browser.send({ type: "send", agentKey: KEY, text: "also lint" });
		await browser.waitFor(messageWith("also lint"));
		await fake.waitSent(2);
		assert.deepEqual(fake.sent[1]?.options, { deliverAs: "steer", attribution: "user" });

		// A run that OMP continues on its own has not settled yet.
		await fake.fire("agent_end", { messages: [], willContinue: true }, ctx);
		browser.send({ type: "pin", agentKey: KEY, on: true });
		const continuing = (await browser.next(agentsMsg)) as Extract<HubToBrowser, { type: "agents" }>;
		assert.equal(agentOf(continuing)?.state, "busy");
		await fake.fire("agent_end", { messages: [] }, ctx);
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.state === "idle");

		// A prompt typed in the terminal is mirrored as a user message from the terminal.
		await fake.fire("message_end", { message: { role: "user", content: [{ type: "text", text: "typed locally" }] } }, ctx);
		const typed = await browser.waitFor(messageWith("typed locally"));
		assert.equal(typed.message.author?.origin, "terminal");

		const echoes = fake.sent.length;
		assert.equal(echoes, 2);
	});
});

test("a web prompt omp does not admit is reported in the chat instead of failing silently", async () => {
	await withExtension(async ({ browser, fake }) => {
		fake.refusals.push(new Error("the session is shutting down"));
		browser.send({ type: "send", agentKey: KEY, text: "anyone there?" });
		await browser.waitFor(messageWith("⚠️ The agent did not accept the message: the session is shutting down"));
	});
});

test("slash commands are handled by the bridge and never reach the model", async () => {
	let aborted = 0;
	await withExtension(async ({ browser, fake, ctx }) => {
		(ctx as any).abort = () => {
			aborted++;
		};
		browser.send({ type: "send", agentKey: KEY, text: "/thinking high" });
		const note = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "message" }> => m.type === "message" && m.message.role === "note");
		assert.match(note.message.text, /high/);
		assert.equal(fake.pi.getThinkingLevel(), "high");

		browser.send({ type: "send", agentKey: KEY, text: "/model opus" });
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "message" }> => m.type === "message" && m.message.role === "note" && /opus/i.test(m.message.text));
		assert.deepEqual(fake.modelCalls, ["anthropic/opus"]);

		browser.send({ type: "send", agentKey: KEY, text: "/nonsense" });
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "message" }> => m.type === "message" && m.message.role === "note" && /Unknown command/.test(m.message.text));

		browser.send({ type: "send", agentKey: KEY, text: "/help" });
		const help = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "message" }> => m.type === "message" && m.message.role === "note" && /\/compact/.test(m.message.text));
		assert.doesNotMatch(help.message.text, /\/status/);
		assert.doesNotMatch(help.message.text, /\/reload/, "omp cannot reload extension code remotely");
		browser.send({ type: "send", agentKey: KEY, text: "/reload" });
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "message" }> => m.type === "message" && m.message.role === "note" && /Unknown command/.test(m.message.text));

		// /stop interrupts only a running turn.
		browser.send({ type: "send", agentKey: KEY, text: "/stop" });
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "message" }> => m.type === "message" && m.message.role === "note" && /Nothing is running/.test(m.message.text));
		assert.equal(aborted, 0);
		await fake.fire("agent_start", {}, ctx);
		browser.send({ type: "send", agentKey: KEY, text: "/stop" });
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "message" }> => m.type === "message" && m.message.role === "note" && /Interrupting/.test(m.message.text));
		assert.equal(aborted, 1);
		assert.equal(fake.sent.length, 0, "no command was forwarded to the model");

		// A path is an ordinary message, not a command.
		await fake.fire("agent_end", { messages: [] }, ctx);
		browser.send({ type: "send", agentKey: KEY, text: "/home/me/file.txt is broken" });
		await browser.waitFor(messageWith("/home/me/file.txt is broken"));
	});
	assert.equal(aborted, 1);
});

test("web model commands refresh before listing and retry only an unknown model before switching", async () => {
	await withExtension(async ({ browser, fake, ctx }) => {
		let refreshes = 0;
		const models = ctx.modelRegistry.getAvailable();
		ctx.modelRegistry.getAvailable = () => models;
		ctx.modelRegistry.refresh = async () => {
			refreshes++;
			models.push({ provider: "test", id: `new-model-${refreshes}`, name: `New Model ${refreshes}` });
		};
		const send = (text: string) => browser.send({ type: "send", agentKey: KEY, text });

		send("/model list new-model-1");
		await browser.waitFor(messageWith("• test/new-model-1 (New Model 1)"));
		send("/model opus");
		await browser.waitFor(messageWith("✅ Model set to anthropic/opus for this session."));
		assert.equal(refreshes, 1, "a known model does not trigger a refresh");
		send("/model test/new-model-2");
		await browser.waitFor(messageWith("✅ Model set to test/new-model-2 for this session."));
		assert.equal(refreshes, 2, "an unknown query is retried exactly once");
		assert.deepEqual(fake.modelCalls, ["anthropic/opus", "test/new-model-2"]);

		ctx.modelRegistry.refresh = async () => { throw new Error("private provider diagnostic"); };
		send("/model list sonnet");
		await browser.waitFor(messageWith("Could not fully refresh the model catalog; results may be cached.\n▶ anthropic/sonnet (Sonnet)"));
		send("/model list absent");
		await browser.waitFor(messageWith("Could not fully refresh the model catalog; results may be cached.\nNo models match `absent`."));
		assert.equal(fake.sent.length, 0);
	});
});

test("restricted slash switches authorize the resolved ref and filter model listings", async () => {
	const access = parseAccess({ users: { arnab: { modelSwitch: ["anthropic/opus*"] } } }, ["arnab", "johnny"]);
	await withExtension(async ({ browser, fake, ctx }) => {
		ctx.model = { provider: "example", id: "current" };
		ctx.modelRegistry.getAvailable = () => [
			{ provider: "anthropic", id: "sonnet", name: "Sonnet" },
			{ provider: "anthropic", id: "opus", name: "Sonnet-inspired Opus" },
			{ provider: "example", id: "blocked", name: "Blocked" },
		];
		const command = async (text: string) => {
			const next = browser.next((m) => m.type === "message" && m.message.role === "note");
			browser.send({ type: "send", agentKey: KEY, text, modelSwitch: ["example/*"] }); // Browser cannot supply policy.
			const result = await next;
			assert.equal(result.type, "message");
			return result.message.text;
		};
		assert.equal(await command("/model"), "Model: example/current");
		assert.equal(await command("/model list"), "• anthropic/opus (Sonnet-inspired Opus)");
		assert.match(await command("/model sonnet"), /not allowed for your account/, "do not resolve an exact disallowed ID to an allowed fuzzy match");
		assert.match(await command("  /MoDeL\u00a0blocked"), /not allowed for your account/);
		assert.deepEqual(fake.modelCalls, []);
		assert.equal(await command("/model opus"), "✅ Model set to anthropic/opus for this session.");
		assert.deepEqual(fake.modelCalls, ["anthropic/opus"]);
		assert.match(await command("/thinking high"), /Thinking level set to high/);
		assert.equal(fake.sent.length, 0, "commands did not become prompts");
		browser.send({ type: "send", agentKey: KEY, text: "/model/config.json is a path" });
		await fake.waitSent(1);
		assert.match(fake.sent[0]?.text ?? "", /\/model\/config\.json/);
	}, access);
});

test("a model switch does not interrupt a turn started during the refresh", { timeout: 5000 }, async () => {
	await withExtension(async ({ browser, fake, ctx }) => {
		const models = ctx.modelRegistry.getAvailable();
		ctx.modelRegistry.getAvailable = () => models;
		ctx.modelRegistry.refresh = async () => {
			models.push({ provider: "test", id: "new-model", name: "New Model" });
			await fake.fire("agent_start", {}, ctx);
		};
		browser.send({ type: "send", agentKey: KEY, text: "/model test/new-model" });
		await browser.waitFor((m) => m.type === "message" && m.message.role === "note" && m.message.text.startsWith("⏳ The agent is busy"));
		assert.deepEqual(fake.modelCalls, []);
	});
});

test("the model picker offers the session's models and their thinking levels, then confirms what omp applied", async () => {
	await withExtension(async ({ browser, fake, ctx }) => {
		const sonnet = { provider: "anthropic", id: "sonnet", name: "Sonnet", reasoning: true, thinking: { efforts: ["minimal", "medium", "high", "max", "persistent"] } };
		const other = { provider: "test", id: "other", name: "Other", reasoning: false };
		const outside = { provider: "test", id: "not-selectable", name: "Not selectable", reasoning: true };
		ctx.models.list = () => [sonnet, other];
		ctx.modelRegistry.getAvailable = () => [sonnet, other, outside];
		ctx.modelRegistry.refresh = async () => { throw new Error("provider diagnostics"); };
		const choose = fake.pi.setModel;
		fake.pi.setModel = async (model: typeof other) => {
			ctx.model = model;
			fake.pi.setThinkingLevel("off");
			return choose(model);
		};

		browser.send({ type: "modelCatalog", agentKey: KEY, requestId: "catalog" });
		const list = await browser.waitFor((m) => m.type === "modelCatalogResult" && m.requestId === "catalog");
		assert.equal(list.type, "modelCatalogResult");
		assert.ok(list.ok);
		assert.equal(list.stale, true);
		assert.deepEqual(list.current, { ref: "anthropic/sonnet", thinking: "medium" });
		assert.deepEqual(list.models.map((m) => [m.ref, m.thinkingLevels]), [
			["anthropic/sonnet", ["off", "minimal", "medium", "high", "max"]], ["test/other", ["off"]],
		]);

		const apply = (requestId: string, preset: { ref: string; thinking?: string }) => {
			browser.send({ type: "modelApply", agentKey: KEY, requestId, preset });
			return browser.waitFor((m) => m.type === "modelApplyResult" && m.requestId === requestId);
		};
		const rejected = (reply: HubToBrowser, error: RegExp) => {
			assert.equal(reply.type, "modelApplyResult");
			assert.equal(reply.ok, false);
			assert.match(reply.error, error);
		};
		rejected(await apply("unscoped", { ref: "test/not-selectable" }), /not available/);
		rejected(await apply("unsupported", { ref: "test/other", thinking: "high" }), /does not support/);
		assert.deepEqual(fake.modelCalls, []);

		assert.deepEqual(await apply("level-only", { ref: "anthropic/sonnet", thinking: "max" }), {
			type: "modelApplyResult", requestId: "level-only", agentKey: KEY, ok: true, current: { ref: "anthropic/sonnet", thinking: "max" },
		});
		assert.deepEqual(fake.modelCalls, [], "changing only thinking never calls setModel");
		assert.deepEqual(await apply("switch", { ref: "test/other" }), {
			type: "modelApplyResult", requestId: "switch", agentKey: KEY, ok: true, current: { ref: "test/other", thinking: "off" },
		});
		assert.deepEqual(await apply("both", { ref: "anthropic/sonnet", thinking: "high" }), {
			type: "modelApplyResult", requestId: "both", agentKey: KEY, ok: true, current: { ref: "anthropic/sonnet", thinking: "high" },
		});
		ctx.isIdle = () => false; // omp has started working, before the bridge status reaches the hub.
		rejected(await apply("local-busy", { ref: "test/other" }), /busy/);
		ctx.isIdle = () => true;
		await fake.fire("agent_start", {}, ctx);
		await browser.waitFor((m) => agentsMsg(m) && agentOf(m)?.state === "busy");
		rejected(await apply("busy", { ref: "test/other" }), /busy/);
		assert.deepEqual(fake.modelCalls, ["test/other", "anthropic/sonnet"]);
		assert.equal(fake.sent.length, 0, "structured requests are not prompts");
	});
});

test("switching to another session moves the bridge to it; re-opening the same session keeps it connected", async () => {
	await withExtension(async ({ browser, fake, ctx }) => {
		// OMP's ctx.reload() re-switches to the same session file: nothing changes for the hub.
		await fake.fire("tool_approval_requested", approvalAsked("a1"), ctx);
		await browser.waitFor((m) => agentsMsg(m) && agentOf(m)?.waitingForInput === true);
		await fake.fire("session_switch", { type: "session_switch", reason: "resume", previousSessionFile: "/s/a.jsonl" }, ctx);
		browser.send({ type: "pin", agentKey: KEY, on: true });
		const same = (await browser.next(agentsMsg)) as Extract<HubToBrowser, { type: "agents" }>;
		assert.equal(agentOf(same)?.connected, true);
		assert.equal(agentOf(same)?.waitingForInput, true, "state of the same session is kept");

		// /new (or /resume of another session): the old session goes offline, the new one connects fresh.
		ctx.sessionManager = { getSessionId: () => KEY2 };
		await fake.fire("session_switch", { type: "session_switch", reason: "new", previousSessionFile: "/s/a.jsonl" }, ctx);
		const moved = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m, KEY)?.connected === false && agentOf(m, KEY2)?.connected === true, "bridge moved");
		assert.equal(agentOf(moved, KEY2)?.waitingForInput, undefined, "the old session's prompt is not carried over");

		// A fork creates a new session too.
		ctx.sessionManager = { getSessionId: () => KEY };
		await fake.fire("session_branch", { type: "session_branch", reason: "fork", previousSessionFile: "/s/b.jsonl" }, ctx);
		await browser.waitFor((m) => agentsMsg(m) && agentOf(m, KEY2)?.connected === false && agentOf(m, KEY)?.connected === true, "fork rebinds");
		assert.equal(fake.commands.has("web-reload"), false, "there is no remote reload command");
	});
});

test("a terminal /model or thinking change OMP does not announce reaches the console by the status poll", async () => {
	const saved = STATUS_POLL_MS.value;
	STATUS_POLL_MS.value = 20;
	try {
		await withExtension(async ({ browser, fake, ctx }) => {
			ctx.model = { provider: "anthropic", id: "opus" };
			await browser.waitFor((m) => agentsMsg(m) && agentOf(m)?.model === "anthropic/opus", "model change while idle");
			fake.pi.setThinkingLevel("high");
			await browser.waitFor((m) => agentsMsg(m) && agentOf(m)?.thinking === "high", "thinking change while idle");
		});
	} finally {
		STATUS_POLL_MS.value = saved;
	}
});

test("the image tool exists only once connected and accepts only real images", async () => {
	await withExtension(async ({ browser, fake, ctx, cwd }) => {
		const tool = fake.tools.get("web_send_image");
		assert.ok(tool, "registered after the bridge connected");
		await writeFile(join(cwd, "chart.png"), PNG);
		await writeFile(join(cwd, "fake.png"), "<svg onload=alert(1)>");

		const ok = await tool.execute("1", { path: "chart.png", caption: "accuracy" }, undefined, undefined, ctx);
		assert.equal(ok.details.ok, true);
		const image = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "message" }> => m.type === "message" && m.message.role === "image");
		assert.equal(image.message.image?.mediaType, "image/png");
		assert.equal(image.message.text, "accuracy");

		const bad = await tool.execute("2", { path: "fake.png" }, undefined, undefined, ctx);
		assert.equal(bad.details.ok, false);
		const both = await tool.execute("3", { path: "chart.png", base64: "AA==" }, undefined, undefined, ctx);
		assert.equal(both.details.ok, false);
		const missing = await tool.execute("4", { path: "nope.png" }, undefined, undefined, ctx);
		assert.equal(missing.details.ok, false);
	});
});

test("review, highlight and user-list tools post cards, explain mistakes, and the old text tags do nothing", async () => {
	await withExtension(async ({ fx, browser, fake, ctx }) => {
		const names = ["web_send_image", "web_request_review", "web_highlight", "web_list_users"];
		for (const name of names) {
			assert.ok(fake.tools.get(name), `${name} registered once connected`);
			assert.equal(typeof fake.tools.get(name).renderCall, "function", `${name} has a terminal call renderer`);
			assert.equal(typeof fake.tools.get(name).renderResult, "function", `${name} has a terminal result renderer`);
		}
		// The renderers return rows the terminal draws at its width.
		const theme = { fg: (_color: string, value: string) => value, bold: (value: string) => value };
		const options = { expanded: false, isPartial: false };
		const call = fake.tools.get("web_request_review").renderCall({ title: "Ship it?", to: ["arnab"] }, options, theme);
		assert.equal(call.render(200).join("\n").trim(), "⚑ Review requested Ship it? → @arnab");
		const row = fake.tools.get("web_request_review").renderResult({ details: { ok: true } }, options, theme, { title: "t", details: "Body text" });
		assert.match(row.render(200).join("\n"), /✓ posted to the web UI[^\n]*\n\s+Body text/);
		// Posting cards and images changes what people see; listing users only reads.
		assert.deepEqual(names.map((name) => fake.tools.get(name).approval), ["write", "write", "write", "read"]);
		for (const name of names) assert.equal(fake.tools.get(name).promptSnippet, undefined);
		assert.match(fake.tools.get("web_request_review").description, /\[Re: <title>\]/);
		// A person's "tag me" has to lead to a tool call, not a typed @name.
		for (const name of ["web_request_review", "web_highlight"]) {
			const description = fake.tools.get(name).description as string;
			assert.match(description, /asks to be tagged/);
			assert.match(description, /\(id: …\)/);
			assert.match(description, /Never type @name to notify someone/);
			// The card is the message: what to put in it, and what the reply may be.
			assert.match(description, /The card IS your message/);
			assert.match(description, /everything you want them to read in `details`/);
			assert.match(description, /at most one short line/);
			assert.match(description, /Do not restate, summarize or continue the card's content in a following message/);
			assert.match(description, /do not explain how tagging works/);
		}

		// Two users are configured, so the addressee is required.
		const unaddressed = await fake.tools.get("web_request_review").execute("0", { title: "Ship it?" }, undefined, undefined, ctx);
		assert.equal(unaddressed.details.ok, false);
		assert.match(unaddressed.content[0].text, /^to is required: .*valid ids: arnab, johnny/);

		const review = await fake.tools.get("web_request_review").execute("1", { title: "Ship it?", details: "All green.", to: ["arnab"] }, undefined, undefined, ctx);
		assert.equal(review.details.ok, true);
		assert.match(review.content[0].text, /\[Re: Ship it\?\]/);
		assert.match(review.content[0].text, /card is your message .* do not restate or summarize it, and end with at most one short line/);
		const card = await browser.waitFor(messageWith("[Review Needed] Ship it?\nAll green."));
		assert.equal(card.message.role, "assistant");
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.flags === 1);

		const highlight = await fake.tools.get("web_highlight").execute("2", { title: "Best run", to: ["all"] }, undefined, undefined, ctx);
		assert.equal(highlight.details.ok, true);
		assert.match(highlight.content[0].text, /card is your message .* do not restate or summarize it, and end with at most one short line/);
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.highlights === 1);

		const bad = await fake.tools.get("web_request_review").execute("3", { title: "x", to: ["nobody"] }, undefined, undefined, ctx);
		assert.equal(bad.details.ok, false);
		assert.match(bad.content[0].text, /unknown user id "nobody"; valid ids: /);

		const users = await fake.tools.get("web_list_users").execute("4", {}, undefined, undefined, ctx);
		assert.equal(users.details.ok, true);
		assert.ok(users.details.users.some((user: { id: string }) => user.id === "arnab"));

		// A text tag in an ordinary reply is just text now.
		await fake.fire("message_end", { message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "[Review Needed] not a tool call" }] } }, ctx);
		await browser.waitFor(messageWith("[Review Needed] not a tool call"));
		assert.equal(fx.hub.store.marksFor(KEY, "arnab").filter((mark) => mark.kind === "flag").length, 1);
	});
});

test("the tools fail fast and clearly once the bridge is stopped", async () => {
	await withExtension(async ({ fake, ctx }) => {
		const tool = fake.tools.get("web_request_review");
		await fake.fire("session_shutdown", {}, ctx);
		const result = await tool.execute("1", { title: "Anyone there?" }, undefined, undefined, ctx);
		assert.equal(result.details.ok, false);
		assert.match(result.content[0].text, /not connected/);
	});
});

test("after a session start the counts are retried until the jobs and watch extensions are ready, with no turn needed", async () => {
	// Right after a start those extensions answer with an error until they have their session. Only the delays are
	// shortened here; the test waits for the outcome, not for time.
	const saved = STARTUP_COUNT_RETRY_MS.splice(0, STARTUP_COUNT_RETRY_MS.length, ...Array(12).fill(20));
	try {
		await withExtension(async ({ browser, fake }) => {
			let ready = false;
			const answer = (request: string, response: string, schema: string, key: string, items: unknown[]) =>
				fake.events.on(request, (event) => {
					fake.events.emit(response, {
						schema_version: schema,
						request_id: event.request_id,
						operation: "status",
						...(ready ? { ok: true, result: { [key]: items } } : { ok: false, error: "session is not initialized" }),
					});
				});
			answer("pi-background-jobs:request:v1", "pi-background-jobs:response:v1", "pi-background-jobs.extension-response.v1", "tasks", [{ id: "a", name: "train", status: "running" }]);
			answer("pi-watch:request:v1", "pi-watch:response:v1", "pi-watch.extension-response.v1", "watches", [{ id: "w", name: "w", status: "running" }]);
			await new Promise((done) => setTimeout(done, 100)); // some attempts fail first
			ready = true;
			const status = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.jobs === 1 && agentOf(m)?.watches === 1, "counts after retry");
			assert.deepEqual(agentOf(status)?.jobItems, [{ name: "train" }]);
		});
	} finally {
		STARTUP_COUNT_RETRY_MS.splice(0, STARTUP_COUNT_RETRY_MS.length, ...saved);
	}
});

test("a team_reply chip learns its recipient from the tool result and is renamed", async () => {
	await withExtension(async ({ fx, browser, fake, ctx }) => {
		const dev1 = "6259e1f1-4d47-4b46-b166-e8eeba132156";
		fx.registry.agents.push({ sessionId: "01a1f8f8-0000-7000-8000-00000000d001", registryId: dev1, name: "Dev Agent 1", teams: ["dev"], cwd: "/work/dev", status: "active" });
		await fx.hub.syncRegistry();
		await fake.fire("tool_execution_start", { toolCallId: "r1", toolName: "team_reply", args: { reply_to: "m1", text: "Done." } }, ctx);
		const chip = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "message" }> => m.type === "message" && m.message.tool?.callId === "r1");
		assert.equal(chip.message.text, "📨 ↩ reply");
		await fake.fire("tool_execution_end", { toolCallId: "r1", toolName: "team_reply", isError: false, durationMs: 12, result: { details: { to: dev1, reply_to: "m1" } } }, ctx);
		const done = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "toolUpdate" }> => m.type === "toolUpdate" && m.tool.callId === "r1");
		assert.equal(done.tool.label, "📨 → Dev Agent 1");
		assert.equal(done.tool.detail, 'to: Dev Agent 1 (6259e1f1)\nreply_to: "m1"\n\nDone.');
		assert.deepEqual([done.tool.state, done.tool.durationMs], ["ok", 12]);
	});
});

test("the context figure is cleared when Pi reports it unknown after compaction, and returns with the next response", async () => {
	await withExtension(async ({ browser, fake, ctx }) => {
		const known = (percent: number) => (m: HubToBrowser): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.contextPercent === percent;
		await fake.fire("agent_start", {}, ctx);
		await browser.waitFor(known(10));

		// Pi: no token count until the first response after compaction.
		ctx.getContextUsage = () => ({ tokens: null, contextWindow: 1000, percent: null });
		await fake.fire("session_compact", { reason: "manual", compactionEntry: { tokensBefore: 50000 } }, ctx);
		const cleared = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.contextWindow === 1000 && agentOf(m)?.contextPercent === undefined && agentOf(m)?.contextTokens === undefined);
		assert.equal(agentOf(cleared)?.contextWindow, 1000, "the window stays known, so the popover can say 'unknown of N'");

		ctx.getContextUsage = () => ({ tokens: 40, contextWindow: 1000, percent: 4 });
		await fake.fire("agent_end", { messages: [] }, ctx);
		const back = await browser.waitFor(known(4));
		assert.equal(agentOf(back)?.contextTokens, 40);
	});
});

test("a custom message (a team message, a job notification) reaches the chat as a note carrying its text", async () => {
	await withExtension(async ({ browser, fake, ctx }) => {
		const noteWith = (m: HubToBrowser): m is Extract<HubToBrowser, { type: "message" }> => m.type === "message" && m.message.role === "note" && m.message.text.startsWith("🔔");
		await fake.fire("message_end", { message: { role: "custom", customType: "team-message", details: { senderName: "Dev Agent 1" }, content: "Run finished, results attached.", display: true } }, ctx);
		const note = await browser.waitFor(noteWith);
		assert.equal(note.message.text, "🔔 team-message · Dev Agent 1");
		assert.equal(note.message.body, "Run finished, results attached.");

		await fake.fire("message_end", { message: { role: "custom", customType: "job", details: { name: "train" }, content: [{ type: "text", text: "exit 0" }], display: true } }, ctx);
		const parts = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "message" }> => noteWith(m) && m.message.text.includes("train"));
		assert.equal(parts.message.body, "exit 0");

		// A hidden custom message is not shown at all.
		await fake.fire("message_end", { message: { role: "custom", customType: "team-message", details: {}, content: "hidden text", display: false } }, ctx);
		await fake.fire("message_end", { message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "after hidden" }] } }, ctx);
		const seen = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "message" }> => m.type === "message" && (m.message.text === "after hidden" || m.message.body === "hidden text"));
		assert.equal(seen.message.text, "after hidden");
	});
});

test("job and watch counts come from the status APIs without polling", async () => {
	await withExtension(async ({ browser, fake, ctx }) => {
		// Answer the bridge's status requests the way pi-background-jobs and pi-watch do.
		fake.events.on("pi-background-jobs:request:v1", (event) => {
			fake.events.emit("pi-background-jobs:response:v1", {
				schema_version: "pi-background-jobs.extension-response.v1",
				request_id: event.request_id,
				operation: "status",
				ok: true,
				result: { tasks: [{ id: "a", name: "x", status: "running" }, { id: "b", name: "y", status: "exited" }] },
			});
		});
		fake.events.on("pi-watch:request:v1", (event) => {
			fake.events.emit("pi-watch:response:v1", {
				schema_version: "pi-watch.extension-response.v1",
				request_id: event.request_id,
				operation: "status",
				ok: true,
				result: { watches: [{ id: "w", name: "w", status: "running" }, { id: "p", name: "p", status: "paused" }] },
			});
		});
		await fake.fire("agent_start", {}, ctx);
		const status = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.jobs === 1 && agentOf(m)?.watches === 1);
		assert.equal(agentOf(status)?.model, "anthropic/sonnet");
		assert.equal(agentOf(status)?.contextPercent, 10);
		assert.deepEqual([agentOf(status)?.contextTokens, agentOf(status)?.contextWindow], [100, 1000]);

		// A foreground `task` call counts its running subagents until it returns.
		await fake.fire("tool_execution_start", { toolCallId: "t1", toolName: "task", args: {} }, ctx);
		await fake.fire("tool_execution_update", { toolCallId: "t1", toolName: "task", partialResult: { details: { progress: [{ id: "s1", agent: "explore", status: "running" }] } } }, ctx);
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.subagents === 1);
		await fake.fire("tool_execution_end", { toolCallId: "t1", toolName: "task", result: { details: { results: [] } } }, ctx);
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.subagents === 0);
	});
});

test("running jobs, watchers and subagents are reported by name, with subagent tokens so far", async () => {
	await withExtension(async ({ browser, fake, ctx }) => {
		fake.events.on("pi-background-jobs:request:v1", (event) => {
			fake.events.emit("pi-background-jobs:response:v1", {
				schema_version: "pi-background-jobs.extension-response.v1",
				request_id: event.request_id,
				operation: "status",
				ok: true,
				result: { tasks: [{ id: "a", name: "  build\n the   docs ", status: "running" }, { id: "b", name: "old", status: "exited" }] },
			});
		});
		fake.events.on("pi-watch:request:v1", (event) => {
			fake.events.emit("pi-watch:response:v1", {
				schema_version: "pi-watch.extension-response.v1",
				request_id: event.request_id,
				operation: "status",
				ok: true,
				result: { watches: [{ id: "w", name: "ci", mode: "poll", every_seconds: 60, status: "running" }, { id: "p", name: "paused one", status: "paused" }] },
			});
		});
		await fake.fire("agent_start", {}, ctx);
		const named = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.jobItems?.length === 1 && agentOf(m)?.watchItems?.length === 1);
		// Only running ones are listed, names are tidied, and a watcher shows its mode and interval but never a command.
		assert.deepEqual(agentOf(named)?.jobItems, [{ name: "build the docs" }]);
		assert.deepEqual(agentOf(named)?.watchItems, [{ name: "ci", detail: "poll every 60s" }]);

		// A `task` call reports each subagent's progress in its tool updates.
		const record = (id: string, agent: string, description: string, status: string, tokens = 0) => ({ id, agent, description, status, tokens });
		const progress = (...records: unknown[]) =>
			fake.fire("tool_execution_update", { toolCallId: "t1", toolName: "task", partialResult: { details: { progress: records } } }, ctx);
		await fake.fire("tool_execution_start", { toolCallId: "t1", toolName: "task", args: {} }, ctx);
		await progress(record("s1", "explore", "  read\n the logs ", "running"), record("s2", "task", "check the schema", "pending"), record("s0", "task", "already done", "completed"));
		const listed = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.subagentItems?.length === 2);
		assert.deepEqual(agentOf(listed)?.subagentItems?.map(({ name, detail, depth, tokens }) => ({ name, detail, depth, tokens })), [
			{ name: "read the logs", detail: "explore", depth: 1, tokens: 0 },
			{ name: "check the schema", detail: "task", depth: 1, tokens: 0 },
		]);

		// Spend so far is pushed (batched) as OMP reports it.
		await progress(record("s1", "explore", "read the logs", "running", 165), record("s2", "task", "check the schema", "running"));
		const spent = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.subagentItems?.[0]?.tokens === 165);
		assert.equal(agentOf(spent)?.subagentItems?.[1]?.tokens, 0);

		// Finishing removes it from the list and the count.
		await progress(record("s1", "explore", "read the logs", "completed", 165), record("s2", "task", "check the schema", "running"));
		const rest = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.subagents === 1);
		assert.deepEqual(agentOf(rest)?.subagentItems?.map((i) => i.name), ["check the schema"]);

		// A background spawn outlives the call and is listed from the session's job snapshot, oldest first.
		ctx.jobs = [
			{ id: "job-1", type: "task", status: "running", agentId: "bg1", intent: "watch the deploy", label: "task", startTime: 500, completionPercent: 40.4 },
			{ id: "job-2", type: "bash", status: "running", label: "sleep 100", startTime: 400 },
		];
		await fake.fire("agent_end", { messages: [] }, ctx);
		const withJob = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.subagentItems?.[0]?.name === "watch the deploy");
		assert.equal(agentOf(withJob)?.subagents, 2, "the running bash job is not a subagent");
		assert.deepEqual(agentOf(withJob)?.subagentItems?.[0], { name: "watch the deploy", detail: "40% done", startedAt: 500, depth: 1 });
		ctx.jobs = [];
		await fake.fire("tool_execution_end", { toolCallId: "t1", toolName: "task", result: { details: { results: [] } } }, ctx);
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.subagents === 0);
	});
});

test("subagent models reach the running summary and the exact tool chip, including after a background tool returns", async () => {
	await withExtension(async ({ browser, fake, ctx, fx }) => {
		const startTool = (toolCallId: string) => fake.fire("tool_execution_start", { toolCallId, toolName: "task", args: { tasks: [{ name: "Check" }] } }, ctx);
		const modelUpdate = (id: string, model: string) => browser.waitFor((m): m is Extract<HubToBrowser, { type: "toolUpdate" }> => m.type === "toolUpdate" && m.tool.callId === id && !!m.tool.subagentModels?.includes(model));
		const record = (id: string, status: string, model?: Record<string, string>) => ({ id, agent: "explore", description: "same description", status, tokens: 0, ...model });
		const update = (toolCallId: string, ...progress: unknown[]) => fake.fire("tool_execution_update", { toolCallId, toolName: "task", partialResult: { details: { progress } } }, ctx);

		// Foreground: the model shows once OMP resolved it, without the thinking suffix, and the call stays running.
		await startTool("fg");
		await update("fg", record("foreground", "pending"));
		await update("fg", record("foreground", "running", { resolvedModel: "local/resolved-beta:high" }));
		const during = await modelUpdate("fg", "local/resolved-beta");
		assert.equal(during.tool.state, "running");
		await browser.waitFor((m) => agentsMsg(m) && agentOf(m)?.subagentItems?.[0]?.model === "local/resolved-beta");
		await fake.fire("tool_execution_end", { toolCallId: "fg", toolName: "task", result: { details: { results: [record("foreground", "completed", { resolvedModel: "local/resolved-beta" })] } } }, ctx);
		const ended = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "toolUpdate" }> => m.type === "toolUpdate" && m.tool.callId === "fg" && m.tool.state === "ok");
		assert.deepEqual(ended.tool.subagentModels, ["local/resolved-beta"], "ending the call keeps the model on the chip");

		// Background: the spawn returns at once; the job keeps the model its progress reported (identity wins over the alias).
		await startTool("bg");
		await update("bg", record("background", "running", { resolvedModel: "alias", resolvedModelIdentity: "local/resolved-alpha" }));
		await modelUpdate("bg", "local/resolved-alpha");
		await fake.fire("tool_execution_end", { toolCallId: "bg", toolName: "task", result: { details: { results: [] } } }, ctx);
		ctx.jobs = [{ id: "job-1", type: "task", status: "running", agentId: "background", intent: "background check", label: "task", startTime: 1 }];
		await fake.fire("agent_end", { messages: [] }, ctx);
		const running = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.subagentItems?.[0]?.name === "background check");
		assert.equal(agentOf(running)?.subagents, 1);
		assert.equal(agentOf(running)?.subagentItems?.[0]?.model, "local/resolved-alpha");

		await fx.hub.idle();
		const { messages: history } = await fx.hub.store.tail(KEY, 100);
		assert.deepEqual(history.find((m) => m.tool?.callId === "bg")?.tool?.subagentModels, ["local/resolved-alpha"]);
		assert.deepEqual(history.find((m) => m.tool?.callId === "fg")?.tool?.subagentModels, ["local/resolved-beta"]);
	});
});

test("the worklist refreshes only its session on change, keeps its last answer, and resyncs on reconnect", async () => {
	await withExtension(async ({ fx, browser, fake, ctx }) => {
		let snapshot: unknown = { open: 1, items: [{ id: "1", subject: "first", state: "pending" }] };
		const requested: string[] = [];
		fake.events.on("pi-worklist:request:v1", ({ sessionId, respond }) => {
			requested.push(sessionId);
			if (sessionId === KEY && snapshot !== undefined) respond(snapshot);
		});
		fake.events.emit("pi-worklist:changed:v1", { sessionId: KEY2 });
		assert.deepEqual(requested, [], "a change for another session is ignored");
		const shown = browser.next((m) => agentsMsg(m) && agentOf(m)?.taskItems?.[0]?.subject === "first" && agentOf(m)?.connected === true);
		fake.events.emit("pi-worklist:changed:v1", { sessionId: KEY });
		assert.deepEqual(requested, [KEY], "the bridge requests only its own session's list");
		const first = await shown;
		assert.ok(agentsMsg(first));
		assert.equal(agentOf(first)?.tasks, 1);

		const empty = browser.next((m) => agentsMsg(m) && agentOf(m)?.tasks === 0 && agentOf(m)?.connected === true);
		snapshot = { open: 0, items: [] };
		fake.events.emit("pi-worklist:changed:v1", { sessionId: KEY });
		const cleared = await empty;
		assert.ok(agentsMsg(cleared));
		assert.equal(agentOf(cleared)?.tasks, 0);
		assert.equal(agentOf(cleared)?.taskItems, undefined, "an empty worklist clears the rows");

		// A request nobody answers (the worklist not ready) keeps what was shown.
		snapshot = undefined;
		fake.events.emit("pi-worklist:changed:v1", { sessionId: KEY });
		fake.pi.setThinkingLevel("high");
		const checkpoint = browser.next((m) => agentsMsg(m) && agentOf(m)?.thinking === "high");
		await fake.fire("turn_start", {}, ctx);
		const stillEmpty = await checkpoint;
		assert.ok(agentsMsg(stillEmpty));
		assert.equal(agentOf(stillEmpty)?.tasksDone, 0);

		const task = { id: "345", subject: "Review patch", state: "in_progress", blockedBy: ["99"] };
		snapshot = { open: 1, items: [task] };
		const updated = browser.next((m) => agentsMsg(m) && agentOf(m)?.tasks === 1, "idle worklist change");
		fake.events.emit("pi-worklist:changed:v1", { sessionId: KEY });
		const open = await updated;
		assert.ok(agentsMsg(open));
		assert.deepEqual(agentOf(open)?.taskItems, [task]);

		const cookie = (await login(fx)).cookie!;
		for (const description of ["Initial details", "Edited without changing the row"]) {
			snapshot = { open: 1, items: [task], details: [{ id: task.id, createdAt: "2026-12-18T10:00:00.000Z", description }] };
			const changed = browser.next((m) => agentsMsg(m) && agentOf(m)?.taskItems?.[0]?.detailsAvailable === true);
			fake.events.emit("pi-worklist:changed:v1", { sessionId: KEY });
			assert.doesNotMatch(JSON.stringify(await changed), /Initial details|Edited without changing the row/);
			const response = await fetch(`${fx.base}/api/task-details?agent=${KEY}&task=${task.id}`, { headers: { Cookie: cookie } });
			assert.equal(response.status, 200);
			assert.equal((await response.json() as { description: string }).description, description);
		}

		// No preview change when a hidden task gains a blocker. Counts still travel to the browser.
		const items = Array.from({ length: 20 }, (_, i) => ({ id: String(i + 1), subject: "Task", state: "pending" }));
		for (const blocked of [0, 1]) {
			const breakdown = { inProgress: 0, pending: 21 - blocked, blocked };
			snapshot = { open: 21, breakdown, items };
			const changed = browser.next((m) => agentsMsg(m) && agentOf(m)?.taskBreakdown?.blocked === blocked, "full counts changed");
			fake.events.emit("pi-worklist:changed:v1", { sessionId: KEY });
			const current = await changed;
			assert.ok(agentsMsg(current));
			assert.deepEqual(agentOf(current)?.taskBreakdown, breakdown);
			assert.deepEqual(agentOf(current)?.taskItems, items);
		}

		// No notification for this change: even the new hub's first connected snapshot must be fresh.
		snapshot = { open: 0, items: [] };
		const restarted = await fx.restart();
		try {
			const nextBrowser = await openBrowser(restarted, (await login(restarted)).cookie!);
			try {
				const connected = await nextBrowser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.connected === true);
				assert.deepEqual([agentOf(connected)?.tasks, agentOf(connected)?.tasksDone, agentOf(connected)?.taskItems], [0, 0, undefined]);
				assert.equal(agentOf(connected)?.taskBreakdown, null);
			} finally {
				nextBrowser.close();
			}
		} finally {
			await restarted.cleanup();
		}
	});
});

test("compaction shows as working with a note at the start and the end, whoever started it", async () => {
	await withExtension(async ({ browser, fake, ctx }) => {
		const note = (pattern: RegExp) => (m: HubToBrowser): m is Extract<HubToBrowser, { type: "message" }> =>
			m.type === "message" && m.message.role === "note" && pattern.test(m.message.text);
		const stateIs = (state: string, activity?: string) => (m: HubToBrowser): m is Extract<HubToBrowser, { type: "agents" }> =>
			agentsMsg(m) && agentOf(m)?.state === state && agentOf(m)?.activity === activity;

		// Automatic compaction while no turn is running: the agent must not look idle.
		await fake.fire("auto_compaction_start", { reason: "threshold", action: "context-full" }, ctx);
		await fake.fire("session_before_compact", {}, ctx);
		await browser.waitFor(note(/Compacting the conversation \(the context is nearly full\)/));
		await browser.waitFor(stateIs("busy", "compacting context…"));
		await fake.fire("session_compact", { compactionEntry: { tokensBefore: 182000 } }, ctx);
		await browser.waitFor(note(/Conversation compacted \(it was 182k tokens\)/));
		await browser.waitFor(stateIs("idle"));
		await fake.fire("auto_compaction_end", { action: "context-full", aborted: false, willRetry: false }, ctx);

		// A failure and a cancellation both end the working state and say why.
		await fake.fire("auto_compaction_start", { reason: "overflow", action: "context-full" }, ctx);
		await fake.fire("session_before_compact", {}, ctx);
		await browser.waitFor(note(/overflowed/));
		await fake.fire("auto_compaction_end", { action: "context-full", aborted: false, willRetry: true, errorMessage: "Compaction failed: provider error" }, ctx);
		await browser.waitFor(note(/Compaction failed: provider error/));
		await browser.waitFor(stateIs("idle"));
		await fake.fire("auto_compaction_start", { reason: "threshold", action: "context-full" }, ctx);
		await fake.fire("session_before_compact", {}, ctx);
		await fake.fire("auto_compaction_end", { action: "context-full", aborted: true, willRetry: false }, ctx);
		await browser.waitFor(note(/Compaction cancelled/));
		await browser.waitFor(stateIs("idle"));

		// A terminal /compact has no automatic start: it is announced as manual and ends with the next run at the latest.
		await fake.fire("session_before_compact", {}, ctx);
		await browser.waitFor(note(/Compacting the conversation \(requested manually\)/));
		await browser.waitFor(stateIs("busy", "compacting context…"));
		await fake.fire("agent_start", {}, ctx);
		await browser.waitFor((m) => agentsMsg(m) && agentOf(m)?.activity !== "compacting context…");

		// The handlers never return a value, which would cancel or replace another extension's compaction.
		assert.deepEqual(await fake.results("session_before_compact", {}, ctx), [undefined]);
		assert.deepEqual(await fake.results("session_compact", { compactionEntry: {} }, ctx), [undefined]);
		assert.deepEqual(await fake.results("auto_compaction_end", { aborted: true }, ctx), [undefined]);
	});
});

test("/compact starts compaction with optional instructions, refuses while working, and announces once", async () => {
	const compactCalls: Array<string | undefined> = [];
	await withExtension(async ({ browser, fake, ctx }) => {
		let called: (() => void) | undefined;
		let outcome: Promise<void> = Promise.resolve();
		ctx.compact = async (options?: { customInstructions?: string }) => {
			compactCalls.push(options?.customInstructions);
			called?.();
			return outcome;
		};
		const note = (pattern: RegExp) => (m: HubToBrowser): m is Extract<HubToBrowser, { type: "message" }> =>
			m.type === "message" && m.message.role === "note" && pattern.test(m.message.text);

		browser.send({ type: "send", agentKey: KEY, text: "/compact keep the schema decisions" });
		await browser.waitFor(note(/Compacting the conversation…/));
		assert.deepEqual(compactCalls, ["keep the schema decisions"]);
		// OMP's start event follows; the command already announced it, so no second note.
		await fake.fire("session_before_compact", {}, ctx);
		await fake.fire("session_compact", { compactionEntry: { tokensBefore: 50000 } }, ctx);
		await browser.waitFor(note(/Conversation compacted/));
		assert.equal(browser.messages.filter((m) => m.type === "message" && m.message.role === "note" && /Compacting/.test(m.message.text)).length, 1);

		// While a turn runs, compaction would interrupt it, so the command refuses.
		await fake.fire("agent_start", {}, ctx);
		browser.send({ type: "send", agentKey: KEY, text: "/compact" });
		await browser.waitFor(note(/The agent is busy.*`\/stop`/));
		assert.equal(compactCalls.length, 1);
		await fake.fire("agent_end", { messages: [] }, ctx);

		// A compaction OMP refuses or that fails is reported in the chat.
		outcome = Promise.reject(new Error("Compaction already in progress"));
		outcome.catch(() => undefined);
		browser.send({ type: "send", agentKey: KEY, text: "/compact" });
		await browser.waitFor(note(/Compaction already in progress/));
		outcome = Promise.resolve();

		// Without instructions, none are passed.
		const second = new Promise<void>((resolve) => (called = resolve));
		browser.send({ type: "send", agentKey: KEY, text: "/compact" });
		await second;
		assert.deepEqual(compactCalls, ["keep the schema decisions", undefined, undefined]);
		assert.equal(fake.sent.length, 0, "the command never reaches the model");
	});
});

/** Stands in for pi-compact-at: answers status and set over the event bus like the real extension. */
function fakeCompactAt(fake: { events: { on: (n: string, h: (e: any) => void) => unknown; emit: (n: string, e: any) => void } }, state: { limit: number | null; ready: boolean; readyAtAsk?: number; source?: "session" | "default" }) {
	let asks = 0;
	fake.events.on("pi-compact-at:request:v1", (event) => {
		if (++asks >= (state.readyAtAsk ?? Infinity)) state.ready = true;
		if (!state.ready) return; // the real one does not answer before its session has started
		const reply = (body: Record<string, unknown>) =>
			fake.events.emit("pi-compact-at:response:v1", { schema_version: "pi-compact-at.extension-response.v1", request_id: event.request_id, operation: event.operation, ...body });
		const source = state.limit === null ? "none" : (state.source ?? "session");
		let message = `fake status: ${state.limit}`; // the extension words the answers; the console shows them as they are
		if (event.operation === "set") {
			const wanted = String(event.text).toLowerCase();
			const limit = wanted === "off" ? null : /^\d+k$/.test(wanted) ? Number.parseInt(wanted, 10) * 1000 : undefined;
			if (limit === undefined || (limit !== null && limit < 50_000)) return reply({ ok: false, error: "The limit must be at least 50k tokens, or compaction would repeat every run." });
			state.limit = limit;
			state.source = "session";
			fake.events.emit("pi-compact-at:changed:v1", { limit, source: limit === null ? "none" : "session" });
			message = `fake set: ${limit}`;
		}
		reply({ ok: true, message, result: { limit: state.limit, source: state.limit === null ? "none" : source, min: 50_000 } });
	});
}

const limitOf = (m: HubToBrowser) => (agentsMsg(m) ? agentOf(m)?.compactAt : "no agents message");

test("the compaction limit of pi-compact-at is reported when that extension is loaded, kept current, and absent when it is not", async () => {
	const saved = STARTUP_COUNT_RETRY_MS.splice(0, STARTUP_COUNT_RETRY_MS.length, ...Array(12).fill(20));
	try {
		await withExtension(async ({ browser, fake, ctx }) => {
			// Silent for the first three questions (the start and two retries), as before its session has started.
			const state = { limit: 250_000 as number | null, ready: false, readyAtAsk: 4 };
			fakeCompactAt(fake, state);
			// Jobs and watches are ready at once; the retries must go on until pi-compact-at is too
			// (they would otherwise stop after two answers from those).
			for (const [request, response, schema, key] of [
				["pi-background-jobs:request:v1", "pi-background-jobs:response:v1", "pi-background-jobs.extension-response.v1", "tasks"],
				["pi-watch:request:v1", "pi-watch:response:v1", "pi-watch.extension-response.v1", "watches"],
			] as const)
				fake.events.on(request, (event) => fake.events.emit(response, { schema_version: schema, request_id: event.request_id, operation: "status", ok: true, result: { [key]: [] } }));
			await fake.fire("agent_start", {}, ctx);
			assert.equal(agentOf(await browser.waitFor(agentsMsg, "current"))?.compactAt, undefined, "asked and not answered yet: nothing is claimed");
			await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => limitOf(m) === 250_000, "found by the startup retries");

			// Set from the terminal (not the console): the extension announces it.
			state.limit = 300_000;
			fake.events.emit("pi-compact-at:changed:v1", { limit: 300_000 });
			await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => limitOf(m) === 300_000, "announced change");
			fake.events.emit("pi-compact-at:changed:v1", { limit: null });
			await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.compactAt === null, "removed: available, none set");
			fake.events.emit("pi-compact-at:changed:v1", { limit: -5 });
			fake.events.emit("pi-compact-at:changed:v1", { limit: "soon" });
			fake.events.emit("pi-compact-at:changed:v1", { limit: 1e300 });
			fake.events.emit("pi-compact-at:changed:v1", { limit: 400_000 });
			const after = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => limitOf(m) === 400_000, "junk is ignored");
			assert.equal(agentOf(after)?.compactAt, 400_000);
		});
	} finally {
		STARTUP_COUNT_RETRY_MS.splice(0, STARTUP_COUNT_RETRY_MS.length, ...saved);
	}
});

test("without pi-compact-at there is no limit in the status, and /compact-at says it is not loaded", async () => {
	await withExtension(async ({ browser, fake, ctx }) => {
		await fake.fire("agent_start", {}, ctx);
		const status = await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.model === "anthropic/sonnet");
		assert.equal("compactAt" in (agentOf(status) ?? {}), false);
		browser.send({ type: "send", agentKey: KEY, text: "/compact-at 250k" });
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "message" }> => m.type === "message" && m.message.role === "note" && /pi-compact-at extension is not loaded/.test(m.message.text));
		assert.equal(fake.sent.length, 0, "the command never reaches the model");
	});
});

test("/compact-at passes what is typed to the extension and shows its answer as worded, or why a value was refused", async () => {
	await withExtension(async ({ browser, fake, ctx }) => {
		const state = { limit: null as number | null, ready: true };
		fakeCompactAt(fake, state);
		await fake.fire("agent_start", {}, ctx);
		const noteIs = (pattern: RegExp) => (m: HubToBrowser): m is Extract<HubToBrowser, { type: "message" }> => m.type === "message" && m.message.role === "note" && pattern.test(m.message.text);
		const run = async (text: string, pattern: RegExp) => {
			const seen = browser.waitFor(noteIs(pattern), text);
			browser.send({ type: "send", agentKey: KEY, text });
			await seen;
		};
		await run("/compact-at", /^fake status: null$/);
		await run("/compact-at 250k", /^fake set: 250000$/);
		assert.equal(state.limit, 250_000);
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => limitOf(m) === 250_000, "the status follows");
		await run("/compact-at", /^fake status: 250000$/);
		await run("/compact-at 1k", /^❌ The limit must be at least 50k/);
		assert.equal(state.limit, 250_000, "a refused value changes nothing");
		await run("/compact-at off", /^fake set: null$/);
		assert.equal(state.limit, null);
		assert.equal(fake.sent.length, 0, "no command reaches the model");
	});
});

test("the limit's origin is reported: the default from the config file, or the session's own", async () => {
	await withExtension(async ({ browser, fake, ctx }) => {
		const state = { limit: 250_000 as number | null, ready: true, source: "default" as "session" | "default" };
		fakeCompactAt(fake, state);
		await fake.fire("agent_start", {}, ctx);
		const mine = (m: HubToBrowser): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.compactAt === 250_000 && agentOf(m)?.compactAtDefault === true;
		await browser.waitFor(mine, "the default is marked as such");

		// The session takes its own limit (same number): the mark goes, though the number does not change.
		fake.events.emit("pi-compact-at:changed:v1", { limit: 250_000, source: "session" });
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.compactAt === 250_000 && agentOf(m)?.compactAtDefault === undefined, "own limit, no mark");
		fake.events.emit("pi-compact-at:changed:v1", { limit: 300_000, source: "default" });
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.compactAt === 300_000 && agentOf(m)?.compactAtDefault === true, "default again");
		fake.events.emit("pi-compact-at:changed:v1", { limit: null, source: "none" });
		await browser.waitFor((m): m is Extract<HubToBrowser, { type: "agents" }> => agentsMsg(m) && agentOf(m)?.compactAt === null && agentOf(m)?.compactAtDefault === undefined, "no limit: nothing to mark");
	});
});

test("a compaction caused by the limit says so, once; a manual one from the terminal says it was requested", async () => {
	await withExtension(async ({ browser, fake, ctx }) => {
		const noteIs = (pattern: RegExp) => (m: HubToBrowser): m is Extract<HubToBrowser, { type: "message" }> => m.type === "message" && m.message.role === "note" && pattern.test(m.message.text);
		fake.events.emit("pi-compact-at:triggered:v1", { limit: 250_000, tokens: 262_144 });
		await fake.fire("session_before_compact", { reason: "manual" }, ctx);
		await browser.waitFor(noteIs(/Compacting the conversation \(the context reached your 250k limit, at 262k\)…/));
		await fake.fire("session_compact", { reason: "manual", compactionEntry: { tokensBefore: 262144 } }, ctx);
		await browser.waitFor(noteIs(/Conversation compacted/));

		// The notice was used up: a later compaction is not blamed on the limit.
		await fake.fire("session_before_compact", { reason: "manual" }, ctx);
		await browser.waitFor(noteIs(/Compacting the conversation \(requested manually\)…/));
		await fake.fire("session_compact", { reason: "manual", compactionEntry: { tokensBefore: 1000 } }, ctx);
		await browser.waitFor(noteIs(/Conversation compacted/));
	});
});

export type { AgentStatus };
