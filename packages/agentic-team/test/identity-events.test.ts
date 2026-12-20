import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";

import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@oh-my-pi/pi-coding-agent";

import { consoleAgentSocket, TEAM_ALIAS_PATH, type AliasIdentity } from "../src/console-alias-protocol.ts";
import type { Identity, ResolveIdentityRequest } from "../src/identity-events.ts";
import teamExtension from "../src/index.ts";
import { TeamStore } from "../src/store.ts";
import { createEventBus, hostContext } from "./omp-host.ts";

const SESSION = "identity-fixture-session";
const OTHER_SESSION = "separate-fixture-session";
const ENTRY = "pi-agentic-team-registration";

async function fixture(t: TestContext) {
	const dir = await mkdtemp(join(tmpdir(), "pi-team-identity-"));
	const env = { PI_TEAM_DIR: join(dir, "team"), PI_TEAM_CONSOLE_DIR: join(dir, "console"), PI_TEAM_CONSOLE: "on" };
	const prior = Object.keys(env).map((key) => [key, process.env[key]] as const);
	Object.assign(process.env, env);
	const store = new TeamStore(env.PI_TEAM_DIR);
	const bus = createEventBus();
	const shutdowns: (() => Promise<unknown>)[] = [];
	t.after(async () => {
		for (const shutdown of shutdowns) await shutdown().catch(() => undefined);
		for (const [key, value] of prior) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		await rm(dir, { recursive: true, force: true });
	});
	const resolve = (sessionId: string, agentIds: string[] = []) => {
		const responses: Parameters<ResolveIdentityRequest["respond"]>[0][] = [];
		bus.emit("pi-agentic-team:resolve:v1", {
			sessionId, agentIds, respond: (result) => { responses.push(result); },
		} satisfies ResolveIdentityRequest);
		assert.ok(responses.length <= 1, "only one live generation may respond to a session ID");
		return responses[0];
	};
	const changes: { sessionId: string; result: ReturnType<typeof resolve> }[] = [];
	bus.on("pi-agentic-team:identity-changed:v1", (event: unknown) => {
		const { sessionId } = event as { sessionId: string };
		changes.push({ sessionId, result: resolve(sessionId) });
	});
	function startable(sessionId = SESSION, entries: unknown[] = []) {
		const lifecycle = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<unknown>>();
		const tools = new Map<string, ToolDefinition>();
		const session = { id: sessionId, entries };
		const ctx = {
			...hostContext(), cwd: dir, hasUI: false,
			sessionManager: { getSessionId: () => session.id, getBranch: () => session.entries },
		} as unknown as Parameters<ToolDefinition["execute"]>[4];
		teamExtension({
			events: bus,
			registerMessageRenderer() {}, registerCommand() {}, sendMessage() {},
			registerTool(tool: ToolDefinition) { tools.set(tool.name, tool); },
			appendEntry(customType: string, data: unknown) { session.entries.push({ type: "custom", customType, data }); },
			on(event: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<unknown>) { lifecycle.set(event, handler); },
		} as unknown as ExtensionAPI);
		const shutdown = () => lifecycle.get("session_shutdown")!({ type: "session_shutdown" }, ctx);
		shutdowns.push(shutdown);
		return {
			entries, start: () => lifecycle.get("session_start")!({ type: "session_start" }, ctx), shutdown,
			/** /new, /resume or a fork: the same runtime now shows another session (or, for a session reload, the same one). */
			switchTo: (id: string, switchedEntries: unknown[]) => {
				session.id = id;
				session.entries = switchedEntries;
				return lifecycle.get("session_switch")!({ type: "session_switch", reason: "resume", previousSessionFile: undefined }, ctx);
			},
			tool: async (name: string, params: Record<string, unknown>) =>
				(await tools.get(name)!.execute("fixture", params, undefined, undefined, ctx)).details,
		};
	}
	const registerPeer = (name: string, sessionId = OTHER_SESSION, existingAgentId?: string) => store.register({
		name, sessionId, duties: "Test event contract", cwd: dir, pid: process.pid, transport: { type: "none" },
	}, existingAgentId);
	return { store, resolve, changes, startable, registerPeer, consoleDir: env.PI_TEAM_CONSOLE_DIR };
}

