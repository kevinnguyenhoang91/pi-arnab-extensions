import assert from "node:assert/strict";
import { mock, test } from "node:test";

import { OmpErrors } from "@oh-my-pi/omptype";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, ToolDefinition } from "@oh-my-pi/pi-coding-agent";

import type { TaskDetail, Worklist } from "../src/api.ts";
import { registerWorklistTools } from "../src/tools.ts";

const agentId = "d0000000-0000-4000-A000-000000000001";
const self = { name: "Caller", isSelf: true as const };
const peer = { name: "Peer", alias: "Reviewer", agentId };
const detail: TaskDetail = {
	id: 7,
	subject: "Review fixture",
	description: "Review the example.",
	status: "cancelled",
	assignee: self,
	createdBy: peer,
	createdAt: "2026-01-01T00:00:00Z",
	cancelledAt: "2026-01-01T01:00:00Z",
	cancelledBy: self,
	result: "No longer needed",
	blockedBy: [3],
	blocks: [10],
};

function fixture(hasUI = true) {
	const tools = new Map<string, ToolDefinition>();
	const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
	const pi = {
		registerTool(tool: ToolDefinition) { tools.set(tool.name, tool); },
		registerCommand(name: string, command: Parameters<ExtensionAPI["registerCommand"]>[1]) { commands.set(name, command); },
	} as unknown as ExtensionAPI;
	const notify = mock.fn<ExtensionContext["ui"]["notify"]>();
	const ctx = { hasUI, mode: hasUI ? "tui" : "print", ui: { notify } } as unknown as ExtensionContext;
	const service = {
		create: mock.fn<Worklist["create"]>(async () => ({ id: 7 })),
		list: mock.fn<Worklist["list"]>(async () => ({ tasks: [] })),
		get: mock.fn<Worklist["get"]>(async (_id, history) => history ? { ...detail, history: [{ event: "cancelled" }] } : detail),
		update: mock.fn<Worklist["update"]>(async ({ taskId }) => ({ id: taskId })),
	} satisfies Worklist;
	registerWorklistTools(pi, (context) => {
		assert.equal(context, ctx);
		return service;
	});
	function tool(name: string) {
		const spec = tools.get(name);
		assert.ok(spec, `missing ${name}`);
		return spec;
	}
	/** As the host does: the schema validates the raw arguments, then execute sees them unchanged. */
	async function call(name: string, params: unknown) {
		const spec = tool(name);
		assert.ok(valid(spec.parameters, params), `${name} schema refuses ${JSON.stringify(params)}`);
		return spec.execute("fixture", params, undefined, undefined, ctx);
	}
	async function showTasks() {
		const command = commands.get("tasks");
		assert.ok(command);
		await command.handler("", ctx as ExtensionCommandContext);
	}
	return { tools, commands, service, call, tool, showTasks, notify };
}

/** omptype schemas are callable: the value back when it validates, otherwise the errors. */
function valid(schema: ToolDefinition["parameters"], value: unknown): boolean {
	assert.ok(typeof schema === "function", "an omptype schema, not raw JSON Schema");
	return !(schema(value) instanceof OmpErrors);
}

function text(result: Awaited<ReturnType<ToolDefinition["execute"]>>): string {
	const item = result.content[0];
	assert.equal(item?.type, "text");
	return item.text;
}

test("registers only the four tools and /tasks, with delegation guidance", () => {
	const { tools, commands, tool } = fixture();
	assert.deepEqual([...tools.keys()].sort(), ["TaskCreate", "TaskGet", "TaskList", "TaskUpdate"]);
	assert.deepEqual(Object.fromEntries([...tools].map(([name, spec]) => [name, spec.approval])),
		{ TaskCreate: "write", TaskList: "read", TaskGet: "read", TaskUpdate: "write" }, "reads run alongside other calls; writes wait their turn");
	assert.deepEqual([...commands.keys()], ["tasks"]);
	for (const name of ["TaskCreate", "TaskUpdate"]) assert.match(tool(name).description, /notifies.*wake/);
	assert.match(tool("TaskUpdate").description, /without calling TaskGet.*result.*complete or cancel/);
});

