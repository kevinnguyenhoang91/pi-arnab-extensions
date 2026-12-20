import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

import backgroundJobsExtension from "../src/index.ts";
import type { JobTask } from "../src/types.ts";

const SESSION = "background-job-session";
// Footer color assertions need ANSI output regardless of the caller's terminal settings.
delete process.env.NO_COLOR;

function internalOutputPath(root: string, session: string, id: string): string {
	return join(root, "output", session, `${id}.output`);
}

async function waitFor(predicate: () => boolean, what: string): Promise<void> {
	const deadline = Date.now() + 3_000;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error(`timed out waiting for ${what}`);
		await delay(10);
	}
}

function createHarness(extension: typeof backgroundJobsExtension) {
	const handlers = new Map<string, (event: any, ctx: any) => Promise<void>>();
	const tools = new Map<string, any>();
	const commands = new Map<string, any>();
	const busHandlers = new Map<string, Set<(event: any) => void>>();
	const notifications: any[] = [];
	const statuses: Array<string | undefined> = [];
	const pi = {
		events: {
			on(name: string, handler: (event: any) => void) {
				const existing = busHandlers.get(name) ?? new Set();
				existing.add(handler);
				busHandlers.set(name, existing);
				return () => existing.delete(handler);
			},
			emit() {},
		},
		on(name: string, handler: (event: any, ctx: any) => Promise<void>) {
			handlers.set(name, handler);
		},
		registerMessageRenderer() {},
		registerCommand(name: string, definition: any) { commands.set(name, definition); },
		registerTool(definition: any) {
			tools.set(definition.name, { ...definition, sourceInfo: { extensionPath: "pi-background-jobs" } });
		},
		getAllTools() { return [...tools.values()]; },
		sendMessage(message: unknown) { notifications.push(message); },
	};
	extension(pi as any);
	let currentSession = SESSION;
	const ctx = {
		cwd: "/tmp",
		hasUI: true,
		ui: {
			notify() {},
			setStatus(_key: string, text: string | undefined) { statuses.push(text); },
		},
		sessionManager: { getSessionId: () => currentSession },
	};
	return {
		notifications,
		statuses,
		busHandlers,
		async start() { await handlers.get("session_start")!({}, ctx); },
		async switchTo(session: string, event: "session_switch" | "session_branch" = "session_switch") {
			currentSession = session;
			await handlers.get(event)!({ reason: event === "session_switch" ? "resume" : "fork" }, ctx);
		},
		async shutdown() { await handlers.get("session_shutdown")!({}, ctx); },
		async call(name: string, params: Record<string, unknown>) {
			return tools.get(name).execute(`call-${name}`, params, undefined, undefined, ctx);
		},
		async command(args = "") { await commands.get("bg-jobs").handler(args, ctx); },
	};
}