function identity(agentId: string, name: string, sessionId = SESSION, status: Identity["status"] = "active"): Identity {
	return { agentId, name, sessionId, status };
}

test("resolver answers synchronously only for its session; projects requested agents and batches aliases", async (t) => {
	const f = await fixture(t);
	const pi = f.startable();
	assert.equal(f.resolve(SESSION), undefined, "not started yet");
	await pi.start();
	assert.equal(f.resolve(OTHER_SESSION), undefined);
	assert.ok(f.resolve(SESSION) instanceof Promise, "respond receives the promise during emit()");
	assert.deepEqual(await f.resolve(SESSION), { self: null, agents: [] });

	const { agent_id: self } = await pi.tool("team_register", { name: "Caller", duties: "Test" }) as { agent_id: string };
	const peer = await f.registerPeer("Peer");
	const inactive = await f.registerPeer("Away");
	await f.store.deactivate(inactive.agent_id, inactive.instance_id);
	const deleted = await f.registerPeer("Archived");
	await f.store.deleteAgent(deleted.agent_id, true);

	const requests: AliasIdentity[][] = [];
	const socket = consoleAgentSocket(f.consoleDir);
	const server = createServer(async (req, res) => {
		assert.equal(req.url, TEAM_ALIAS_PATH);
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk as Buffer);
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { registryRoot: string; agents: AliasIdentity[] };
		assert.equal(body.registryRoot, f.store.root);
		requests.push(body.agents);
		res.end(JSON.stringify({ aliases: body.agents.map((id) => ({ ...id, alias: id.agent_id === self ? "Desk" : "Peer alias" })) }));
	});
	const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
	t.after(async () => { if (server.listening) await close(); });
	await mkdir(dirname(socket), { recursive: true });
	await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socket, resolve); });

	assert.deepEqual(await f.resolve(SESSION), { self: identity(self, "Caller"), agents: [] });
	assert.deepEqual(requests, [], "cheap self lookups do not reach the Console");
	assert.deepEqual(await f.resolve(SESSION, [peer.agent_id, inactive.agent_id, "not-a-UUID", randomUUID(), deleted.agent_id, peer.agent_id]), {
		self: { ...identity(self, "Caller"), alias: "Desk" },
		agents: [
			{ ...identity(peer.agent_id, "Peer", OTHER_SESSION), alias: "Peer alias" },
			identity(inactive.agent_id, "Away", OTHER_SESSION, "inactive"),
			identity(deleted.agent_id, "Archived", OTHER_SESSION, "deleted"),
		],
	});
	assert.deepEqual(requests, [[{ agent_id: self, session_id: SESSION }, { agent_id: peer.agent_id, session_id: OTHER_SESSION }]]);
	await close();
	assert.deepEqual(await f.resolve(SESSION, [self]), { self: identity(self, "Caller"), agents: [identity(self, "Caller")] });

	assert.deepEqual(await f.changes.at(-1)?.result, { self: identity(self, "Caller"), agents: [] }, "register emits after it can be queried");
	const before = f.changes.length;
	await pi.tool("team_update", { name: " Caller ", duties: "New duties" });
	assert.equal(f.changes.length, before, "an unchanged name doesn't emit");
	await pi.tool("team_update", { name: "Renamed" });
	assert.deepEqual(await f.changes.at(-1)?.result, { self: identity(self, "Renamed"), agents: [] });
	await pi.tool("team_delete_member", { agent_id: self, confirm: true });
	assert.deepEqual(await f.changes.at(-1)?.result, { self: null, agents: [] }, "self deletion emits after demotion");
	assert.deepEqual(f.changes.slice(before).map(({ sessionId }) => sessionId), [SESSION, SESSION]);
});

