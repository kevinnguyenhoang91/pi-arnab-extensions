import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

import watchExtension from "../src/index.ts";

const SESSION = "session-lifecycle-session";

async function waitFor(predicate: () => boolean | Promise<boolean>, what: string): Promise<void> {
	const deadline = Date.now() + 3_000;
	while (!(await predicate())) {
		if (Date.now() >= deadline) throw new Error(`timed out waiting for ${what}`);
		await delay(10);
	}
}

function createHarness() {
	const handlers = new Map<string, (event: any, ctx: any) => Promise<void>>();
	const tools = new Map<string, any>();
	const busHandlers = new Map<string, Set<(event: any) => void>>();
	let currentSession = SESSION;
	const nativeMessages: Array<Record<string, unknown>> = [];
	const pi = {
		events: {
			on(name: string, handler: (event: any) => void) {
				const existing = busHandlers.get(name) ?? new Set();
				existing.add(handler);
				busHandlers.set(name, existing);
				return () => existing.delete(handler);
			},
		},
		on(name: string, handler: (event: any, ctx: any) => Promise<void>) {
			handlers.set(name, handler);
		},
		registerMessageRenderer() {},
		registerTool(definition: any) {
			tools.set(definition.name, { ...definition, sourceInfo: { extensionPath: "pi-watch" } });
		},
		getAllTools() {
			return [...tools.values()];
		},
		sendMessage(message: Record<string, unknown>) {
			nativeMessages.push(message);
		},
	};
	watchExtension(pi as any);

	const ctx = {
		cwd: "/test-project",
		hasUI: false,
		ui: { notify() {}, setStatus() {} },
		sessionManager: { getSessionId: () => currentSession },
	};
	return {
		nativeMessages,
		async start() {
			await handlers.get("session_start")!({}, ctx);
		},
		async switchTo(id: string, event: "session_switch" | "session_branch" = "session_switch") {
			currentSession = id;
			await handlers.get(event)!({ reason: event === "session_branch" ? "fork" : "resume" }, ctx);
		},
		async shutdown() {
			await handlers.get("session_shutdown")!({}, ctx);
		},
		async call(name: string, params: Record<string, unknown>) {
			return tools.get(name).execute(`call-${name}`, params, undefined, undefined, ctx);
		},
	};
}

