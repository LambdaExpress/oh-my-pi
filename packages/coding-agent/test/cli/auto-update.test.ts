import { describe, expect, it } from "bun:test";
import {
	type AutoUpdateState,
	describeAutoUpdate,
	RETRY_AFTER_MS,
	shouldStartWorker,
} from "@oh-my-pi/pi-coding-agent/cli/auto-update";
import type { VersionUpdate } from "@oh-my-pi/pi-coding-agent/modes/view-model/prompt/welcome";
import { VERSION } from "@oh-my-pi/pi-utils";
import { BUILD_IDENTIFIER, formatVersionWithBuild } from "../../src/release-code";

/** A version newer than the running build. */
const NEWER = "999.0.0";

describe("auto-update retry hold-off", () => {
	const finished: AutoUpdateState = { phase: "failed", target: NEWER, at: 1_000 };

	it("starts a worker without a previous run or for a newly offered version", () => {
		expect(shouldStartWorker(undefined, { version: NEWER }, 1_000)).toBe(true);
		expect(shouldStartWorker(finished, { version: "999.0.1" }, 1_001)).toBe(true);
	});

	it("holds off the same version until the previous attempt is RETRY_AFTER_MS old", () => {
		expect(shouldStartWorker(finished, { version: NEWER }, 1_000 + RETRY_AFTER_MS - 1)).toBe(false);
		expect(shouldStartWorker(finished, { version: NEWER }, 1_000 + RETRY_AFTER_MS)).toBe(true);
	});

	it("starts a newly offered build without waiting out the same-semver retry hold-off", () => {
		const prior: AutoUpdateState = { phase: "failed", target: VERSION, targetReleaseCode: 10, at: 1_000 };
		expect(shouldStartWorker(prior, { version: VERSION, releaseCode: 10 }, 1_001)).toBe(false);
		expect(shouldStartWorker(prior, { version: VERSION, releaseCode: 11 }, 1_001)).toBe(true);
	});
});

describe("auto-update banner status", () => {
	const at = 1_000;
	it.each<[AutoUpdateState, VersionUpdate | null]>([
		[
			{ phase: "checking", target: NEWER, at },
			{ phase: "updating", version: NEWER },
		],
		[
			{ phase: "downloading", version: NEWER, received: 25, total: 100, at },
			{ phase: "updating", version: NEWER, fraction: 0.25 },
		],
		[
			{ phase: "failed", target: NEWER, at },
			{ phase: "failed", version: NEWER },
		],
		[{ phase: "current", target: NEWER, at }, null],
		// An install is ready only when newer than the running build.
		[
			{ phase: "done", version: NEWER, at },
			{ phase: "ready", version: NEWER },
		],
		[{ phase: "done", version: VERSION, at }, null],
		// A run that names no version shows nothing.
		[{ phase: "checking", at }, null],
	])("maps %j to the version indicator %j", (state, expected) => {
		expect(describeAutoUpdate(state)).toEqual(expected);
	});

	it("shows a verified newer build even when its semver equals the running one", () => {
		const releaseCode = typeof BUILD_IDENTIFIER === "number" ? BUILD_IDENTIFIER + 1 : 1;
		expect(describeAutoUpdate({ phase: "done", version: VERSION, releaseCode, at })).toEqual({
			phase: "ready",
			version: formatVersionWithBuild(VERSION, releaseCode),
		});
	});
});