test("TaskCreate and TaskUpdate normalize references and send only the supplied options", async () => {
	const { service, call } = fixture();
	const created = await call("TaskCreate", { subject: "Review" });
	assert.deepEqual(service.create.mock.calls[0]?.arguments, [{ subject: "Review" }]);
	assert.equal(text(created), "Created T#7.");
	assert.deepEqual(created.details, { id: 7 });

	service.create.mock.mockImplementation(async () => ({ id: 8, notificationsQueued: 1 }));
	const delegated = await call("TaskCreate", { subject: "Review", assignee: agentId, blockedBy: [3, "4", "T#5"] });
	assert.deepEqual(service.create.mock.calls[1]?.arguments, [{ subject: "Review", assignee: agentId, blockedBy: [3, 4, 5] }]);
	assert.equal(text(delegated), "Created T#8. 1 notification queued.");

	const updated = await call("TaskUpdate", { taskId: "T#8", status: "in_progress", addBlockedBy: ["T#2"], removeBlockedBy: ["003", 5] });
	assert.deepEqual(service.update.mock.calls[0]?.arguments, [{ taskId: 8, status: "in_progress", addBlockedBy: [2], removeBlockedBy: [3, 5] }]);
	assert.equal(text(updated), "Updated T#8.");
	await call("TaskUpdate", { taskId: 8, description: "", result: "No longer needed", status: "cancelled" });
	assert.deepEqual(service.update.mock.calls[1]?.arguments, [{ taskId: 8, description: "", result: "No longer needed", status: "cancelled" }]);
	assert.equal(service.get.mock.callCount(), 0);
});

