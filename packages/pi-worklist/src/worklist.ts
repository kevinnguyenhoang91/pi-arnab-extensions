import type { DatabaseSync } from "node:sqlite";
import type { CreateOptions, ListOptions, Person, UpdateOptions, Worklist } from "./api.ts";
import { openDatabase, transaction } from "./database.ts";
import { bindingStamp, currentOwner, reconcile, type Resolver } from "./identity.ts";
import { drainNotices, hasNotices } from "./notifications.ts";
import { consoleSummary, listTasks } from "./query.ts";
import { ChangeSet, detail } from "./tasks.ts";

/** One session per handle. Resolve the optional team integration outside SQLite transactions. */
export class LocalWorklist implements Worklist {
	private readonly db: DatabaseSync;
	private readonly path: string;
	private readonly session: string;
	private readonly resolve: Resolver;
	private closed = false;
	private delivering = false;

	constructor(path: string, session: string, resolve: Resolver = async () => undefined) {
		this.db = openDatabase(path);
		this.path = path;
		this.session = session;
		this.resolve = resolve;
	}
	close(): void {
		if (!this.closed) this.db.close();
		this.closed = true;
	}
	private async identities(ids: string[]) {
		const stamp = bindingStamp(this.db, this.session);
		const resolved = await this.resolve(ids).catch(() => { throw new Error("Could not verify the team registration. Try again."); });
		if (this.closed) throw new Error("The session changed. Try again in the current session.");
		// Call this only under BEGIN IMMEDIATE. A delayed lookup cannot take a registration
		// back from a newer session. Unrelated agents joining do not invalidate a stable self.
		const bind = () => {
			const latest = bindingStamp(this.db, this.session);
			const moved = latest.newest !== stamp.newest && resolved?.self && this.db.prepare(
				"SELECT 1 FROM bindings WHERE id > ? AND (session = ? OR agent = ?) LIMIT 1",
			).get(stamp.newest, this.session, resolved.self.agentId);
			if (moved || latest.current !== stamp.current) {
				const owner = currentOwner(this.db, this.session);
				if (!resolved?.self || owner.key !== resolved.self.agentId || owner.name !== resolved.self.name) {
					throw new Error("Team identity changed during lookup. Try again.");
				}
			}
			return reconcile(this.db, this.session, resolved?.self);
		};
		return { resolved, bind };
	}
	async refreshIdentity(): Promise<void> {
		const { resolved, bind } = await this.identities([]);
		if (!resolved) return;
		const owner = currentOwner(this.db, this.session);
		if (resolved.self ? owner.key === resolved.self.agentId && owner.name === resolved.self.name : owner.name === null) return;
		transaction(this.db, bind);
	}
	private async decorate(people: Person[]): Promise<void> {
		const ids = [...new Set(people.flatMap((p) => p.agentId ? [p.agentId] : []))];
		if (!ids.length) return;
		const current = await this.resolve(ids).catch(() => undefined);
		if (!current) return;
		const peers = new Map(current.agents.map((entry) => [entry.agentId, entry]));
		for (const p of people) {
			const match = p.agentId && peers.get(p.agentId);
			if (!match) continue;
			p.name = match.name;
			if (match.alias) p.alias = match.alias;
		}
	}
	private async change(options: CreateOptions | UpdateOptions) {
		const ids = options.assignee && options.assignee !== "self" ? [options.assignee] : [];
		const { resolved, bind } = await this.identities(ids);
		return transaction(this.db, () => {
			const changes = new ChangeSet(this.db, bind(), resolved?.agents ?? []);
			return "taskId" in options ? changes.update(options) : changes.create(options);
		});
	}
	create(options: CreateOptions) { return this.change(options); }
	update(options: UpdateOptions) { return this.change(options); }
	async get(id: number, history = false) {
		await this.refreshIdentity();
		const result = transaction(this.db, () => detail(this.db, currentOwner(this.db, this.session), id, history), false);
		const actors = [result.createdBy, result.assignee, result.completedBy, result.cancelledBy];
		await this.decorate(actors.filter((actor) => actor !== undefined));
		return result;
	}
	async list(options: ListOptions = {}) {
		await this.refreshIdentity();
		const result = await listTasks(this.db, this.path, currentOwner(this.db, this.session), options);
		await this.decorate(result.tasks.flatMap((t) => t.assignee ? [t.assignee] : []));
		return result;
	}
	summary() {
		return transaction(this.db, () => consoleSummary(this.db, currentOwner(this.db, this.session)), false);
	}
	version(): string {
		const row = this.db.prepare("SELECT data_version, total_changes() AS local FROM pragma_data_version").get()!;
		return `${row.data_version}:${row.local}`;
	}
	async drain(send: (id: number, body: string) => void): Promise<void> {
		if (this.delivering || this.closed || !hasNotices(this.db, this.session)) return;
		this.delivering = true;
		try {
			// Revalidate a moved or replaced registration before claiming its deliveries.
			// Idle sessions without mail do not need a registry read or SQLite write lock.
			await this.refreshIdentity();
			if (!this.closed) drainNotices(this.db, this.session, send);
		} finally { this.delivering = false; }
	}
}
