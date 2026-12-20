import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { type TestContext } from "node:test";

// @ts-expect-error The browser modules are plain JavaScript without type declarations.
import { createAgentActions } from "../web/agent-actions.js";
// @ts-expect-error The browser modules are plain JavaScript without type declarations.
import { createLayoutEditor } from "../web/layout-editor.js";
// @ts-expect-error The browser modules are plain JavaScript without type declarations.
import { layoutLabel, newLayoutGroup, placeLayoutAgent, projectLayoutDraft, reorderLayoutGroup, setLayoutLead } from "../web/layout-draft.js";

const page = readFileSync(new URL("../web/index.html", import.meta.url), "utf8");
type Agent = { id: string; label: string; teams: string[] };
type Group = { id: string; label: string; members: string[]; lead?: string; includeTeam?: string };
const a = { id: "b7526ec2-2211-4306-8bb2-31ea02b56d8f", label: "Finch <b>fixture</b>", teams: ["forest"] };
const b = { id: "02740148-c6b8-42a3-9054-b7572e52287e", label: "Robin", teams: ["garden", "forest"] };
const c = { id: "92bf8216-548b-4acc-bdc4-1cae659f8141", label: "Wren", teams: [] };
const agents = [a, b, c];
const grove: Group = { id: "grove", label: "Grove", members: [], includeTeam: "forest" };
const glade: Group = { id: "glade", label: "Glade", members: [a.id], lead: a.id, includeTeam: "garden" };
const shade: Group = { id: "shade", label: "Shade", members: [], includeTeam: "forest" };
const makeDraft = () => ({ revision: "revision-1", groups: [grove, glade], agents });
const openPacket = { type: "layoutEdit", action: "open" };

test("preview places an explicit UUID first, then uses configured group order for team rules", () => {
	const placement = (groups: Group[]) => {
		const projection = projectLayoutDraft(groups, agents);
		const read = (rows: { agent: Agent; explicit: boolean }[]) => rows.map(({ agent, explicit }) => [agent.id, explicit]);
		return [...projection.sections.map(({ rows }: { rows: { agent: Agent; explicit: boolean }[] }) => read(rows)), read(projection.other)];
	};
	assert.deepEqual(placement([grove, glade, shade]), [[[b.id, false]], [[a.id, true]], [], [[c.id, false]]]);
	const reordered = reorderLayoutGroup([grove, glade, shade], glade.id, grove.id);
	assert.deepEqual(reordered.map(({ id }: Group) => id), [glade.id, grove.id, shade.id]);
	assert.deepEqual(placement(reordered), [[[a.id, true], [b.id, false]], [], [], [[c.id, false]]]);
	const cleared = placeLayoutAgent(reordered, a.id, null);
	assert.deepEqual(cleared[0], { id: "glade", label: "Glade", members: [], includeTeam: "garden" });
	assert.deepEqual(placement(cleared), [[[b.id, false]], [[a.id, false]], [], [[c.id, false]]]);
	assert.deepEqual(glade.members, [a.id]);
	assert.equal(glade.lead, a.id);
});

test("moving a lead clears the old lead; replacing and removing leads keep ordinary membership", () => {
	const moved = placeLayoutAgent([grove, glade], a.id, grove.id);
	assert.deepEqual(moved[0], { ...grove, members: [a.id] });
	assert.equal(moved[1].lead, undefined);
	assert.deepEqual(moved[1].members, []);
	const promoted = setLayoutLead([glade], glade.id, b.id);
	assert.deepEqual(promoted, [{ ...glade, members: [a.id, b.id], lead: b.id }]);
	const demoted = setLayoutLead(promoted, glade.id, null);
	assert.equal(demoted[0].lead, undefined);
	assert.deepEqual(demoted[0].members, [a.id, b.id]);
	assert.deepEqual(placeLayoutAgent(demoted, a.id, "unknown"), demoted);
});

test("new groups have safe unique IDs even for duplicate long and non-ASCII names", () => {
	assert.equal(layoutLabel("  Grove of <Finches>  "), "Grove of <Finches>");
	assert.equal(layoutLabel("f\u202e"), null);
	assert.equal(layoutLabel("x".repeat(65)), null);
	const group = newLayoutGroup([grove], "Grove");
	assert.deepEqual(group, { id: "grove-2", label: "Grove", members: [] });
	assert.equal(newLayoutGroup([], "光").id, "group");
	const long = newLayoutGroup([], "x".repeat(64));
	const second = newLayoutGroup([long], long.label);
	assert.equal(second.id.length, 64);
	assert.match(second.id, /-2$/);
});