test("same-session switch keeps jobs running; switching sessions stops them and restart retains only history", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pi-background-jobs-session-"));
	const marker = join(root, "pids");
	const previousRoot = process.env.PI_JOBS_DIR;
	const previousOutputRoot = process.env.PI_JOBS_OUTPUT_DIR;
	process.env.PI_JOBS_DIR = root;
	process.env.PI_JOBS_OUTPUT_DIR = join(root, "output");
	const harnesses: Array<ReturnType<typeof createHarness>> = [];
	t.after(async () => {
		for (const harness of harnesses) await harness.shutdown().catch(() => undefined);
		if (previousRoot === undefined) delete process.env.PI_JOBS_DIR;
		else process.env.PI_JOBS_DIR = previousRoot;
		if (previousOutputRoot === undefined) delete process.env.PI_JOBS_OUTPUT_DIR;
		else process.env.PI_JOBS_OUTPUT_DIR = previousOutputRoot;
		await rm(root, { recursive: true, force: true });
	});

	const first = createHarness(backgroundJobsExtension);
	harnesses.push(first);
	await first.start();
	const startedResult = await first.call("job_run", {
		name: "Session continuity",
		command: `echo $$ >> ${marker}; sleep 0.4; echo finished`,
	});
	assert.deepEqual(Object.keys(startedResult.details), ["id"]);
	const started = (await first.call("job_status", { taskId: startedResult.details.id })).details.tasks[0] as JobTask;
	assert.equal(started.command, undefined);
	assert.equal(started.session_id, undefined);
	assert.equal(started.output_path, undefined);
	const startedOutput = internalOutputPath(root, SESSION, started.id);
	const originalPid = started.pid;
	assert.ok(originalPid);
	assert.match(first.statuses.at(-1) ?? "", /1 job running/);
	assert.match(first.statuses.at(-1) ?? "", /48;2;183;223;255/);

	await first.switchTo(SESSION);
	const kept = (await first.call("job_status", { taskId: started.id })).details.tasks[0] as JobTask;
	assert.equal(kept.pid, originalPid, "same-session switch kept the exact child PID");
	await waitFor(() => first.notifications.length === 1, "terminal notification after same-session switch");
	assert.equal(first.notifications[0].customType, "background-job-finished");
	assert.equal(first.notifications[0].details.status, "completed");
	assert.equal(first.notifications[0].details.outputPath, undefined);
	assert.match(first.statuses.at(-1) ?? "", /1 finished/);
	assert.doesNotMatch(first.statuses.at(-1) ?? "", /\x1b\[/, "finished-only footer has no ANSI background");
	assert.match(await readFile(startedOutput, "utf8"), /finished\n/);
	await first.command();
	assert.equal(first.statuses.at(-1), undefined, "/bg-jobs clears unseen terminal footer state");

	const running = await first.call("job_run", { name: "Long", command: "sleep 30" });
	await first.switchTo("other-session", "session_branch");
	assert.equal(first.notifications.length, 1, "stopping the old session's jobs sends no notification");
	await assert.rejects(() => first.call("job_status", { taskId: running.details.id }), /job not found/);
	assert.deepEqual((await first.call("job_status", {})).details.tasks, []);

	await first.switchTo(SESSION);
	const stopped = (await first.call("job_status", { taskId: running.details.id })).details.tasks[0] as JobTask;
	assert.equal(stopped.status, "killed");
	assert.equal(stopped.pid, null);
	await first.shutdown();

	const second = createHarness(backgroundJobsExtension);
	harnesses.push(second);
	await second.start();
	const historical = (await second.call("job_status", { taskId: started.id })).details.tasks[0] as JobTask;
	assert.equal(historical.status, "completed");
	assert.equal(historical.pid, null);
	assert.equal(second.notifications.length, 0);
	assert.equal((await readFile(marker, "utf8")).trim().split("\n").length, 1, "restart did not relaunch history");
	await second.command("clear");
	await assert.rejects(() => second.call("job_status", { taskId: started.id }), /job not found/);
	await assert.rejects(() => readFile(startedOutput), /ENOENT/);
});

test("tool surface hides internal paths and job_export exceeds the inspection cap", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pi-background-jobs-export-"));
	const previousRoot = process.env.PI_JOBS_DIR;
	const previousOutputRoot = process.env.PI_JOBS_OUTPUT_DIR;
	process.env.PI_JOBS_DIR = root;
	process.env.PI_JOBS_OUTPUT_DIR = join(root, "output");
	const harness = createHarness(backgroundJobsExtension);
	t.after(async () => {
		await harness.shutdown().catch(() => undefined);
		if (previousRoot === undefined) delete process.env.PI_JOBS_DIR;
		else process.env.PI_JOBS_DIR = previousRoot;
		if (previousOutputRoot === undefined) delete process.env.PI_JOBS_OUTPUT_DIR;
		else process.env.PI_JOBS_OUTPUT_DIR = previousOutputRoot;
		await rm(root, { recursive: true, force: true });
	});
	await harness.start();
	const started = await harness.call("job_run", {
		name: "Export",
		command: "printf '%060000d' 0",
	});
	assert.deepEqual(Object.keys(started.details), ["id"]);
	await waitFor(() => harness.notifications.length === 1, "export job completion");
	const status = await harness.call("job_status", { taskId: started.details.id });
	assert.equal(status.details.tasks[0].output_path, undefined);
	const logs = await harness.call("job_logs", { taskId: started.details.id, maxBytes: 10 });
	assert.equal(logs.details.path, undefined);
	assert.equal(logs.details.task, undefined);
	assert.equal(logs.details.bytesRead, 10);
	assert.doesNotMatch(logs.content[0].text, /\.output|pi-background-jobs-export-/);
	assert.doesNotMatch(harness.notifications[0].content, /\.output/);
	assert.equal(harness.notifications[0].details.outputPath, undefined);

	const destination = join(root, "permanent", "saved.log");
	const exported = await harness.call("job_export", { taskId: started.details.id, path: destination });
	assert.deepEqual(exported.details, { bytes_written: 60_000 });
	assert.equal((await readFile(destination, "utf8")).length, 60_000);
	await harness.call("job_clear", { taskId: started.details.id });
	assert.equal((await readFile(destination, "utf8")).length, 60_000);
});

