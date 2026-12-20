import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import teamExtension from "../src/index.ts";
import { TeamStore } from "../src/store.ts";
import { hostContext } from "./omp-host.ts";

const SESSION = "agent-name-env";
const NAME = "PI_TEAM_AGENT";

/** What a command the agent runs sees: omp, background jobs and watches all start children from process.env. */
const childSees = (): string => execFileSync("/bin/bash", ["-c", `printf %s "\${${NAME}-<unset>}"`], { env: process.env }).toString();

/** One extension runtime. `switchTo` is what OMP does on /new, /resume or a fork: the runner stays, the session changes. */
interface Harness {
	start(): Promise<void>;
	switchTo(id: string, sessionEntries: unknown[], reason: "new" | "resume" | "fork"): Promise<void>;
	shutdown(): Promise<void>;
	tool(name: string, params: unknown): Promise<unknown>;
}

interface FixtureTool {
	name: string;
	execute(id: string, params: unknown, signal: unknown, update: unknown, ctx: ExtensionContext): Promise<unknown>;
}

function createHarness(root: string, entries: unknown[], kind: "main" | "sub" = "main"): Harness {
	const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
	const tools = new Map<string, FixtureTool>();
	const session = { id: SESSION, entries };
	const ctx = {
		...hostContext(kind),
		cwd: root,
		hasUI: false,
		ui: { notify() {} },
		sessionManager: { getSessionId: () => session.id, getBranch: () => session.entries },
	} as unknown as ExtensionContext;
	const pi = {
		registerMessageRenderer() {},
		registerCommand() {},
		registerTool(tool: FixtureTool) {
			tools.set(tool.name, tool);
		},
		appendEntry(customType: string, data: unknown) {
			session.entries.push({ type: "custom", customType, data });
		},
		on(event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) {
			handlers.set(event, handler);
		},
		sendMessage() {},
	} as unknown as ExtensionAPI;
	teamExtension(pi);
	return {
		async start(): Promise<void> {
			await handlers.get("session_start")?.({ type: "session_start" }, ctx);
		},
		async switchTo(id: string, sessionEntries: unknown[], reason: "new" | "resume" | "fork"): Promise<void> {
			session.id = id;
			session.entries = sessionEntries;
			await handlers.get("session_switch")?.({ type: "session_switch", reason, previousSessionFile: undefined }, ctx);
		},
		async shutdown(): Promise<void> {
			await handlers.get("session_shutdown")?.({ type: "session_shutdown" }, ctx);
		},
		tool: (name: string, params: unknown) => tools.get(name)!.execute("call", params, undefined, undefined, ctx),
	};
}

/** Isolates the registry and the name variable around a test. */
async function isolate(t: TestContext) {
	const root = await mkdtemp(join(tmpdir(), "pi-team-name-env-"));
	const previousRoot = process.env.PI_TEAM_DIR;
	const previousName = process.env[NAME];
	process.env.PI_TEAM_DIR = root;
	delete process.env[NAME];
	const open: Harness[] = [];
	t.after(async () => {
		for (const harness of open) await harness.shutdown().catch(() => undefined);
		Reflect.deleteProperty(globalThis, Symbol.for("pi-agentic-team.name-owner"));
		if (previousRoot === undefined) delete process.env.PI_TEAM_DIR;
		else process.env.PI_TEAM_DIR = previousRoot;
		if (previousName === undefined) delete process.env[NAME];
		else process.env[NAME] = previousName;
		await rm(root, { recursive: true, force: true });
	});
	const harness = (entries: unknown[], kind: "main" | "sub" = "main") => {
		const created = createHarness(root, entries, kind);
		open.push(created);
		return created;
	};
	return { root, harness };
}

test("a command the agent runs sees its exact registered name, through register, rename, session reload, resume and a new session", async (t) => {
	const { root, harness } = await isolate(t);

	// Not registered yet: unset, even if something left a value in the environment.
	process.env[NAME] = "left over";
	const entries: unknown[] = [];
	const first = harness(entries);
	await first.start();
	assert.equal(childSees(), "<unset>", "unregistered");

	const registered = await first.tool("team_register", { duties: "Testing", name: "Dev Agent 2", teams: ["dev"] }) as { details: { agent_id: string } };
	const agentId = registered.details.agent_id;
	assert.equal(childSees(), "Dev Agent 2", "exact name, spaces and capitals kept");

	await first.tool("team_update", { duties: "Other duties only" });
	assert.equal(childSees(), "Dev Agent 2", "an update of something else keeps it");
	await first.tool("team_update", { name: "  Dev Agent Two  " });
	assert.equal(childSees(), "Dev Agent Two", "a rename is followed, trimmed as it is registered");

	// A session reload re-opens the same session: nothing is torn down or re-registered.
	const store = new TeamStore(root);
	const { instance_id: instance } = await store.getAgent(agentId);
	await first.switchTo(SESSION, entries, "resume");
	assert.equal(childSees(), "Dev Agent Two", "after a session reload");
	assert.equal((await store.getAgent(agentId)).instance_id, instance, "the same registration keeps running");

	// A new session on the same runtime has no registration and must not inherit the old name.
	await first.switchTo("another-session", [], "new");
	assert.equal(childSees(), "<unset>", "new session");
	assert.equal((await store.getAgent(agentId)).status, "inactive", "the old session left the team");

	// Resuming the registered session brings its saved registration and name back.
	await first.switchTo(SESSION, entries, "resume");
	assert.equal(childSees(), "Dev Agent Two", "after switching back");
	assert.equal((await store.getAgent(agentId)).status, "active");

	// Quit and start again later: the saved registration brings the name back.
	await first.shutdown();
	assert.equal(childSees(), "<unset>", "after quit");
	const restarted = harness(entries);
	await restarted.start();
	assert.equal(childSees(), "Dev Agent Two", "after restart");
});

test("a subagent has no team identity: it cannot register, and starting or stopping it does not touch the agent's name", async (t) => {
	const { root, harness } = await isolate(t);
	const entries: unknown[] = [];
	const main = harness(entries);
	await main.start();
	const registered = await main.tool("team_register", { duties: "Testing", name: "Dev Agent 2" }) as { details: { agent_id: string } };
	assert.equal(childSees(), "Dev Agent 2");
	const store = new TeamStore(root);
	const { instance_id: instance } = await store.getAgent(registered.details.agent_id);

	// OMP binds its own copy of the extension into each subagent session. A registration entry in the
	// transcript it sees (a clone carries the parent's) must not be picked up.
	const subagent = harness([...entries], "sub");
	await subagent.start();
	assert.equal((await store.getAgent(registered.details.agent_id)).instance_id, instance, "the subagent did not take over the registration");
	assert.equal(childSees(), "Dev Agent 2", "while the subagent runs");
	await assert.rejects(subagent.tool("team_register", { duties: "Sub", name: "Sub" }), /subagents cannot join a team/);
	await assert.rejects(subagent.tool("team_get_self_uuid", {}), /not registered/);
	await subagent.shutdown();
	assert.equal(childSees(), "Dev Agent 2", "after the subagent has finished");
	assert.equal((await store.getAgent(registered.details.agent_id)).status, "active", "the main session stays on the team");
});

test("deleting its own registration removes the name", async (t) => {
	const { harness } = await isolate(t);
	const main = harness([]);
	await main.start();
	const registered = await main.tool("team_register", { duties: "Testing", name: "Dev Agent 2" }) as { details: { agent_id: string } };
	await main.tool("team_delete_member", { agent_id: registered.details.agent_id, confirm: true });
	assert.equal(childSees(), "<unset>");
});
