import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@oh-my-pi/pi-coding-agent";

import { consoleAgentSocket, TEAM_ALIAS_PATH, type AliasIdentity } from "../src/console-alias-protocol.ts";
import teamExtension from "../src/index.ts";
import { parseInlineMessageId } from "../src/message-format.ts";
import { TeamStore } from "../src/store.ts";
import { hostContext } from "./omp-host.ts";

interface Notice {
	content: string;
	details: { senderName: string; senderAlias?: string; messageId: string };
}

test("Console aliases are optional sender and roster metadata; only a self search match is flagged", { timeout: 8_000 }, async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pi-team-alias-visibility-"));
	const env = { PI_TEAM_DIR: join(dir, "team"), PI_TEAM_CONSOLE_DIR: join(dir, "console"), PI_TEAM_CONSOLE: "on" };
	const prior = Object.keys(env).map((key) => [key, process.env[key]] as const);
	Object.assign(process.env, env);
	const store = new TeamStore(env.PI_TEAM_DIR);
	const notices: Notice[] = [];
	const tools = new Map<string, ToolDefinition>();
	const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<unknown>>();
	const pi = {
		registerMessageRenderer() {},
		registerCommand() {},
		registerTool(spec: ToolDefinition) { tools.set(spec.name, spec); },
		appendEntry() {},
		sendMessage(message: Notice) { notices.push(message); },
		on(event: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<unknown>) { handlers.set(event, handler); },
	} as unknown as ExtensionAPI;
	const ctx = {
		...hostContext(), cwd: dir, hasUI: false,
		sessionManager: { getSessionId: () => "current-recipient", getBranch: () => [] },
	} as unknown as Parameters<ToolDefinition["execute"]>[4];
	const call = async (name: string, params: Record<string, unknown>) =>
		(await tools.get(name)!.execute("fixture", params, undefined, undefined, ctx)).details;
	const socket = consoleAgentSocket(env.PI_TEAM_CONSOLE_DIR);
	const aliases = new Map<string, { session: string; alias: string }>();
	const requests: AliasIdentity[][] = [];
	const console = createServer(async (req, res) => {
		assert.equal(req.url, TEAM_ALIAS_PATH);
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk as Buffer);
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { registryRoot: string; agents: AliasIdentity[] };
		assert.equal(body.registryRoot, store.root);
		requests.push(body.agents);
		res.end(JSON.stringify({ aliases: body.agents.flatMap((id) => {
			const row = aliases.get(id.agent_id);
			return row?.session === id.session_id ? [{ ...id, alias: row.alias }] : [];
		}) }));
	});
	const closeConsole = () => new Promise<void>((resolve) => console.close(() => resolve()));
	t.after(async () => {
		await handlers.get("session_shutdown")?.({}, ctx);
		if (console.listening) await closeConsole();
		for (const [key, value] of prior) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		await rm(dir, { recursive: true, force: true });
	});
	await mkdir(dirname(socket), { recursive: true });
	await new Promise<void>((resolve, reject) => {
		console.once("error", reject);
		console.listen(socket, resolve);
	});

	teamExtension(pi);
	const { agent_id: self } = await call("team_register", { name: "Recipient", duties: "Check aliases", teams: ["one"] }) as { agent_id: string };
	const sender = await store.register({ name: "MLE1", duties: "Send fixture message", sessionId: "sender-session", cwd: dir, pid: process.pid, transport: { type: "none" } });
	aliases.set(self, { session: "current-recipient", alias: "Inbox Desk" });
	aliases.set(sender.agent_id, { session: sender.session_id, alias: "Beacon" });
	assert.deepEqual(await call("team_search_agents", { pattern: "^Inbox Desk$|^Beacon$" }), {
		agents: [
			{ agent_id: sender.agent_id, name: "MLE1", alias: "Beacon", matched_fields: ["alias"] },
			{ agent_id: self, name: "Recipient", alias: "Inbox Desk", teams: ["one"], matched_fields: ["alias"], is_self: true },
		], truncated: false,
	});
	const roster = await call("team_list_agents", {}) as { agents: { agent_id: string; is_self: boolean; alias?: string }[] };
	assert.deepEqual(roster.agents.map(({ agent_id, alias, is_self }) => ({ agent_id, alias, is_self })), [
		{ agent_id: sender.agent_id, alias: "Beacon", is_self: false },
		{ agent_id: self, alias: "Inbox Desk", is_self: true },
	]);
	const filtered = await call("team_list_agents", { teams: ["one"] }) as typeof roster;
	assert.equal(filtered.agents.length, 1);
	assert.equal(filtered.agents[0]?.alias, "Inbox Desk");
	assert.deepEqual(requests.at(-1)?.map(({ agent_id }) => agent_id), [self]);

	const notice = async (id: string) => {
		for (let attempt = 0; attempt < 150; attempt++) {
			const found = notices.find((m) => m.details.messageId === id);
			if (found) return found;
			await delay(10);
		}
		assert.fail("message did not reach Pi's native notification API");
	};
	const inline = await store.sendDirect({ from: sender.agent_id, to: self, body: "A normal message" });
	const delivered = await notice(inline.metadata.id);
	assert.match(delivered.content, /^Team message from MLE1 \(alias: Beacon\)/);
	assert.equal(parseInlineMessageId(delivered.content), inline.metadata.id);
	assert.equal(delivered.details.senderAlias, "Beacon");

	aliases.set(sender.agent_id, { session: sender.session_id, alias: "Beacon\nDesk" });
	const reference = await store.sendDirect({ from: sender.agent_id, to: self, body: "Reference-only body", delivery: "reference", broadcastId: randomUUID(), teams: ["one"] });
	const wake = await notice(reference.metadata.id);
	assert.match(wake.content, /from MLE1 \(alias: Beacon Desk\) to one is waiting/);
	assert.doesNotMatch(wake.content, /Reference-only body/);
	const start = requests.length;
	const { messages } = await call("team_read_messages", {}) as { messages: { from: string; from_name?: string; from_alias?: string; read_at: string }[] };
	assert.equal(messages.length, 2);
	assert.equal(requests.length - start, 1, "a read batches unique senders into one lookup");
	assert.equal(requests.at(-1)?.length, 1);
	for (const message of messages) {
		assert.equal(message.from, sender.agent_id);
		assert.equal(message.from_name, "MLE1");
		assert.equal(message.from_alias, "Beacon\nDesk");
		assert.ok(message.read_at);
	}
	const reply = await call("team_reply", { reply_to: reference.metadata.id, text: "Still routed by UUID" }) as { to: string };
	assert.equal(reply.to, sender.agent_id);

	await closeConsole();
	const plain = await store.sendDirect({ from: sender.agent_id, to: self, body: "Still delivered when the Console is down" });
	assert.equal((await notice(plain.metadata.id)).details.senderAlias, undefined);
	await store.deleteAgent(sender.agent_id, true);
	const archived = await call("team_read_messages", { message_id: plain.metadata.id }) as { messages: typeof messages };
	assert.equal(archived.messages[0]?.from_name, "MLE1");
	assert.equal(Object.hasOwn(archived.messages[0]!, "from_alias"), false);
	const withoutConsole = await call("team_list_agents", {}) as typeof roster;
	assert.equal(Object.hasOwn(withoutConsole.agents[0]!, "alias"), false);
});