test("job_clear validates input and deletes only finished jobs", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pi-background-jobs-clear-"));
	const previousRoot = process.env.PI_JOBS_DIR;
	const previousOutputRoot = process.env.PI_JOBS_OUTPUT_DIR;
	process.env.PI_JOBS_DIR = root;
	process.env.PI_JOBS_OUTPUT_DIR = join(root, "output");
	const harness = createHarness(backgroundJobsExtension);
	t.after(async () => {
		await harness.shutdown().catch(() => undefined);
		if (previousRoot === undefined) delete process.env.PI_JOBS_DIR;
		else process.env.PI_JOBS_DIR = previousRoot;
		if (previousOutputRoot === undefined) delete process.env.PI_JOBS_OUTPUT_DIR;
		else process.env.PI_JOBS_OUTPUT_DIR = previousOutputRoot;
		await rm(root, { recursive: true, force: true });
	});
	await harness.start();
	const running = (await harness.call("job_run", {
		name: "Running",
		command: "sleep 60",
	})).details as { id: string };
	const completed = (await harness.call("job_run", {
		name: "Completed",
		command: "printf completed",
	})).details as { id: string };
	const failed = (await harness.call("job_run", {
		name: "Failed",
		command: "exit 7",
	})).details as { id: string };
	await waitFor(() => harness.notifications.length === 2, "two terminal jobs");

	await assert.rejects(() => harness.call("job_clear", {}), /exactly one/);
	await assert.rejects(() => harness.call("job_clear", { allFinished: false }), /must be true/);
	await assert.rejects(
		() => harness.call("job_clear", { taskId: completed.id, allFinished: true }),
		/exactly one/,
	);
	await assert.rejects(() => harness.call("job_clear", { taskId: running.id }), /cannot clear running job/);
	const runningOutput = internalOutputPath(root, SESSION, running.id);
	const completedOutput = internalOutputPath(root, SESSION, completed.id);
	await readFile(runningOutput);
	await readFile(join(root, SESSION, `${running.id}.json`));

	const single = await harness.call("job_clear", { taskId: completed.id });
	assert.equal(single.details.count, 1);
	assert.equal(single.details.cleared, undefined);
	assert.deepEqual(single.content, [{ type: "text", text: "Finished job cleared." }]);
	await assert.rejects(() => readFile(completedOutput), /ENOENT/);
	await assert.rejects(() => readFile(join(root, SESSION, `${completed.id}.json`)), /ENOENT/);
	await readFile(runningOutput);

	const bulk = await harness.call("job_clear", { allFinished: true });
	assert.equal(bulk.details.count, 1);
	assert.deepEqual(bulk.details.cleared, [failed.id]);
	const remaining = (await harness.call("job_status", {})).details.tasks as JobTask[];
	assert.deepEqual(remaining.map((task) => task.id), [running.id]);
	assert.equal(remaining[0]?.status, "running");
	await readFile(runningOutput);

	const killed = await harness.call("job_kill", { taskId: running.id });
	assert.equal(killed.details.id, undefined);
	assert.equal(killed.details.status, "killed");
	assert.equal(killed.details.output_path, undefined);
	assert.equal(killed.details.command, undefined);
});