test("identity follows session switches and restarts but does not follow a stale instance or another session", async (t) => {
	const f = await fixture(t);
	const initial = f.startable();
	await initial.start();
	const { agent_id: id } = await initial.tool("team_register", { name: "Restored", duties: "Test" }) as { agent_id: string };
	const initialInstance = (await f.store.getAgent(id)).instance_id;
	const changesBefore = f.changes.length;
	await initial.switchTo(SESSION, initial.entries);
	assert.equal(f.changes.length, changesBefore, "a session reload changes nothing");
	assert.deepEqual(await f.resolve(SESSION), { self: identity(id, "Restored"), agents: [] });
	assert.equal((await f.store.getAgent(id)).instance_id, initialInstance, "a session reload keeps the registration");

	await initial.switchTo(OTHER_SESSION, []);
	assert.equal(f.resolve(SESSION), undefined, "the session switched away from no longer answers");
	assert.deepEqual(await f.changes.at(-1)?.result, { self: null, agents: [] }, "the new session announces itself");
	assert.equal(f.changes.at(-1)?.sessionId, OTHER_SESSION);
	assert.equal((await f.store.getAgent(id)).status, "inactive");
	await initial.switchTo(SESSION, initial.entries);
	assert.equal(f.resolve(OTHER_SESSION), undefined);
	assert.deepEqual(await f.changes.at(-1)?.result, { self: identity(id, "Restored"), agents: [] }, "switching back restores it");
	const switchedInstance = (await f.store.getAgent(id)).instance_id;
	assert.notEqual(switchedInstance, initialInstance);

	await initial.shutdown();
	assert.equal(f.resolve(SESSION), undefined, "a shut down runtime no longer answers");
	const restarted = f.startable(SESSION, initial.entries);
	await restarted.start();
	assert.deepEqual(await f.changes.at(-1)?.result, { self: identity(id, "Restored"), agents: [] });
	assert.notEqual((await f.store.getAgent(id)).instance_id, switchedInstance);

	const other = f.startable(OTHER_SESSION);
	await other.start();
	assert.deepEqual(await f.resolve(OTHER_SESSION), { self: null, agents: [] });
	await f.registerPeer("New instance", SESSION, id);
	assert.deepEqual(await f.resolve(SESSION, [id]), { self: null, agents: [identity(id, "New instance")] });
	await f.registerPeer("Moved", OTHER_SESSION, id);
	assert.deepEqual(await f.resolve(SESSION, [id]), { self: null, agents: [identity(id, "Moved", OTHER_SESSION)] });
	assert.deepEqual(await f.resolve(OTHER_SESSION), { self: null, agents: [] }, "registry session ID alone does not establish a binding");
});

test("registry failures reject the response rather than masquerading as missing identities", async (t) => {
	const f = await fixture(t);
	const corrupt = await f.registerPeer("Corrupt");
	const activePath = join(f.store.root, "agents", `${corrupt.agent_id}.json`);
	await writeFile(activePath, "{");
	const pi = f.startable();
	await pi.start();
	await assert.rejects(f.resolve(SESSION, [corrupt.agent_id])!, SyntaxError);

	const failed = f.startable(OTHER_SESSION, [{ type: "custom", customType: ENTRY, data: { agent_id: corrupt.agent_id } }]);
	await assert.rejects(failed.start(), SyntaxError);
	await assert.rejects(f.resolve(OTHER_SESSION)!, SyntaxError);

	const { agent_id: self } = await pi.tool("team_register", { name: "Caller", duties: "Test" }) as { agent_id: string };
	await rm(join(f.store.root, "agents", `${self}.json`));
	await assert.rejects(f.resolve(SESSION)!, { code: "ENOENT" });
});
