// The Agents menu is shared by independently granted hub capabilities.
export function createAgentActions() {
	const $ = (id) => document.getElementById(id);
	const actions = $("agent-actions");
	const toggle = $("agent-actions-toggle");
	const menu = $("agent-actions-menu");
	const items = [$("layout-edit-open")];
	const visible = () => items.filter((item) => !item.hidden);

	function focusTrigger() {
		const back = !actions.hidden && toggle.getClientRects().length && getComputedStyle(toggle).visibility === "visible" ? toggle : $("q");
		back.focus({ preventScroll: true });
	}

	function close(focus = false) {
		menu.hidden = true;
		toggle.setAttribute("aria-expanded", "false");
		if (focus) focusTrigger();
	}

	function open(last = false) {
		const item = visible().at(last ? -1 : 0);
		if (!item) return;
		menu.hidden = false;
		toggle.setAttribute("aria-expanded", "true");
		item.focus();
	}

	toggle.addEventListener("click", () => menu.hidden ? open() : close(true));
	toggle.addEventListener("keydown", (e) => {
		if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
		e.preventDefault();
		open(e.key === "ArrowUp");
	});
	for (const item of items) {
		item.addEventListener("click", () => { if (!item.hidden) close(true); });
		item.addEventListener("keydown", (e) => {
			if (e.key === "Tab" || e.key === "Escape") {
				if (e.key === "Escape") e.preventDefault();
				close(true); // Let Tab navigate from the trigger in either direction.
				return;
			}
			if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
			e.preventDefault();
			const list = visible();
			if (!list.length) return;
			const step = e.key === "ArrowDown" ? 1 : -1;
			const i = e.key === "Home" ? 0 : e.key === "End" ? list.length - 1 : (list.indexOf(item) + step + list.length) % list.length;
			list[i].focus();
		});
	}
	for (const event of ["click", "focusin"]) {
		document.addEventListener(event, (e) => {
			if (!menu.hidden && !actions.contains(e.target)) close(items.includes(document.activeElement));
		});
	}

	return {
		setEnabled(id, enabled) {
			const item = $(id);
			const focused = document.activeElement;
			item.hidden = !enabled;
			const available = visible();
			actions.hidden = available.length === 0;
			if (actions.hidden) close(focused === toggle || items.includes(focused));
			else if (!menu.hidden && item.hidden && focused === item) available[0].focus();
		},
		focusTrigger,
	};
}
