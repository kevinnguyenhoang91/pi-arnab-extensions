import { parseModelPreset } from "./model-picker.ts";

export const MAX_SUBAGENT_MODELS = 6;

/** OMP's native subagent tool, whose chip lists the models its subagents ran on. */
export function isSubagentTool(name: unknown): boolean {
	return name === "task";
}

/** The effective provider/model-id a subagent reported, never the spawn argument. */
export function reportedModelRef(value: unknown): string | undefined {
	return parseModelPreset({ ref: value })?.ref;
}
