import * as path from "node:path";
import { type SummaryResult, summarizeCodeAsync } from "@oh-my-pi/pi-natives";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import { isMarkdownPath } from "../utils/lang-from-path";
import type { ToolSession } from "../sdk";
import { type FileDisplayMode, resolveFileDisplayMode } from "../utils/file-display-mode";
import { ensureGrammar } from "../utils/grammars";
import { countTextLines } from "./read-format";
import { formatReadSummary } from "./details/read";
import { throwIfAborted } from "./tool-errors";
import { getToolConversationState } from "./tool-state";
import {
	cfgReadSummarizeMinBodyLines,
	cfgReadSummarizeMinCommentLines,
	cfgReadSummarizeMinTotalLines,
	cfgReadSummarizeUnfoldLimit,
	cfgReadSummarizeUnfoldUntil,
} from "./settings";

// Content-keyed, bounded per-conversation memo; unusable summaries retain no native source segments.
const SUMMARY_CACHE_MAX = 48;
export interface ReadSummaryAttempt {
	summary: SummaryResult | null;
	/** Complete explanation when the C# declaration view cannot be produced. */
	unavailable?: string;
}
const NO_SUMMARY: ReadSummaryAttempt = { summary: null };
export const MAX_SUMMARY_BYTES = 2 * 1024 * 1024;
export const MAX_SUMMARY_LINES = 20_000;
/** Prose skips summarization unless read.summarize.prose opts it in. */
export function isProseSummaryPath(filePath: string): boolean {
	return isMarkdownPath(filePath) || path.extname(filePath).toLowerCase() === ".txt";
}

export function routeReadThroughBridge(
	session: ToolSession,
	absolutePath: string,
	options?: { line?: number; limit?: number },
): Promise<string> | undefined {
	const bridge = session.getClientBridge?.();
	if (!bridge?.capabilities.readTextFile || !bridge.readTextFile) return undefined;
	return bridge.readTextFile({ path: absolutePath, ...options });
}
/**
 * Structural summary attempt for `absolutePath`. Unavailable C# declaration
 * views explain why the caller must return a source excerpt instead.
 * `diskText` lets a caller that already read the file
 * hand those bytes over instead of forcing a second read; an ACP bridge still
 * wins, since the editor's buffer is the source of truth. `languagePath`
 * overrides only parser-language inference (speculative reads pass the
 * requested lexical path while reading the resolved target); bytes and cache
 * identity stay on `absolutePath`.
 */
export async function trySummarize(
	session: ToolSession,
	absolutePath: string,
	fileSize: number,
	signal?: AbortSignal,
	diskText?: string,
	languagePath?: string,
	/** Protocol-rendered text is authoritative, not an editor buffer for its incidental backing file. */
	skipBridge = false,
): Promise<ReadSummaryAttempt> {
	const summaryPath = languagePath ?? absolutePath;
	const csharp = path.extname(summaryPath).toLowerCase() === ".cs";
	const unavailable = (reason: string): ReadSummaryAttempt =>
		csharp
			? {
					summary: null,
					unavailable: `C# declarations-only summary unavailable: ${reason.replace(/\.+$/, "")}. Showing a source excerpt instead; executable bodies may be included and declarations may be omitted. Use explicit :start-end or :raw for source text.`,
				}
			: NO_SUMMARY;
	if (fileSize > MAX_SUMMARY_BYTES) return unavailable("the source exceeds the 2 MiB parser limit");

	try {
		throwIfAborted(signal);
		const bridgePromise = skipBridge ? undefined : routeReadThroughBridge(session, absolutePath);
		const readDisk = async () => diskText ?? (await Bun.file(absolutePath).text());
		const code = bridgePromise !== undefined ? await bridgePromise.catch(readDisk) : await readDisk();
		throwIfAborted(signal);
		const lineCount = countTextLines(code);
		if (lineCount > MAX_SUMMARY_LINES) return unavailable("the source exceeds the 20,000-line parser limit");
		if (!csharp && lineCount < cfgReadSummarizeMinTotalLines.get(session.settings)) return NO_SUMMARY;
		if (code.length === 0) return NO_SUMMARY;

		const folds = {
			minBodyLines: cfgReadSummarizeMinBodyLines.get(session.settings),
			minCommentLines: cfgReadSummarizeMinCommentLines.get(session.settings),
			unfoldUntilLines: cfgReadSummarizeUnfoldUntil.get(session.settings),
			unfoldLimitLines: cfgReadSummarizeUnfoldLimit.get(session.settings),
		};
		const cache = (getToolConversationState(session).summaryParses ??= new LRUCache<string, ReadSummaryAttempt>({
			max: SUMMARY_CACHE_MAX,
		}));
		const cacheKey = `${absolutePath}\0${summaryPath}\0${Bun.hash(code)}\0${Object.values(folds).join(",")}`;
		const memoized = cache.get(cacheKey);
		if (memoized !== undefined) return memoized;
		if (!(await ensureGrammar(csharp ? { lang: "csharp" } : { path: summaryPath }))) {
			return unavailable("the grammar is not installed and could not be downloaded");
		}
		throwIfAborted(signal);
		const result = await summarizeCodeAsync({
			code,
			path: summaryPath,
			lang: csharp ? "csharp" : undefined,
			...folds,
		});
		const attempt = result.parsed
			? result.elided || csharp
				? { summary: result }
				: NO_SUMMARY
			: unavailable("the source could not be parsed without syntax errors");
		cache.set(cacheKey, attempt);
		return attempt;
	} catch (error) {
		throwIfAborted(signal);
		return unavailable(error instanceof Error ? error.message : String(error));
	}
}

/** Format a structural summary with the actual row-prefix mode used by this source. */
export function renderSummary(session: ToolSession, summary: SummaryResult, displayModeOverride?: FileDisplayMode) {
	const displayMode = displayModeOverride ?? resolveFileDisplayMode(session);
	return { ...formatReadSummary(displayMode, summary), rowPrefixes: displayMode.hashLines || displayMode.lineNumbers };
}
