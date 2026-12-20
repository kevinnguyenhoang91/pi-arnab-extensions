// Keep arbitrary JavaScript regular expressions off the agent's main thread. Stream rows
// from one read-only snapshot rather than cloning the full history into a worker.
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";

const { path, sql, params, limit, pattern } = workerData;
let regex;
try { regex = new RegExp(pattern, "iu"); }
catch { parentPort.postMessage(null); }
if (regex) {
	const db = new DatabaseSync(path, { readOnly: true });
	try {
		db.exec("PRAGMA busy_timeout = 1000");
		const matches = [];
		for (const { description, ...row } of db.prepare(sql).iterate(...params)) {
			if (!regex.test(row.subject) && !regex.test(description)) continue;
			matches.push(row);
			if (matches.length > limit) break;
		}
		parentPort.postMessage(matches);
	} finally { db.close(); }
}
