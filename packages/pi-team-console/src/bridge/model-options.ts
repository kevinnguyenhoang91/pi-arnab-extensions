import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { isThinkingLevel, parseModelPreset, type ModelOption, type ModelPreset } from "../model-picker.ts";

type Model = NonNullable<ExtensionContext["model"]>;

export function modelRef(model: { provider: string; id: string }): string {
	return `${model.provider}/${model.id}`;
}

export function currentPreset(model: ExtensionContext["model"], thinking: unknown): ModelPreset | undefined {
	return model && parseModelPreset({ ref: modelRef(model), ...(isThinkingLevel(thinking) ? { thinking } : {}) });
}

/** The models this session can select: the authenticated set OMP's own model selection sees. */
export function pickerModels(ctx: Pick<ExtensionContext, "models">): Model[] {
	return ctx.models.list();
}

/** `off`, then the efforts the model declares; a model without reasoning offers only `off`. */
export function thinkingLevels(model: Model): ModelOption["thinkingLevels"] {
	if (!model.reasoning) return ["off"];
	return ["off", ...(model.thinking?.efforts ?? [])].filter(isThinkingLevel);
}

export function modelOption(model: Model): ModelOption | undefined {
	const ref = modelRef(model);
	if (!parseModelPreset({ ref })) return;
	return { ref, provider: model.provider, id: model.id, ...(model.name ? { name: model.name.slice(0, 120) } : {}), thinkingLevels: thinkingLevels(model) };
}
