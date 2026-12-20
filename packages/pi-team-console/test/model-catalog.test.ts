import assert from "node:assert/strict";
import test from "node:test";
import { createModelCatalogRefresher } from "../src/bridge/model-catalog.ts";

test("concurrent model requests share an online refresh, but the next request gets a fresh catalog", async () => {
	const signal = new AbortController().signal;
	const refresh = createModelCatalogRefresher(() => signal);
	let calls = 0;
	const catalog = {
		async refresh(strategy?: "online" | "offline" | "online-if-uncached") {
			assert.equal(this, catalog);
			assert.equal(strategy, "online");
			calls++;
		},
	};
	assert.deepEqual(await Promise.all([refresh(catalog), refresh(catalog)]), [true, true]);
	assert.equal(calls, 1);
	assert.equal(await refresh(catalog), true);
	assert.equal(calls, 2);
});

test("an unavailable or failed refresh falls back to the snapshot", async () => {
	const refresh = createModelCatalogRefresher();
	assert.equal(await refresh({}), false);
	assert.equal(await refresh({ refresh: async () => { throw new Error("test provider failure"); } }), false);
});

test("the deadline releases the caller even if the provider does not settle", { timeout: 1000 }, async () => {
	const controller = new AbortController();
	const refresh = createModelCatalogRefresher(() => controller.signal);
	let start!: () => void;
	const started = new Promise<void>((resolve) => { start = resolve; });
	const result = refresh({ refresh: () => {
		start();
		return new Promise<void>(() => {});
	} });
	await started;
	controller.abort();
	assert.equal(await result, false);
});