test("TaskList forwards filters and cursors, and shows one line per task", async () => {
	const { call, service } = fixture();
	const page = {
		tasks: [
			{ id: 11, status: "in_progress" as const, subject: "Review\nexample", unresolvedBlockers: [4, 5], assignee: peer },
			{ id: 12, status: "pending" as const, subject: "Queue next", assignee: self },
		],
		cursor: "next-page",
	};
	service.list.mock.mockImplementation(async () => page);
	const ordinary = await call("TaskList", {});
	assert.deepEqual(service.list.mock.calls[0]?.arguments, [{}]);
	assert.equal(text(ordinary), 'T#11 in_progress: Review example (blocked by T#4, T#5)\nT#12 pending: Queue next\nNext cursor: "next-page"');

	const options = { assignee: "all", createdBy: [agentId], status: "blocked", query: "^review", limit: 20, cursor: "first-page" };
	const crossAgent = await call("TaskList", options);
	assert.deepEqual(service.list.mock.calls[1]?.arguments, [options]);
	assert.deepEqual(crossAgent.details, page);
	assert.match(text(crossAgent), /^T#11 in_progress \[Reviewer\]: Review example/);
	assert.match(text(crossAgent), /\nT#12 pending \[self\]: Queue next/);

	service.list.mock.mockImplementation(async () => ({ tasks: [] }));
	assert.equal(text(await call("TaskList", {})), "No matching tasks.");
});

test("TaskGet can inspect a closed task and opt in to history", async () => {
	const { call, service } = fixture();
	const plain = await call("TaskGet", { taskId: "7" });
	assert.deepEqual(service.get.mock.calls[0]?.arguments, [7, undefined]);
	assert.deepEqual(plain.details, detail);
	const parsed = JSON.parse(text(plain));
	assert.equal(parsed.id, "T#7");
	assert.equal(parsed.status, "cancelled");
	assert.equal(parsed.result, "No longer needed");
	assert.deepEqual(parsed.blockedBy, ["T#3"]);
	assert.deepEqual(parsed.blocks, ["T#10"]);
	assert.equal(Object.hasOwn(parsed, "history"), false);
	assert.equal(Object.hasOwn(parsed, "completedAt"), false);

	const withHistory = await call("TaskGet", { taskId: "T#7", history: true });
	assert.deepEqual(service.get.mock.calls[1]?.arguments, [7, true]);
	assert.deepEqual(JSON.parse(text(withHistory)).history, [{ event: "cancelled" }]);

	service.get.mock.mockImplementation(async () => ({ ...detail, history: [{ event: "x".repeat(52_000) }] }));
	const oversized = await call("TaskGet", { taskId: 7, history: true });
	assert.match(JSON.parse(text(oversized)).warning, /Retry without history/);
});

test("invalid IDs and identity forms pass the schema untouched and get the tool's own error before the service call", async () => {
	const { call, service, tool } = fixture();
	for (const taskId of [0, -1, 1.5, "0", "T#0", "1.0", "1e3", "0x10", " 8", "T#8x", "T#8\n", "9007199254740992", true, null, [7]]) {
		await assert.rejects(call("TaskGet", { taskId }), /taskId: use a positive integer/);
	}
	await assert.rejects(call("TaskUpdate", { taskId: 7, addBlockedBy: "T#8" }), /addBlockedBy: use an array/);
	await assert.rejects(call("TaskUpdate", { taskId: 7, removeBlockedBy: ["T#-8"] }), /removeBlockedBy: use a positive integer/);
	await assert.rejects(call("TaskCreate", { subject: "Review", blockedBy: ["1e3"] }), /blockedBy: use a positive integer/);
	for (const field of ["assignee", "createdBy"]) {
		for (const value of [agentId, "someone", [], ["self"], [agentId, "someone"], null]) {
			await assert.rejects(call("TaskList", { [field]: value }), new RegExp(`^Error: ${field}: use`));
		}
	}
	for (const assignee of ["all", "someone", [agentId], null]) {
		await assert.rejects(call("TaskCreate", { subject: "Review", assignee }), /assignee: use "self" or one team UUID/);
		await assert.rejects(call("TaskUpdate", { taskId: 7, assignee }), /assignee: use "self" or one team UUID/);
	}
	for (const operation of Object.values(service)) assert.equal(operation.mock.callCount(), 0);

	const list = tool("TaskList").parameters;
	assert.ok(valid(list, { assignee: [agentId], createdBy: "self", status: "completed", limit: 100 }));
	assert.equal(valid(list, { limit: 101 }), false);
	const update = tool("TaskUpdate").parameters;
	assert.ok(valid(update, { taskId: "T#7", assignee: agentId, status: "pending" }));
	assert.equal(valid(update, { taskId: 7, status: "blocked" }), false);
	assert.equal(valid(update, { taskId: 7, delete: true }), false);
	assert.equal(valid(tool("TaskGet").parameters, {}), false, "taskId is still required");
	assert.equal(valid(tool("TaskCreate").parameters, { assignee: "self" }), false, "subject is still required");
});

test("/tasks uses the personal open filter, shows blockers, and handles empty and non-UI views", async () => {
	const { service, showTasks, notify } = fixture();
	service.list.mock.mockImplementation(async () => ({
		tasks: [{ id: 8, subject: "Review", status: "pending", unresolvedBlockers: [3] }], cursor: "more",
	}));
	await showTasks();
	assert.deepEqual(service.list.mock.calls[0]?.arguments, [{ assignee: "self", status: "open" }]);
	assert.deepEqual(notify.mock.calls[0]?.arguments, ["T#8 pending: Review (blocked by T#3)\nMore open tasks; use TaskList to page.", "info"]);
	service.list.mock.mockImplementation(async () => ({ tasks: [] }));
	await showTasks();
	assert.deepEqual(notify.mock.calls[1]?.arguments, ["No open tasks.", "info"]);

	const headless = fixture(false);
	await headless.showTasks();
	assert.equal(headless.service.list.mock.callCount(), 0);
	assert.equal(headless.notify.mock.callCount(), 0);
});

test("service errors reach the caller without a false confirmation", async () => {
	const { service, call, showTasks, notify } = fixture();
	service.update.mock.mockImplementation(async () => { throw new Error("T#7 is closed. Reopen it before assigning."); });
	await assert.rejects(call("TaskUpdate", { taskId: 7, assignee: "self" }), /Reopen it before assigning/);
	service.list.mock.mockImplementation(async () => { throw new Error("Worklist unavailable."); });
	await showTasks();
	assert.deepEqual(notify.mock.calls[0]?.arguments, ["Worklist unavailable.", "error"]);
});
