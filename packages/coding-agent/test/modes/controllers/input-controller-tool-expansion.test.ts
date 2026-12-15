import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { cfgDisplayToolActivity } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { createInputContext } from "../../helpers/tcodingagen16";

describe("InputController tool output expansion", () => {
	it("flips the reactive expansion flag without emitting a status notice", () => {
		const { ctx } = createInputContext({ ctx: { toolActivity: "detailed", toolOutputExpanded: false } });
		const controller = new InputController(ctx);

		controller.toggleToolOutputExpansion();
		expect(ctx.toolOutputExpanded).toBe(true);
		expect(ctx.showStatus).not.toHaveBeenCalled();

		controller.toggleToolOutputExpansion();
		expect(ctx.toolOutputExpanded).toBe(false);
		expect(ctx.showStatus).not.toHaveBeenCalled();
	});

	it("does not expand hidden tool activity and explains how to show it", () => {
		const { ctx } = createInputContext({ ctx: { toolActivity: "hidden", toolOutputExpanded: false } });
		new InputController(ctx).toggleToolOutputExpansion();
		expect(ctx.toolOutputExpanded).toBe(false);
		expect(ctx.showStatus).toHaveBeenCalledTimes(1);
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
