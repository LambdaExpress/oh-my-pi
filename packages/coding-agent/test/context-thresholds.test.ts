/** Context escalation starts at its percent or token threshold, whichever comes first. */
import { describe, expect, it } from "bun:test";
import { contextColor, contextLevel } from "@oh-my-pi/pi-coding-agent/ui/status/format";

describe("contextLevel", () => {
	it("uses token thresholds for 1M windows", () => {
		expect(contextLevel(5, 1_000_000)).toBe("normal");
		expect(contextLevel(16, 1_000_000)).toBe("warning");
		expect(contextLevel(30, 1_000_000)).toBe("high");
		expect(contextLevel(60, 1_000_000)).toBe("error");
	});

	it("flips tiers exactly at the 1M token-derived boundaries", () => {
		// 150k / 1M = 15%, 270k / 1M = 27%, 500k / 1M = 50%.
		expect(contextLevel(14.9, 1_000_000)).toBe("normal");
		expect(contextLevel(15, 1_000_000)).toBe("warning");
		expect(contextLevel(26.9, 1_000_000)).toBe("warning");
		expect(contextLevel(27, 1_000_000)).toBe("high");
		expect(contextLevel(49.9, 1_000_000)).toBe("high");
		expect(contextLevel(50, 1_000_000)).toBe("error");
	});

	it("uses percent thresholds for 128k windows", () => {
		expect(contextLevel(34.9, 128_000)).toBe("normal");
		expect(contextLevel(35, 128_000)).toBe("warning");
		expect(contextLevel(59.9, 128_000)).toBe("warning");
		expect(contextLevel(60, 128_000)).toBe("high");
		expect(contextLevel(74.9, 128_000)).toBe("high");
		expect(contextLevel(75, 128_000)).toBe("error");
	});

	it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
		"keeps an unknown window %s on percent thresholds",
		window => {
			expect(contextLevel(34.9, window)).toBe("normal");
			expect(contextLevel(35, window)).toBe("warning");
			expect(contextLevel(60, window)).toBe("high");
			expect(contextLevel(75, window)).toBe("error");
		},
	);

	it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
		"never escalates from empty or non-finite usage %s",
		percent => expect(contextLevel(percent, 1_000_000)).toBe("normal"),
	);
});

describe("contextColor", () => {
	it("keeps every escalation tier distinct", () => {
		const levels = ["normal", "warning", "high", "error"] as const;
		expect(new Set(levels.map(contextColor)).size).toBe(levels.length);
	});
});