// Run the real browser controllers against the actual markup IDs without a DOM dependency.
function setup(t: TestContext) {
	let activeElement: Element | null = null;
	class Element extends EventTarget {
		attributes = new Map<string, string>();
		dataset: Record<string, string> = {};
		open = false;
		disabled = false;
		textContent = "";
		value = "";
		children: Element[] = [];
		id: string;
		hidden: boolean;
		constructor(id: string, hidden = false) { super(); this.id = id; this.hidden = hidden; }
		setAttribute(name: string, value: string) { this.attributes.set(name, value); }
		replaceChildren(...children: Element[]) { this.children = children; }
		append(...children: Element[]) { this.children.push(...children); }
		focus() { activeElement = this; }
		getClientRects() { return this.hidden ? [] : [{}]; }
		getBoundingClientRect() { return { top: 10, height: 20 }; }
		showModal() { this.open = true; }
		close() { this.open = false; }
		contains(target: Element): boolean { return target === this || this.children.some((c) => c.contains(target)); }
		set innerHTML(_value: string) { assert.fail("layout values must not be treated as markup"); }
	}
	const elements = new Map([...page.matchAll(/<[^<>]*\bid="([\w-]+)"[^<>]*>/g)]
		.map(([markup, id]) => [id!, new Element(id!, /\shidden\b/.test(markup))]));
	const el = (id: string) => {
		const node = elements.get(id);
		assert.ok(node, `page lacks #${id}`);
		return node;
	};
	el("agent-actions").append(el("agent-actions-toggle"), el("agent-actions-menu"));
	el("agent-actions-menu").append(el("layout-edit-open"));
	const doc = Object.assign(new EventTarget(), { getElementById: el, createElement: (tag: string) => new Element(tag) });
	Object.defineProperty(doc, "activeElement", { get: () => activeElement });
	Object.defineProperty(globalThis, "document", { configurable: true, value: doc });
	Object.defineProperty(globalThis, "getComputedStyle", { configurable: true, value: () => ({ visibility: "visible" }) });
	const sent: object[] = [];
	const toasts: string[] = [];
	let connected = true;
	const send = (msg: object) => connected && (sent.push(structuredClone(msg)), true);
	const toast = (message: string) => toasts.push(message);
	const actions = createAgentActions();
	const editor = createLayoutEditor(send, toast, actions);
	t.after(() => {
		editor.reset();
		Reflect.deleteProperty(globalThis, "document");
		Reflect.deleteProperty(globalThis, "getComputedStyle");
	});
	const trigger = (target: string | Element, type: string, fields: object = {}) =>
		(typeof target === "string" ? el(target) : target).dispatchEvent(Object.assign(new Event(type, { cancelable: true }), fields));
	const click = (target: string | Element) => trigger(target, "click");
	const key = (id: string, key: string) => trigger(id, "keydown", { key });
	const find = (predicate: (node: Element) => boolean): Element => {
		function walk(node: Element): Element | undefined {
			if (predicate(node)) return node;
			for (const child of node.children) {
				const found = walk(child);
				if (found) return found;
			}
		}
		const found = walk(el("layout-edit-preview"));
		assert.ok(found, "expected preview control");
		return found;
	};
	const labeled = (label: string) => find((node) => node.attributes.get("aria-label") === label);
	const receive = (message: { enabled?: boolean; draft?: ReturnType<typeof makeDraft>; error?: string; saved?: true } = {}) => editor.receive({ type: "layoutEdit", enabled: true, ...message });
	const open = () => { click("agent-actions-toggle"); click("layout-edit-open"); };
	return { el, find, labeled, click, key, trigger, open, receive, sent, toasts, focused: () => activeElement,
		disconnected: () => { editor.disconnected(); }, reset: () => { editor.reset(); }, socket: (open: boolean) => { connected = open; } };
}

test("Agents menu appears with the layout capability and keeps keyboard focus on its item", (t) => {
	const ui = setup(t);
	const focusId = () => ui.focused()?.id;
	assert.equal(ui.el("agent-actions").hidden, true);
	ui.receive();
	assert.equal(ui.el("agent-actions").hidden, false);
	ui.key("agent-actions-toggle", "ArrowDown");
	assert.equal(focusId(), "layout-edit-open");
	ui.key("layout-edit-open", "ArrowDown");
	assert.equal(focusId(), "layout-edit-open");
	ui.key("layout-edit-open", "Escape");
	assert.equal(focusId(), "agent-actions-toggle");
	ui.key("agent-actions-toggle", "ArrowUp");
	assert.equal(focusId(), "layout-edit-open");
	ui.key("layout-edit-open", "Tab");
	assert.equal(ui.el("agent-actions-menu").hidden, true);
	ui.receive({ enabled: false });
	assert.equal(ui.el("agent-actions").hidden, true);
	assert.deepEqual(ui.sent, []);
});

