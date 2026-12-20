// Plain ES module so the worker runs without a TypeScript loader.
import { parentPort, workerData } from "node:worker_threads";

const { pattern, limit, agents } = workerData;
let regex;
try {
	regex = new RegExp(pattern, "iu");
} catch {
	parentPort.postMessage({ invalid: true });
}
if (regex) {
	const matches = [];
	let truncated = false;
	for (const [index, agent] of agents.entries()) {
		const fields = ["name", "alias", "agent_id"].filter((field) => typeof agent[field] === "string" && regex.test(agent[field]));
		if (!fields.length) continue;
		if (matches.length === limit) {
			truncated = true;
			break;
		}
		matches.push({ index, fields });
	}
	parentPort.postMessage({ matches, truncated });
}
