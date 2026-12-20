import assert from "node:assert/strict";
import test from "node:test";

import { LIMIT_ENTRY, harness } from "./helpers.ts";

const entry = (limit: number | null) => ({ type: "custom", customType: LIMIT_ENTRY, data: { limit } });

test("a run that ends at or over the limit starts one compaction, announced, with the numbers for other extensions", async () => {
	const h = harness();
	await h.fire("session_start");
	await h.command("250k");
	await h.settle(249_000);
	assert.equal(h.compactions.length, 0);
	await h.settle(262_000);
	assert.equal(h.compactions.length, 1);
	assert.deepEqual(h.triggers, [{ limit: 250_000, tokens: 262_000 }]);
	assert.equal(h.notices.at(-1)?.message, "Compacting: context reached your 250k limit (262k)…");
});

test("it only acts when the run has ended, never mid-run", async () => {
	const h = harness();
	assert.ok(!h.handlerNames().includes("turn_end"), "no turn_end hook: compact() aborts a running turn");
	await h.command("250k");
	await h.settle(300_000, { willContinue: true });
	assert.equal(h.compactions.length, 0, "a loop end with a continuation scheduled is mid-run");
	await h.settle(300_000);
	assert.equal(h.compactions.length, 1);
});

test("it stays out of the way of an aborted run, queued messages, a busy session and an unknown size", async () => {
	const h = harness();
	await h.command("250k");
	await h.settle(300_000, { aborted: true });
	h.state.queued = true;
	await h.settle(300_000);
	h.state.queued = false;
	h.state.idle = false;
	await h.settle(300_000);
	h.state.idle = true;
	await h.settle(null);
	assert.equal(h.compactions.length, 0);
	h.state.throws = true;
	await h.settle(300_000);
	assert.equal(h.compactions.length, 0, "a stale context is not an error");
});

test("no limit means no compaction", async () => {
	const h = harness();
	await h.settle(900_000);
	assert.equal(h.compactions.length, 0);
	h.state.tokens = 100_000;
	await h.command("250k");
	await h.command("off");
	await h.settle(900_000);
	assert.equal(h.compactions.length, 0);
	assert.deepEqual(h.saved.map((e: any) => e.data.limit), [250_000, null]);
});

test("after its own compaction the size is unknown, then a size under the limit resets the guard", async () => {
	const h = harness();
	await h.command("250k");
	await h.settle(260_000);
	await h.settle(null); // no reading (no model)
	await h.settle(120_000); // back under the limit
	await h.settle(260_000);
	await h.settle(null);
	await h.settle(130_000);
	await h.settle(270_000);
	assert.equal(h.compactions.length, 3);
	assert.equal(h.notices.filter((n) => n.level === "warning").length, 0);
});

test("it gives up, once, when compaction cannot get under the limit, until the limit changes", async () => {
	const h = harness();
	await h.command("60k");
	h.notices.length = 0;
	await h.settle(70_000); // 1st
	await h.settle(null);
	await h.settle(65_000); // still over: 2nd
	await h.settle(null);
	await h.settle(66_000); // still over after two: give up
	await h.settle(67_000);
	assert.equal(h.compactions.length, 2);
	const warnings = h.notices.filter((n) => n.level === "warning");
	assert.equal(warnings.length, 1, "the warning is not repeated every run");
	assert.match(warnings[0]!.message, /cannot get this session under 60k/);

	await h.command("100k"); // a changed limit starts fresh (60-70k is now under it)
	await h.settle(110_000);
	assert.equal(h.compactions.length, 3);
});

test("a failed compaction is reported and tried again at the next run end", async () => {
	const h = harness();
	await h.command("250k");
	await h.settle(260_000);
	(h.compactions[0] as { onError: (e: Error) => void }).onError(new Error("provider error"));
	assert.equal(h.notices.at(-1)?.message, "Compaction failed: provider error");
	assert.equal(h.notices.at(-1)?.level, "warning");
	await h.settle(261_000);
	assert.equal(h.compactions.length, 2, "an error is not counted as a futile compaction");
});

test("a compaction that rejects is reported once, also when onError saw it first", async () => {
	const h = harness();
	await h.command("250k");
	h.state.compactRejects = new Error("Compaction already in progress");
	await h.settle(260_000);
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(h.notices.filter((n) => n.level === "warning").map((n) => n.message), ["Compaction failed: Compaction already in progress"]);

	h.state.compactRejects = new Error("provider error");
	await h.settle(260_000);
	(h.compactions[1] as { onError: (e: Error) => void }).onError(h.state.compactRejects);
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(h.notices.filter((n) => n.message === "Compaction failed: provider error").length, 1);
	h.state.compactRejects = undefined;
	await h.settle(261_000);
	assert.equal(h.compactions.length, 3, "a failure is not counted as a futile compaction");
});

test("setting a limit below the current size while idle compacts straight away", async () => {
	const h = harness();
	await h.fire("session_start");
	h.state.tokens = 300_000;
	await h.command("250k");
	assert.equal(h.compactions.length, 1);
	h.state.idle = false;
	h.state.tokens = 400_000;
	await h.command("300k");
	assert.equal(h.compactions.length, 1, "not while a run is active: the run's end will check");
});