test("draft controls support adding, renaming, reordering, moving and leading without sending; save errors retain the draft", (t) => {
	const ui = setup(t);
	const draft = makeDraft();
	ui.receive({ draft }); // A snapshot without a matching open must not load a draft.
	ui.open();
	assert.equal(ui.el("layout-edit-preview").children.length, 0);
	assert.equal(ui.focused()?.id, "layout-edit-cancel");
	ui.receive({ draft });
	assert.equal(ui.find((node) => node.id === "strong" && node.textContent === a.label).textContent, a.label);
	ui.el("layout-edit-new-name").value = "New group";
	ui.trigger("layout-edit-add", "submit");
	assert.equal(ui.el("layout-edit-save").disabled, true, "untagged groups need members before saving");
	ui.click(ui.labeled("Rename New group"));
	const rename = ui.find((el) => el.id === "layout-edit-rename-name");
	rename.value = "Hill <fixture>";
	ui.trigger(ui.find((el) => el.children.some((child) => child.children.includes(rename))), "submit");
	ui.click(ui.labeled("Move Hill <fixture> up"));
	ui.click(ui.labeled("Move Hill <fixture> up"));
	assert.equal(ui.focused()?.attributes.get("aria-label"), "Move Hill <fixture> down");
	const picker = ui.labeled(`Move ${a.label} to a group`);
	picker.value = "new-group";
	ui.trigger(picker, "change");
	assert.equal(ui.el("layout-edit-save").disabled, true, "browsing select options does not commit a move");
	ui.click(ui.labeled(`Move ${a.label} to the selected destination`));
	assert.equal(ui.focused()?.attributes.get("aria-label"), `Move ${a.label} to a group`);
	ui.click(ui.labeled(`Set as lead: ${a.label}`));
	ui.click(ui.labeled(`Remove lead: ${a.label}`));
	assert.deepEqual(ui.sent, [openPacket]);
	ui.click("layout-edit-save");
	ui.click("layout-edit-save");
	assert.deepEqual(ui.sent, [openPacket, { type: "layoutEdit", action: "save", revision: draft.revision, groups: [
		{ id: "new-group", label: "Hill <fixture>", members: [a.id] },
		grove,
		{ id: "glade", label: "Glade", members: [], includeTeam: "garden" },
	] }]);
	assert.deepEqual(draft.groups, [grove, glade]);
	assert.equal(draft.groups[1]!.lead, a.id, "the original hub snapshot was not edited");
	ui.receive({ error: "Try again <later>" });
	assert.equal(ui.el("layout-edit-feedback").textContent, "Try again <later>");
	assert.equal(ui.el("layout-edit-dialog").open, true);
	ui.click("layout-edit-save");
	ui.receive({ saved: true });
	assert.equal(ui.el("layout-edit-dialog").open, false);
	assert.equal(ui.el("layout-edit-preview").children.length, 0);
	assert.equal(ui.focused()?.id, "agent-actions-toggle");
});

test("drop only edits the draft; clearing explicit placement reflects the actual matching team rule", (t) => {
	const ui = setup(t);
	ui.receive();
	ui.open();
	ui.receive({ draft: makeDraft() });
	const [first, second] = ui.el("layout-edit-preview").children;
	assert.ok(first && second);
	const groupHandle = second.children[0]!.children[0]!;
	const dataTransfer = { setData(_type: string, value: string) { assert.equal(value, "group"); } };
	ui.trigger(groupHandle, "dragstart", { dataTransfer });
	assert.equal(ui.trigger(first, "dragover", { clientY: 10, dataTransfer }), false);
	ui.trigger(first, "drop", { clientY: 10, dataTransfer });
	assert.match(ui.el("layout-edit-feedback").textContent, /Glade.*group 1/);
	const [gladeCard, , other] = ui.el("layout-edit-preview").children;
	assert.ok(gladeCard && other);
	const agentHandle = gladeCard.children.find((child) => child.id === "ul")?.children[0]?.children[0];
	assert.ok(agentHandle);
	ui.trigger(agentHandle, "dragstart", { dataTransfer: { setData(_type: string, value: string) { assert.equal(value, "agent"); } } });
	ui.trigger(other, "drop");
	assert.equal(ui.el("layout-edit-feedback").textContent, `${a.label} is in Grove (team rule).`);
	assert.deepEqual(ui.sent, [openPacket]);
});

test("abandoned opens, disconnection, permission loss and sign-out cannot replay or expose a draft", (t) => {
	const ui = setup(t);
	ui.receive();
	ui.open();
	ui.click("layout-edit-cancel");
	ui.open();
	ui.receive({ draft: makeDraft() });
	assert.equal(ui.el("layout-edit-workspace").hidden, true);
	assert.deepEqual(ui.sent, [openPacket]);
	ui.socket(false);
	ui.click("layout-edit-retry");
	assert.match(ui.el("layout-edit-feedback").textContent, /Not connected/);
	ui.socket(true);
	ui.click("layout-edit-retry");
	ui.receive({ draft: makeDraft() });
	ui.click("layout-edit-save");
	ui.disconnected();
	assert.equal(ui.el("layout-edit-preview").children.length, 0);
	assert.match(ui.el("layout-edit-feedback").textContent, /Nothing was resent/);
	ui.receive();
	assert.equal(ui.el("layout-edit-save").disabled, true, "revisions are socket-bound");
	ui.click("layout-edit-save");
	assert.equal(ui.sent.length, 3);
	ui.receive({ enabled: false });
	assert.equal(ui.el("layout-edit-dialog").open, false);
	assert.equal(ui.el("layout-edit-preview").children.length, 0);
	ui.receive();
	ui.open();
	ui.receive({ draft: makeDraft() });
	ui.reset();
	assert.equal(ui.el("layout-edit-dialog").open, false);
	assert.equal(ui.el("layout-edit-preview").children.length, 0);
	assert.equal(ui.el("agent-actions").hidden, true);
});
