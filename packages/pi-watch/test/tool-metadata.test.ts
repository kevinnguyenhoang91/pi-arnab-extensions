import assert from "node:assert/strict";
import test from "node:test";

import watchExtension from "../src/index.ts";

test("every watch tool declares the approval tier of what it does", () => {
	const tools: Array<{ name: string; approval?: string; description: string }> = [];
	const pi = {
		events: { on: () => () => {} },
		registerMessageRenderer() {},
		on() {},
		registerTool(definition: { name: string; approval?: string; description: string }) {
			tools.push(definition);
		},
	};
	watchExtension(pi as any);

	assert.deepEqual(Object.fromEntries(tools.map(({ name, approval }) => [name, approval])), {
		watch_create_poll: "exec",
		watch_create_stream: "exec",
		watch_list: "read",
		watch_inspect: "read",
		watch_tail: "read",
		watch_pause: "write",
		watch_resume: "write",
		watch_remove: "write",
		watch_export: "write",
	});
	for (const tool of tools) assert.ok(tool.description.trim(), `${tool.name} needs a description`);
});