test("the limit is kept in the session and restored from the latest entry; a new session has none", async () => {
	const h = harness({ entries: [entry(250_000), { type: "message" }, entry(300_000)] });
	await h.fire("session_start");
	assert.equal(h.request("status").result.limit, 300_000);
	await h.settle(299_000);
	assert.equal(h.compactions.length, 0);
	await h.settle(300_000);
	assert.equal(h.compactions.length, 1);

	const off = harness({ entries: [entry(250_000), entry(null)] });
	await off.fire("session_start");
	assert.equal(off.request("status").result.limit, null, "off is remembered too");
	const fresh = harness();
	await fresh.fire("session_start");
	assert.equal(fresh.request("status").result.limit, null);
	const bad = harness({ entries: [entry(250_000), { type: "custom", customType: LIMIT_ENTRY, data: { limit: 5 } }, { type: "custom", customType: "other", data: { limit: 400_000 } }] });
	await bad.fire("session_start");
	assert.equal(bad.request("status").result.limit, 250_000, "an invalid or foreign entry is ignored");
});

test("other extensions can read and set the limit over the event bus, and bad values are refused", async () => {
	const h = harness();
	await h.fire("session_start");
	const first = h.request("status");
	assert.deepEqual({ ...first, message: undefined }, { schema_version: "pi-compact-at.extension-response.v1", request_id: "r1", operation: "status", ok: true, message: undefined, result: { limit: null, source: "none", min: 50_000 } });
	assert.match(first.message, /^No compaction limit\./);
	assert.equal(h.request("set", { limit: 250_000 }).result.limit, 250_000);
	assert.deepEqual(h.saved, [{ type: "custom", customType: LIMIT_ENTRY, data: { limit: 250_000 } }]);
	for (const bad of [5, 49_999, 1e12, "250k", undefined, NaN]) {
		const reply = h.request("set", { limit: bad });
		assert.equal(reply.ok, false, String(bad));
	}
	assert.equal(h.request("status").result.limit, 250_000, "refused values change nothing");
	assert.equal(h.request("set", { limit: null }).result.limit, null);
	assert.equal(h.request("frobnicate"), undefined, "unknown operations are ignored");
});

test("/compact-at shows, sets, removes and rejects", async () => {
	const h = harness();
	await h.fire("session_start");
	await h.command("");
	assert.match(h.notices.at(-1)!.message, /^No compaction limit\. Use \/compact-at 250k for this session, or \/compact-at global 250k/);
	await h.command("250k");
	assert.match(h.notices.at(-1)!.message, /^Will compact when a run ends with the context at 250k or more/);
	h.state.tokens = 180_000;
	await h.command("status");
	assert.match(h.notices.at(-1)!.message, /^Compacts when a run ends with the context at 250k or more \(this session's limit\)\. The context is now 180k\./);
	await h.command("1k");
	assert.equal(h.notices.at(-1)!.level, "warning");
	assert.match(h.notices.at(-1)!.message, /at least 50k/);
	await h.command("banana");
	assert.match(h.notices.at(-1)!.message, /not a token count/);
	await h.command("off");
	assert.equal(h.notices.at(-1)!.message, "Compaction limit removed.");
	assert.equal(h.request("status").result.limit, null);
});

test("one stubborn compaction does not count against a later, healthy stretch", async () => {
	const h = harness();
	await h.command("250k");
	for (const size of [260_000, null, 255_000, null, 120_000, 260_000, null, 255_000]) await h.settle(size);
	assert.equal(h.compactions.length, 4, "two over-limit results apart are not two in a row");
	assert.equal(h.notices.filter((n) => n.level === "warning").length, 0);
});

test("the event API answers only once the saved limit is known, exactly once, also after a session switch", async () => {
	const h = harness({ entries: [entry(300_000)] });
	assert.equal(h.request("status"), undefined, "before session_start a reader gets no answer and asks again");
	await h.fire("session_start");
	await h.switchTo("session-2", [entry(400_000)]);
	h.responses.length = 0;
	h.request("status");
	assert.equal(h.responses.length, 1, "one answer, not one per session");
	assert.equal(h.responses[0].result.limit, 400_000);
});

test("switching to another session takes up its saved choice and announces it; re-opening the same one changes nothing", async () => {
	const h = harness({ entries: [entry(300_000)] });
	await h.fire("session_start");
	const changes: unknown[] = [];
	h.onBus("pi-compact-at:changed:v1", (event) => changes.push(event));
	await h.command("60k");
	await h.settle(70_000);
	await h.settle(65_000);
	await h.settle(66_000);
	assert.equal(h.notices.filter((n) => n.level === "warning").length, 1, "this session gave up");

	await h.switchTo("session-1", [entry(300_000)]);
	assert.equal(h.request("status").result.limit, 60_000, "the same session re-opened keeps its live state");

	await h.switchTo("session-2", []);
	assert.equal(h.request("status").result.limit, null, "a new session has no choice of its own");
	await h.switchTo("session-3", [entry(60_000)], "session_branch");
	assert.equal(h.request("status").result.limit, 60_000, "a fork keeps its parent's choice");
	await h.settle(70_000);
	assert.equal(h.compactions.length, 3, "the new session starts with a fresh give-up guard");
	assert.deepEqual(changes, [{ limit: 60_000, source: "session" }, { limit: null, source: "none" }, { limit: 60_000, source: "session" }]);
	assert.deepEqual(h.saved.map((e: any) => e.data.limit), [60_000], "switching saves nothing");
});

test("a person's text can be sent as typed, and every change is announced to other extensions", async () => {
	const h = harness();
	await h.fire("session_start");
	const changes: unknown[] = [];
	h.onBus("pi-compact-at:changed:v1", (event) => changes.push(event));
	assert.equal(h.request("set", { text: "250K" }).result.limit, 250_000);
	await h.command("off");
	assert.equal(h.request("set", { text: "soon" }).ok, false);
	assert.match(h.request("set", { text: "1k" }).error, /at least 50k/);
	assert.deepEqual(changes, [{ limit: 250_000, source: "session" }, { limit: null, source: "none" }], "from the event API and from the command; refused values announce nothing");
});
