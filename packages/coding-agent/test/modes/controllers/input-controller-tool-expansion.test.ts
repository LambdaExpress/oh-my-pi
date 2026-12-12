import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { cfgDisplayToolActivity } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { createInputContext } from "../../helpers/tcodingagen16";

describe("InputController tool output expansion", () => {
	it.each([
		["flips the reactive expansion flag", "detailed", true],
		["does not expand hidden tool activity", "hidden", false],
	] as const)("%s", (_name, toolActivity, expanded) => {
		const { ctx } = createInputContext({ ctx: { toolActivity, toolOutputExpanded: false } });
		new InputController(ctx).toggleToolOutputExpansion();
		expect(ctx.toolOutputExpanded).toBe(expanded);
	});
});

describe("InputController tool activity cycle", () => {
	it("cycles tool activity and folds expanded output while persisting the selected mode", () => {
		const settings = Settings.isolated();
		const { ctx } = createInputContext({ ctx: { toolActivity: "detailed", settings } });
		const controller = new InputController(ctx);

		for (const mode of ["concise", "hidden", "detailed"] as const) {
			ctx.toolOutputExpanded = true;
			controller.cycleToolActivity();
			expect(ctx.toolActivity).toBe(mode);
			expect(cfgDisplayToolActivity.get(settings)).toBe(mode);
			expect(ctx.toolOutputExpanded).toBe(false);
		}
	});
});
