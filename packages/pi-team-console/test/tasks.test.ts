import assert from "node:assert/strict";
import test from "node:test";

import { summariseWorklist } from "../src/bridge/tasks.ts";

test("a worklist summary keeps the open total and blockers outside its capped rows, but never shows closed tasks", () => {
	const summary = summariseWorklist({ open: 30, items: [
		{ id: "343", subject: "already finished", state: "completed" },
		{ id: "344", subject: "abandoned", state: "cancelled" },
		{ id: "345", subject: "  retest\n the   patch ", state: "in_progress", blockedBy: ["123", "not an id", 78] },
		{ id: "T#346", subject: "not a decimal id", state: "pending" },
		...Array.from({ length: 29 }, (_, i) => ({ id: String(347 + i), subject: "queued", state: "pending" })),
	] });
	assert.equal(summary?.open, 30);
	assert.equal(summary?.done, 0);
	assert.equal(summary?.items.length, 20);
	assert.deepEqual(summary?.items[0], { id: "345", subject: "retest the patch", state: "in_progress", blockedBy: ["123"] });
	assert.equal(summary?.items[1]?.id, "347");
	assert.deepEqual(summariseWorklist({ open: 0, items: [] }), { open: 0, done: 0, items: [] });
	assert.equal(summariseWorklist({ open: -1, items: [] }), undefined);
	assert.equal(summariseWorklist({ open: 1, items: null }), undefined);
});

test("Worklist counts must partition the open total; an invalid breakdown does not discard the list", () => {
	const snapshot = (breakdown: unknown) => summariseWorklist({ open: 7, items: [], breakdown });
	const valid = { inProgress: 2, pending: 3, blocked: 2 };
	assert.deepEqual(snapshot({ ...valid, extra: "ignored" })?.breakdown, valid);
	for (const bad of [null, {}, { ...valid, blocked: 1 }, { ...valid, pending: 6, blocked: -1 },
		{ ...valid, pending: 3.5, blocked: 1.5 }, { ...valid, pending: "3" }]) {
		assert.deepEqual(snapshot(bad), { open: 7, items: [], done: 0 });
	}
});

test("Worklist details are separate, limited to preview rows, and validate identities and blockers", () => {
	const createdAt = "2026-12-18T10:20:00.000Z";
	const summary = summariseWorklist({ open: 1, items: [{ id: "7", subject: "Prepare notes", state: "pending", blockedBy: ["4"] }], details: [
		{ id: "6", createdAt, description: "not in preview" },
		{ id: "7", createdAt, updatedAt: createdAt, creator: "@private-session", description: "First\nSecond " + "x".repeat(2100), waiting: [
			{ id: "8", subject: "unrelated", state: "pending", assignee: "self" },
			{ id: "4", subject: "Dependency", state: "cancelled", assignee: "@private-session" },
		], moreBlockers: true },
	] });
	assert.deepEqual(summary?.items, [{ id: "7", subject: "Prepare notes", state: "pending", blockedBy: ["4"] }]);
	const detail = summary?.details?.[0];
	assert.equal(summary?.details?.length, 1);
	assert.equal(detail?.createdAt, createdAt);
	assert.equal(detail?.description?.length, 2000);
	assert.match(detail?.description ?? "", /^First\nSecond .*…$/s);
	assert.deepEqual(detail?.waiting, [{ id: "4", subject: "Dependency", state: "cancelled" }]);
	assert.doesNotMatch(JSON.stringify(detail), /private-session|updatedAt|moreBlockers/);
});