test("switching sessions stops and restores watches by session id; same id keeps them running", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pi-watch-session-"));
	const marker = join(root, "script-pids");
	const previousRoot = process.env.PI_WATCH_DIR;
	const previousLogRoot = process.env.PI_WATCH_LOG_DIR;
	process.env.PI_WATCH_DIR = root;
	process.env.PI_WATCH_LOG_DIR = join(root, "logs");
	const harnesses: Array<ReturnType<typeof createHarness>> = [];
	t.after(async () => {
		for (const harness of harnesses) await harness.shutdown().catch(() => undefined);
		if (previousRoot === undefined) delete process.env.PI_WATCH_DIR;
		else process.env.PI_WATCH_DIR = previousRoot;
		if (previousLogRoot === undefined) delete process.env.PI_WATCH_LOG_DIR;
		else process.env.PI_WATCH_LOG_DIR = previousLogRoot;
		await rm(root, { recursive: true, force: true });
	});
	const runs = async () => (await readFile(marker, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).length;

	const first = createHarness();
	harnesses.push(first);
	await first.start();
	const created = await first.call("watch_create_stream", {
		name: "continuity",
		run: `echo $$ >> ${marker}; while true; do sleep 1; done`,
	});
	assert.deepEqual(created.content, [{ type: "text", text: "Watch created." }]);
	const listed = (await first.call("watch_list", {})).details;
	assert.equal(listed.watch_root, undefined);
	assert.deepEqual(Object.keys(listed.watches[0]).sort(), [
		"broken",
		"event_count",
		"every_seconds",
		"last_fired_at",
		"mode",
		"name",
		"next_run_at",
		"status",
	].sort());
	const inspect = async (harness: ReturnType<typeof createHarness>) =>
		(await harness.call("watch_inspect", { name: "continuity" })).details;
	await waitFor(async () => (await inspect(first)).state.pid !== null, "initial stream PID");
	const originalPid = (await inspect(first)).state.pid as number;

	await first.switchTo(SESSION);
	assert.equal((await inspect(first)).state.pid, originalPid, "same-id switch kept the child process");
	assert.equal(await runs(), 1, "same-id switch did not rerun the command");

	await first.switchTo("other-session", "session_branch");
	assert.deepEqual((await first.call("watch_list", {})).details.watches, [], "other session does not see the watch");

	await first.switchTo(SESSION);
	await waitFor(async () => {
		const state = (await inspect(first)).state;
		return state.pid !== null && state.pid !== originalPid && (await runs()) === 2;
	}, "switch-back replacement PID");
	const restartedPid = (await inspect(first)).state.pid as number;

	await first.shutdown();
	const second = createHarness();
	harnesses.push(second);
	await second.start();
	await waitFor(async () => {
		const state = (await inspect(second)).state;
		return state.pid !== null && state.pid !== restartedPid && (await runs()) === 3;
	}, "restart replacement PID");

	const paused = await second.call("watch_pause", { name: "continuity" });
	assert.deepEqual(paused.content, [{ type: "text", text: "Watch paused." }]);
	const resumed = await second.call("watch_resume", { name: "continuity" });
	assert.deepEqual(resumed.content, [{ type: "text", text: "Watch resumed." }]);
	const removed = await second.call("watch_remove", { name: "continuity" });
	assert.deepEqual(removed.content, [{ type: "text", text: "Watch removed." }]);
});

test("watch_export returns only export metadata and survives watch removal", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pi-watch-export-tool-"));
	const previousRoot = process.env.PI_WATCH_DIR;
	const previousLogRoot = process.env.PI_WATCH_LOG_DIR;
	process.env.PI_WATCH_DIR = root;
	process.env.PI_WATCH_LOG_DIR = join(root, "logs");
	const harness = createHarness();
	t.after(async () => {
		await harness.shutdown().catch(() => undefined);
		if (previousRoot === undefined) delete process.env.PI_WATCH_DIR;
		else process.env.PI_WATCH_DIR = previousRoot;
		if (previousLogRoot === undefined) delete process.env.PI_WATCH_LOG_DIR;
		else process.env.PI_WATCH_LOG_DIR = previousLogRoot;
		await rm(root, { recursive: true, force: true });
	});
	await harness.start();
	await harness.call("watch_create_stream", {
		name: "export-tool",
		run: "for i in $(seq 1 75); do echo line-$i; done; exit 0",
	});
	await waitFor(async () => {
		const inspected = await harness.call("watch_inspect", { name: "export-tool" });
		return inspected.details.state.status === "stopped";
	}, "export-tool completion");
	const tail = await harness.call("watch_tail", { name: "export-tool", lines: 2 });
	assert.equal(tail.details.path, undefined);
	assert.doesNotMatch(JSON.stringify(tail), /\.log|pi-watch-export-tool-/);
	const destination = join(root, "permanent", "watch.log");
	const exported = await harness.call("watch_export", { name: "export-tool", path: destination });
	assert.deepEqual(Object.keys(exported.details), ["bytes_written"]);
	const saved = await readFile(destination, "utf8");
	assert.equal(exported.details.bytes_written, Buffer.byteLength(saved));
	assert.match(saved, /\[stdout\]: line-75/);
	assert.equal(saved.split("\n").filter((line) => line.startsWith("[stdout]: line-")).length, 75);
	await harness.call("watch_remove", { name: "export-tool" });
	assert.match(await readFile(destination, "utf8"), /\[stdout\]: line-75/);
});
