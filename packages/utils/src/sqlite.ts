/** Shared SQLite opening, error attribution, and result-code classification for persistent stores. */
import { Database } from "bun:sqlite";
import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { installSqliteLockShim } from "@oh-my-pi/pi-natives/sqlite-locks";
import { getDbBusyTimeoutMs } from "./env";
import { withFileLockSync } from "./file-lock";
import { isEnoent } from "./fs-error";
import { toError } from "./type-guards";
import * as logger from "./logger";

const BUSY_MAX_ATTEMPTS = 4;
const BUSY_BASE_DELAY_MS = 100;
const SQLITE_STORE_SUFFIXES = ["-wal", "-shm", "-journal", ""];
const SNAPSHOT_FILE = "database";
const SNAPSHOT_MANIFEST = "snapshot.json";
const SNAPSHOT_COMPARE_CHUNK = 64 * 1024;

let snapshotCompareBuffer: Buffer | undefined;

let sqliteLockShimInstalled: boolean | undefined;

/**
 * Moves this process's SQLite locks onto open-file-description locks (Linux), once.
 *
 * SQLite's POSIX record locks belong to the process, so any close of another
 * descriptor of a database or its `-shm` released them, including Bun's own file
 * APIs and the bash tool's builtins; a peer omp then unlinked the WAL under the live
 * connection (issue #15586). Call before the process opens its first database: a
 * connection opened earlier keeps POSIX locks. Returns whether the shim is active; a
 * Linux build where it cannot be installed (Bun's SQLite layout changed) logs a warning
 * once, and callers with a UI surface it.
 */
export function ensureSqliteLockShim(): boolean {
	if (sqliteLockShimInstalled === undefined) {
		sqliteLockShimInstalled = installSqliteLockShim();
		if (!sqliteLockShimInstalled && process.platform === "linux") {
			logger.warn("SQLite OFD lock shim unavailable; in-process reads of a live store can release its locks", {
				bun: Bun.version,
				issue: "https://github.com/can1357/oh-my-pi/issues/15586",
			});
		}
	}
	return sqliteLockShimInstalled;
}

/**
 * A store's identity as `dev:ino:birthtimeMs`, `null` when the path holds no
 * file, or `undefined` when the stat itself failed and no conclusion is safe.
 */
export type SqliteFileIdentity = string | null | undefined;

/** Failed openers share one recovery cohort, including differently cased Windows paths. */
const quarantineReleases = new Map<string, Set<() => void>>();

function corruptHandleKey(dbPath: string): string {
	const resolved = path.resolve(dbPath);
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** Release a cached connection after its corrupt files have been copied and before they are removed. */
export function registerSqliteQuarantineRelease(dbPath: string, release: () => void): () => void {
	const key = corruptHandleKey(dbPath);
	let releases = quarantineReleases.get(key);
	if (!releases) {
		releases = new Set();
		quarantineReleases.set(key, releases);
	}
	releases.add(release);
	return () => {
		releases.delete(release);
		if (releases.size === 0) quarantineReleases.delete(key);
	};
}

class SqliteAttemptFailure extends Error {
	readonly original: unknown;
	readonly identity: SqliteFileIdentity;
	readonly canRecover: boolean;
	readonly db?: Database;

	constructor(original: unknown, identity: SqliteFileIdentity, options: { canRecover?: boolean; db?: Database } = {}) {
		super(original instanceof Error ? original.message : String(original));
		this.original = original;
		this.identity = identity;
		this.canRecover = options.canRecover ?? true;
		this.db = options.db;
	}
}

/**
 * Identity of the file currently at `dbPath`. Quarantine moves a corrupt store
 * aside and recreates one at the same path, so a connection cached on the path
 * alone keeps writing to the unlinked inode: callers that hold a long-lived
 * handle compare this before reusing it.
 */
export function sqliteFileIdentity(dbPath: string): SqliteFileIdentity {
	try {
		const stat = fs.statSync(dbPath);
		return `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
	} catch (error) {
		return isEnoent(error) ? null : undefined;
	}
}

function closeFailedDatabase(db: Database | undefined, error: unknown, identity: SqliteFileIdentity): void {
	try {
		// close(false) leaves prepare() statements and their file handles alive.
		// Failed initializers no longer own those statements.
		db?.close(true);
	} catch (closeError) {
		const original = toError(error);
		const detail = closeError instanceof Error ? closeError.message : String(closeError);
		original.message += `; failed to close the SQLite handle: ${detail}`;
		throw new SqliteAttemptFailure(original, identity, { canRecover: false, db });
	}
}

interface SqliteRecoveryRequest {
	failure: SqliteAttemptFailure;
	options: SqliteOpenOptions;
}

type SqliteRecoveryOutcome = { ok: true } | { ok: false; error: unknown };

interface SqliteCorruptionRecovery {
	request: SqliteRecoveryRequest;
	settled: PromiseWithResolvers<SqliteRecoveryOutcome>;
	complete: PromiseWithResolvers<SqliteRecoveryOutcome>;
	outcome?: SqliteRecoveryOutcome;
}

interface SqliteOpeningState {
	key: string;
	/** Keep filesystem paths separate from the case-folded Windows cohort key. */
	dbPath: string;
	pending: number;
	callers: number;
	succeeded: boolean;
	successfulIdentity?: SqliteFileIdentity;
	recovery?: SqliteCorruptionRecovery;
	failures?: SqliteRecoveryRequest[];
	successfulIdentities?: Set<SqliteFileIdentity>;
	retainedFailedHandles?: boolean;
}

interface SqliteInitializingContext {
	key: string;
	parent: SqliteInitializingContext | undefined;
	active: boolean;
}

const openingStates = new Map<string, SqliteOpeningState>();
const initializingContext = new AsyncLocalStorage<SqliteInitializingContext>();

function joinOpeningState(key: string, dbPath: string): SqliteOpeningState {
	let state = openingStates.get(key);
	if (!state) {
		state = { key, dbPath: path.resolve(dbPath), pending: 0, callers: 0, succeeded: false };
		openingStates.set(key, state);
	}
	state.pending++;
	state.callers++;
	return state;
}

function recordOpeningFailure(state: SqliteOpeningState, failure: unknown, options: SqliteOpenOptions): void {
	if (!(failure instanceof SqliteAttemptFailure)) return;
	const request = { failure, options };
	(state.failures ??= []).push(request);
	if (options.recoverCorruption && isSqliteCorruptionError(failure.original)) {
		state.recovery ??= {
			request,
			settled: Promise.withResolvers<SqliteRecoveryOutcome>(),
			complete: Promise.withResolvers<SqliteRecoveryOutcome>(),
		};
	}
}

function recordOpeningSuccess(state: SqliteOpeningState, identity: SqliteFileIdentity): void {
	if (state.succeeded && state.successfulIdentity !== identity) {
		(state.successfulIdentities ??= new Set([state.successfulIdentity])).add(identity);
	}
	state.successfulIdentity = identity;
	state.succeeded = true;
}

function hasInitializingParent(key: string, parent: SqliteInitializingContext | undefined): boolean {
	for (let context = parent; context; context = context.parent) {
		if (context.key === key && context.active) return true;
	}
	return false;
}

function finishOpeningState(state: SqliteOpeningState): void {
	if (--state.pending !== 0) return;
	const recovery = state.recovery;
	if (!recovery) return;
	const { request } = recovery;
	let outcome: SqliteRecoveryOutcome;
	try {
		const backupPath = recoverCorruptDatabase(
			state.dbPath,
			request.failure,
			request.options,
			state,
			state.failures?.map(({ failure }) => failure),
		);
		outcome = { ok: true };
		// Descendant/synchronous opens may adopt the preserved replacement.
		// Unrelated arrivals remain queued until all original openers finish.
		recovery.outcome = outcome;
		if (backupPath !== null) request.options.onCorruptionPreserved?.(backupPath, request.failure.original);
	} catch (error) {
		outcome = { ok: false, error };
	}
	recovery.outcome = outcome;
	recovery.settled.resolve(outcome);
}

function releaseOpeningState(state: SqliteOpeningState): void {
	if (--state.callers !== 0) return;
	// A failed pre-close snapshot keeps its cohort rooted until process exit.
	// Releasing the last connection, even through GC, can destroy uncopied evidence.
	if (!state.retainedFailedHandles) openingStates.delete(state.key);
	const recovery = state.recovery;
	if (recovery?.outcome) recovery.complete.resolve(recovery.outcome);
}

function replacementFailure(state: SqliteOpeningState, failure: unknown, dbPath: string): Error {
	const error = annotateSqliteError(failure instanceof SqliteAttemptFailure ? failure.original : failure, dbPath);
	if (state.recovery) state.recovery.outcome = { ok: false, error };
	return error;
}

/** Controls opt-in replacement of an unrecoverably corrupt SQLite store. */
export interface SqliteOpenOptions {
	/**
	 * Preserve a corrupt store and its sidecars, recreate it, and run the
	 * initializer once more. Disabled by default.
	 */
	recoverCorruption?: boolean;
	/** Receives the preserved database file in its private snapshot directory before replacement initialization. */
	onCorruptionPreserved?: (backupPath: string, error: unknown) => void;
}

/**
 * Bun's multi-statement `db.run()` reports only the final statement's step
 * error (oven-sh/bun#37415), so a corrupt page hit mid-script can resurface as
 * an unrelated failure such as "no such table". When an initializer fails for
 * any other reason, a `quick_check` on the still-open handle decides whether
 * the store itself is damaged. Runs only on the failure path.
 */
function revealHiddenCorruption(db: Database | undefined, error: unknown): unknown {
	if (!db || isSqliteCorruptionError(error) || isSqliteBusyError(error)) return error;
	let detail: string;
	let code: unknown = "SQLITE_CORRUPT";
	let errno: unknown = 11;
	try {
		const rows = db.query<{ quick_check: string }, []>("PRAGMA quick_check(1)").all();
		if (rows[0]?.quick_check === "ok") return error;
		detail = `database disk image is malformed (${rows[0]?.quick_check})`;
	} catch (probeError) {
		if (!isSqliteCorruptionError(probeError)) return error;
		detail = probeError instanceof Error ? probeError.message : String(probeError);
		({ code, errno } = probeError as { code: unknown; errno?: unknown });
	}
	const original = error instanceof Error ? error.message : String(error);
	return Object.assign(new Error(`${detail}; initialization failed: ${original}`, { cause: error }), { code, errno });
}

async function openWithBusyRetries<T>(
	dbPath: string,
	initialize: (db: Database) => T | Promise<T>,
	options: SqliteOpenOptions,
	key: string,
	onInitialized?: (identity: SqliteFileIdentity) => void,
): Promise<T> {
	for (let attempt = 0; ; attempt++) {
		let db: Database | undefined;
		const identity = sqliteFileIdentity(dbPath);
		try {
			ensureSqliteLockShim();
			db = new Database(dbPath);
			// WAL recovery can bypass the busy handler; both it and retries are needed (#2421).
			db.run(`PRAGMA busy_timeout = ${getDbBusyTimeoutMs()}`);
			const context: SqliteInitializingContext = { key, parent: initializingContext.getStore(), active: true };
			try {
				const result = await initializingContext.run(context, initialize, db);
				onInitialized?.(identity);
				return result;
			} finally {
				context.active = false;
			}
		} catch (caught) {
			const error = options.recoverCorruption ? revealHiddenCorruption(db, caught) : caught;
			if (options.recoverCorruption && isSqliteCorruptionError(error)) {
				throw new SqliteAttemptFailure(error, identity, { db });
			}
			closeFailedDatabase(db, error, identity);
			if (!isSqliteBusyError(error) || attempt + 1 >= BUSY_MAX_ATTEMPTS) {
				throw new SqliteAttemptFailure(error, identity);
			}
			await Bun.sleep(BUSY_BASE_DELAY_MS * 2 ** attempt);
		}
	}
}

function openOnce<T>(
	dbPath: string,
	initialize: (db: Database) => T,
	options: SqliteOpenOptions,
	key: string,
	onInitialized?: (identity: SqliteFileIdentity) => void,
): T {
	let db: Database | undefined;
	const identity = sqliteFileIdentity(dbPath);
	try {
		ensureSqliteLockShim();
		db = new Database(dbPath);
		db.run(`PRAGMA busy_timeout = ${getDbBusyTimeoutMs()}`);
		const context: SqliteInitializingContext = { key, parent: initializingContext.getStore(), active: true };
		try {
			const result = initializingContext.run(context, initialize, db);
			onInitialized?.(identity);
			return result;
		} finally {
			context.active = false;
		}
	} catch (caught) {
		const error = options.recoverCorruption ? revealHiddenCorruption(db, caught) : caught;
		if (options.recoverCorruption && isSqliteCorruptionError(error)) {
			throw new SqliteAttemptFailure(error, identity, { db });
		}
		closeFailedDatabase(db, error, identity);
		throw new SqliteAttemptFailure(error, identity);
	}
}

interface PreservedSqliteStore {
	backupPath: string;
	suffixes: string[];
}

interface StagedSqliteStore extends PreservedSqliteStore {
	directory: string;
	complete: boolean;
}

interface SqliteRecoveryEvidence {
	staged: StagedSqliteStore | null;
	preserved: PreservedSqliteStore | null;
}

function createSqliteSnapshot(dbPath: string): StagedSqliteStore {
	const directory = `${dbPath}.recovery-${crypto.randomUUID()}`;
	fs.mkdirSync(directory, { mode: 0o700 });
	return { directory, backupPath: path.join(directory, SNAPSHOT_FILE), suffixes: [], complete: false };
}

function captureSqliteSnapshot(dbPath: string, snapshot: StagedSqliteStore): void {
	// A private, unpublished copy survives WAL truncation during strict close.
	for (const suffix of SQLITE_STORE_SUFFIXES) {
		try {
			fs.copyFileSync(`${dbPath}${suffix}`, `${snapshot.backupPath}${suffix}`, fs.constants.COPYFILE_EXCL);
			fs.chmodSync(`${snapshot.backupPath}${suffix}`, 0o600);
			snapshot.suffixes.push(suffix);
		} catch (error) {
			if (isEnoent(error) && suffix !== "") continue;
			throw error;
		}
	}
	fs.writeFileSync(path.join(snapshot.directory, SNAPSHOT_MANIFEST), JSON.stringify(snapshot.suffixes), {
		flag: "wx",
		mode: 0o600,
	});
	snapshot.complete = true;
}

function readPublishedSnapshot(directory: string): PreservedSqliteStore | null {
	try {
		if (!fs.lstatSync(directory).isDirectory()) throw new Error("SQLite recovery snapshot is not a directory");
	} catch (error) {
		if (isEnoent(error)) return null;
		throw error;
	}
	const manifestPath = path.join(directory, SNAPSHOT_MANIFEST);
	if (!fs.lstatSync(manifestPath).isFile()) throw new Error("SQLite recovery snapshot has no owned manifest");
	const manifest: unknown = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
	if (!Array.isArray(manifest)) throw new Error("SQLite recovery snapshot has an invalid manifest");
	const suffixes: string[] = [];
	const backupPath = path.join(directory, SNAPSHOT_FILE);
	for (const suffix of manifest) {
		if (typeof suffix !== "string" || !SQLITE_STORE_SUFFIXES.includes(suffix) || suffixes.includes(suffix)) {
			throw new Error("SQLite recovery snapshot has an invalid suffix set");
		}
		if (!fs.lstatSync(`${backupPath}${suffix}`).isFile()) {
			throw new Error("SQLite recovery snapshot is incomplete");
		}
		suffixes.push(suffix);
	}
	if (!suffixes.includes("")) throw new Error("SQLite recovery snapshot has no main database");
	return { backupPath, suffixes };
}

function snapshotFilesEqual(leftPath: string, rightPath: string): boolean {
	const left = fs.openSync(leftPath, "r");
	try {
		const right = fs.openSync(rightPath, "r");
		try {
			const size = fs.fstatSync(left).size;
			if (size !== fs.fstatSync(right).size) return false;
			const buffer = (snapshotCompareBuffer ??= Buffer.allocUnsafe(SNAPSHOT_COMPARE_CHUNK * 2));
			for (let position = 0; position < size;) {
				const length = Math.min(SNAPSHOT_COMPARE_CHUNK, size - position);
				const bytes = fs.readSync(left, buffer, 0, length, position);
				if (bytes === 0 || fs.readSync(right, buffer, SNAPSHOT_COMPARE_CHUNK, bytes, position) !== bytes)
					return false;
				if (buffer.compare(buffer, SNAPSHOT_COMPARE_CHUNK, SNAPSHOT_COMPARE_CHUNK + bytes, 0, bytes) !== 0)
					return false;
				position += bytes;
			}
			return true;
		} finally {
			fs.closeSync(right);
		}
	} finally {
		fs.closeSync(left);
	}
}

function discardRedundantSnapshot(snapshot: StagedSqliteStore, published: PreservedSqliteStore): boolean {
	if (!snapshot.complete || snapshot.suffixes.length !== published.suffixes.length) return false;
	for (const suffix of snapshot.suffixes) {
		if (
			!published.suffixes.includes(suffix) ||
			!snapshotFilesEqual(`${snapshot.backupPath}${suffix}`, `${published.backupPath}${suffix}`)
		) {
			return false;
		}
	}
	for (const suffix of snapshot.suffixes) fs.unlinkSync(`${snapshot.backupPath}${suffix}`);
	fs.unlinkSync(path.join(snapshot.directory, SNAPSHOT_MANIFEST));
	fs.rmdirSync(snapshot.directory);
	return true;
}

function removeCorruptSqliteStore(dbPath: string, { backupPath, suffixes }: PreservedSqliteStore): void {
	const removed: string[] = [];
	try {
		// Remove the main file last so a failed sidecar removal cannot leave
		// a path at which another startup creates an empty database.
		for (const suffix of suffixes) {
			try {
				fs.unlinkSync(`${dbPath}${suffix}`);
				removed.push(suffix);
			} catch (error) {
				if (!isEnoent(error)) throw error;
			}
		}
	} catch (error) {
		for (const suffix of removed) {
			try {
				fs.copyFileSync(`${backupPath}${suffix}`, `${dbPath}${suffix}`, fs.constants.COPYFILE_EXCL);
			} catch (rollbackError) {
				logger.error("SQLite quarantine rollback failed; original preserved at backup path", {
					path: `${dbPath}${suffix}`,
					backupPath: `${backupPath}${suffix}`,
					error: String(rollbackError),
				});
			}
		}
		// The identity-named snapshot remains complete for peers and retries, even after a successful rollback.
		throw error;
	}
}

function corruptionPreservationError(corruption: unknown, dbPath: string, preservationError: unknown): Error {
	const annotated = annotateSqliteError(corruption, dbPath);
	const detail = preservationError instanceof Error ? preservationError.message : String(preservationError);
	annotated.message += `; failed to preserve the corrupt database: ${detail}`;
	return annotated;
}

function closeFailedDatabases(failures: SqliteAttemptFailure[]): void {
	let closeFailure: unknown;
	for (const failure of failures) {
		// A previous strict close failure makes replacement unsafe; do not
		// reinterpret it as a reason to retry or remove a still-open file.
		if (!failure.canRecover) continue;
		try {
			closeFailedDatabase(failure.db, failure.original, failure.identity);
		} catch (error) {
			closeFailure ??= error;
		}
	}
	if (closeFailure !== undefined) throw closeFailure;
}

function recoverCorruptDatabase(
	dbPath: string,
	error: unknown,
	options: SqliteOpenOptions,
	state: SqliteOpeningState,
	failures?: SqliteAttemptFailure[],
): string | null {
	if (!(error instanceof SqliteAttemptFailure)) throw annotateSqliteError(error, dbPath);
	const failure = error;
	const failedAttempts = failures ?? [failure];
	if (!options.recoverCorruption || !failure.canRecover || !isSqliteCorruptionError(failure.original)) {
		closeFailedDatabases(failedAttempts);
		throw annotateSqliteError(failure.original, dbPath);
	}

	const evidence: SqliteRecoveryEvidence = { staged: null, preserved: null };
	let captureFailure: unknown;
	let preservationVerified = false;
	let replaced = false;
	const backupDirectory = `${dbPath}.corrupt-${encodeURIComponent(String(failure.identity))}`;
	try {
		try {
			const currentIdentity = sqliteFileIdentity(dbPath);
			if (failure.identity === undefined || currentIdentity === undefined) {
				throw new Error("could not verify the corrupt database file identity");
			}
			if (currentIdentity === failure.identity) {
				evidence.staged = createSqliteSnapshot(dbPath);
				captureSqliteSnapshot(dbPath, evidence.staged);
			}
		} catch (error) {
			captureFailure = error;
		}
		if (!evidence.staged?.complete) {
			const currentIdentity = sqliteFileIdentity(dbPath);
			if (
				failure.identity !== null &&
				failure.identity !== undefined &&
				currentIdentity !== undefined &&
				currentIdentity !== failure.identity
			) {
				// A peer may have rotated the old generation while our copy failed.
				// Its atomic, complete publication must be verified before strict close.
				evidence.preserved = readPublishedSnapshot(backupDirectory);
			}
		}
		preservationVerified = evidence.staged?.complete === true || evidence.preserved !== null;
		if (!preservationVerified)
			throw captureFailure ?? new Error("could not verify a complete pre-close SQLite recovery snapshot");
		// Close before contending for the lease; otherwise failed processes
		// can pin each other's main/WAL files on Windows.
		closeFailedDatabases(failedAttempts);
		replaced = withFileLockSync(`${dbPath}.recovery`, () => {
			const currentIdentity = sqliteFileIdentity(dbPath);
			if (failure.identity === undefined || currentIdentity === undefined) {
				throw new Error("could not verify the corrupt database file identity");
			}
			evidence.preserved = readPublishedSnapshot(backupDirectory);
			if (currentIdentity !== failure.identity) {
				// A complete, owned peer snapshot proves preservation even when
				// our pre-close copy failed because the old generation vanished.
				if (!evidence.preserved) throw new Error("could not verify the replacement owner's preserved snapshot");
				if (evidence.staged && discardRedundantSnapshot(evidence.staged, evidence.preserved))
					evidence.staged = null;
				return false;
			}
			if (captureFailure !== undefined) throw captureFailure;
			if (!evidence.staged?.complete) throw new Error("could not capture a complete SQLite recovery snapshot");
			if (!evidence.preserved) {
				// Rename the whole complete directory under the lease. Neither
				// a partial sidecar publication nor a losing opener is a backup.
				fs.renameSync(evidence.staged.directory, backupDirectory);
				evidence.preserved = {
					backupPath: path.join(backupDirectory, SNAPSHOT_FILE),
					suffixes: evidence.staged.suffixes,
				};
				evidence.staged = null;
			} else if (discardRedundantSnapshot(evidence.staged, evidence.preserved)) {
				evidence.staged = null;
			}
			if (failedAttempts.some(attempt => !attempt.canRecover)) {
				throw new Error("another failed initializer could not release its SQLite handle");
			}
			if (
				state.succeeded &&
				(state.successfulIdentity === null ||
					state.successfulIdentity === undefined ||
					state.successfulIdentities?.has(null) ||
					state.successfulIdentities?.has(undefined) ||
					state.successfulIdentity === failure.identity ||
					state.successfulIdentities?.has(failure.identity))
			) {
				throw new Error("another initializer successfully opened this database; refusing to discard its writes");
			}
			const releases = quarantineReleases.get(corruptHandleKey(dbPath));
			if (releases) for (const release of releases) release();
			// A distinct staged image can contain later committed WAL bytes.
			// Preserve it and use it for rollback rather than overwrite evidence.
			removeCorruptSqliteStore(dbPath, evidence.staged ?? evidence.preserved);
			return true;
		});
	} catch (preservationError) {
		if (!preservationVerified && failedAttempts.some(attempt => attempt.db !== undefined)) {
			state.retainedFailedHandles = true;
		}
		const annotated = corruptionPreservationError(failure.original, dbPath, preservationError);
		if (evidence.preserved)
			annotated.message += `; preserved evidence: ${JSON.stringify(evidence.preserved.backupPath)}`;
		if (evidence.staged) annotated.message += `; staged evidence: ${JSON.stringify(evidence.staged.directory)}`;
		if (state.retainedFailedHandles) {
			annotated.message +=
				"; failed SQLite handles retained and further opens blocked until process exit to protect uncopied evidence";
		}
		throw annotated;
	}

	if (!evidence.preserved) return null;
	const { backupPath } = evidence.preserved;
	if (!replaced) {
		if (evidence.staged) {
			logger.warn("SQLite peer recovery adopted; additional damaged-store evidence retained", {
				path: dbPath,
				backupPath,
				additionalEvidencePath: evidence.staged.directory,
			});
		}
		return null;
	}
	logger.warn("SQLite database corrupt; preserved damaged store before recreating it", {
		path: dbPath,
		backupPath,
		additionalEvidencePath: evidence.staged?.directory,
		warning: "Stored credentials from this database may require re-login.",
	});
	return backupPath;
}

/**
 * Opens and initializes a store, retrying BUSY failures up to four total attempts.
 * Installs the busy handler before initialization and closes failed connections.
 * The initializer may run again on a fresh connection; on success it owns the handle.
 *
 * Healthy initializers remain parallel and acquire no recovery lock. Only
 * corruption recovery waits for concurrent local attempts to settle, copies
 * evidence, and closes their failed handles before replacing files under the
 * cross-process recovery lock. Complete snapshots are published atomically;
 * unequal/partial peer evidence remains in its private staging directory.
 * Incomplete pre-close preservation retains failed handles and blocks further
 * same-path opens until process exit rather than checkpointing uncopied evidence.
 * Windows cohorts share a case-folded key without rewriting evidence paths.
 * File identities protect a peer's replacement,
 * and successful concurrent local initializers are never discarded. A foreign
 * live Windows handle can prevent replacement; its preservation error surfaces
 * with the backup intact rather than adding another retry policy.
 * Final failures retain their SQLite codes and include the database path.
 */
export async function openSqliteDatabase<T>(
	dbPath: string,
	initialize: (db: Database) => T | Promise<T>,
	options: SqliteOpenOptions = {},
): Promise<T> {
	const key = corruptHandleKey(dbPath);
	const parent = initializingContext.getStore();
	const nested = hasInitializingParent(key, parent);
	const existing = openingStates.get(key);
	const recovering = existing?.recovery;
	if (existing && recovering) {
		if (existing.retainedFailedHandles && recovering.outcome && !recovering.outcome.ok) {
			throw recovering.outcome.error;
		}
		// Seal the damaged generation against continuous arrivals. A descendant
		// cannot wait for its parent; after preservation it may only adopt the
		// replacement, never start another corruption rotation.
		if (nested) {
			const outcome = recovering.outcome;
			if (!outcome) throw annotateSqliteError(recovering.request.failure.original, dbPath);
			if (!outcome.ok) throw outcome.error;
			existing.callers++;
			try {
				return await openWithBusyRetries(dbPath, initialize, {}, key);
			} catch (error) {
				throw replacementFailure(existing, error, dbPath);
			} finally {
				releaseOpeningState(existing);
			}
		}
		const outcome = await recovering.complete.promise;
		if (!outcome.ok) throw outcome.error;
	}
	const state = joinOpeningState(key, dbPath);
	try {
		let failure: unknown;
		try {
			return await openWithBusyRetries(dbPath, initialize, options, key, identity =>
				recordOpeningSuccess(state, identity),
			);
		} catch (error) {
			failure = error;
			recordOpeningFailure(state, error, options);
		} finally {
			finishOpeningState(state);
		}

		if (
			!(failure instanceof SqliteAttemptFailure) ||
			!options.recoverCorruption ||
			!isSqliteCorruptionError(failure.original) ||
			!state.recovery ||
			hasInitializingParent(key, parent)
		) {
			// The parent owns quiescence and any retained failed descendant handle.
			throw annotateSqliteError(failure instanceof SqliteAttemptFailure ? failure.original : failure, dbPath);
		}
		const outcome = await state.recovery.settled.promise;
		if (!outcome.ok) throw outcome.error;
		try {
			return await openWithBusyRetries(dbPath, initialize, {}, key);
		} catch (error) {
			throw replacementFailure(state, error, dbPath);
		}
	} finally {
		releaseOpeningState(state);
	}
}

/**
 * Initialize a feature on an already-open connection with bounded BUSY retries.
 * Unlike opening a store, this never quarantines a live database: another
 * owner may still be using it. Returns undefined if the file was replaced;
 * the caller must obtain a fresh connection.
 */
export async function initializeSqliteConnection<T>(
	dbPath: string,
	connection: { db: Database; identity: SqliteFileIdentity },
	initialize: (db: Database) => T | Promise<T>,
): Promise<T | undefined> {
	const { db, identity } = connection;
	for (let attempt = 0; ; attempt++) {
		const current = sqliteFileIdentity(dbPath);
		if (identity !== undefined && current !== undefined && identity !== current) return;
		try {
			const result = await initialize(db);
			const after = sqliteFileIdentity(dbPath);
			if (identity !== undefined && after !== undefined && identity !== after) return;
			return result;
		} catch (error) {
			if (!isSqliteBusyError(error) || attempt + 1 >= BUSY_MAX_ATTEMPTS) {
				throw annotateSqliteError(error, dbPath);
			}
			await Bun.sleep(BUSY_BASE_DELAY_MS * 2 ** attempt);
		}
	}
}

/**
 * Synchronous counterpart to {@link openSqliteDatabase}. It performs no BUSY
 * retry loop; corruption recovery, when enabled, is bounded to one replacement.
 */
export function openSqliteDatabaseSync<T>(
	dbPath: string,
	initialize: (db: Database) => T,
	options: SqliteOpenOptions = {},
): T {
	const key = corruptHandleKey(dbPath);
	const existing = openingStates.get(key);
	const recovering = existing?.recovery;
	if (existing && recovering) {
		const outcome = recovering.outcome;
		if (!outcome) throw annotateSqliteError(recovering.request.failure.original, dbPath);
		if (!outcome.ok) throw outcome.error;
		existing.callers++;
		try {
			return openOnce(dbPath, initialize, {}, key);
		} catch (error) {
			throw replacementFailure(existing, error, dbPath);
		} finally {
			releaseOpeningState(existing);
		}
	}
	const state = joinOpeningState(key, dbPath);
	try {
		let failure: unknown;
		try {
			return openOnce(dbPath, initialize, options, key, identity => recordOpeningSuccess(state, identity));
		} catch (error) {
			failure = error;
			recordOpeningFailure(state, error, options);
		} finally {
			finishOpeningState(state);
		}

		const outcome = state.recovery?.outcome;
		if (!outcome) {
			// Never block the event loop waiting for an enclosing/async initializer.
			throw annotateSqliteError(failure instanceof SqliteAttemptFailure ? failure.original : failure, dbPath);
		}
		if (!outcome.ok) throw outcome.error;
		try {
			return openOnce(dbPath, initialize, {}, key);
		} catch (error) {
			throw replacementFailure(state, error, dbPath);
		}
	} finally {
		releaseOpeningState(state);
	}
}

/** Adds the failing store's path to an error without losing SQLite result codes or its original stack. */
export function annotateSqliteError(error: unknown, dbPath: string): Error {
	const annotated = toError(error);
	annotated.message = `Database "${dbPath}": ${annotated.message}`;
	if (isSqliteBusyError(annotated)) {
		annotated.message +=
			". Another connection kept the database locked; close other omp sessions (especially ones started before an update) and try again";
	}
	return annotated;
}

/** Checkpoints committed WAL frames without waiting for concurrent readers. */
export function checkpointWal(db: Database): void {
	db.run("PRAGMA wal_checkpoint(PASSIVE)");
}

/** Options for {@link openSqliteReader}. */
export interface SqliteReaderOptions {
	/**
	 * Refuse writes on the connection with `PRAGMA query_only` (default true). Disable it only for
	 * `VACUUM INTO`, which SQLite refuses on a query-only connection even though it writes another file.
	 */
	queryOnly?: boolean;
}

/**
 * Open an existing database to read it, including another program's live store. Read-only while its
 * WAL sidecars exist. A WAL-mode file whose last writer closed it has no `-wal`/`-shm`, and Apple's
 * system SQLite (Bun's on macOS) cannot rebuild the WAL index on a read-only handle
 * (`SQLITE_CANTOPEN`), so such a file opens read-write, never created, letting SQLite recreate the
 * sidecars; on macOS they stay after close. Binding is strict (named parameters without their
 * prefix). Run statements via `db.query()`: an unfinalized `db.prepare()` statement keeps the file
 * open (Windows then refuses to delete it).
 */
export function openSqliteReader(filePath: string, { queryOnly = true }: SqliteReaderOptions = {}): Database {
	const openReadWrite = () =>
		configureSqliteReader(new Database(filePath, { readwrite: true, create: false, strict: true }), queryOnly);
	if (walSidecarsMissing(filePath)) return openReadWrite();
	try {
		return configureSqliteReader(new Database(filePath, { readonly: true, strict: true }), queryOnly);
	} catch (error) {
		if (!isSqliteCantOpenError(error)) throw error;
	}
	return openReadWrite();
}

/** True for a WAL-mode database (file format bytes 18-19) missing either sidecar. */
function walSidecarsMissing(filePath: string): boolean {
	const formatVersions = new Uint8Array(2);
	const fd = fs.openSync(filePath, "r");
	try {
		fs.readSync(fd, formatVersions, 0, 2, 18);
	} finally {
		fs.closeSync(fd);
	}
	if (formatVersions[0] !== 2 && formatVersions[1] !== 2) return false;
	return !fs.existsSync(`${filePath}-wal`) || !fs.existsSync(`${filePath}-shm`);
}

function configureSqliteReader(db: Database, queryOnly: boolean): Database {
	try {
		if (queryOnly) db.run("PRAGMA query_only = ON");
		db.run("PRAGMA busy_timeout = 3000");
		db.query("SELECT name FROM sqlite_master LIMIT 1").get();
		return db;
	} catch (error) {
		db.close();
		throw error;
	}
}

/**
 * Brings a store's schema up to date, writing nothing when it already is.
 *
 * `apply` must be idempotent (`CREATE ... IF NOT EXISTS`, a read before each `ALTER`, `INSERT` or
 * `UPDATE`) and must let SQLite errors propagate. It first runs in a read transaction under
 * `PRAGMA query_only`: on a current schema every statement is a no-op, so the start never takes the
 * write lock and never waits on another process's writer. A statement that needs to write fails with
 * `SQLITE_READONLY` instead; `apply` then runs again under `BEGIN IMMEDIATE`, which waits for the
 * write lock through the busy handler (a BUSY result reaches the caller's open retries) and lets
 * one process migrate at a time. Inside a caller's transaction, `apply` runs in it directly. Set the
 * journal mode before the call (it cannot change inside a transaction), and create `TEMP` objects
 * after it (`query_only` refuses them too). The connection keeps the `query_only` setting it had.
 */
export function initializeSqliteSchema(db: Database, apply: () => void): void {
	if (db.inTransaction) {
		apply();
		return;
	}
	const queryOnly = db.query<{ query_only: number }, []>("PRAGMA query_only").get()?.query_only === 1;
	db.run("PRAGMA query_only = ON");
	try {
		runInTransaction(db, "BEGIN", apply);
		return;
	} catch (error) {
		if (!isSqliteReadOnlyError(error)) throw error;
	} finally {
		db.run(`PRAGMA query_only = ${queryOnly ? "ON" : "OFF"}`);
	}
	runInTransaction(db, "BEGIN IMMEDIATE", apply);
}

function runInTransaction(db: Database, begin: string, body: () => void): void {
	db.run(begin);
	try {
		body();
		db.run("COMMIT");
	} catch (error) {
		// Some errors (SQLITE_FULL, SQLITE_IOERR, ...) already rolled the transaction back.
		if (db.inTransaction) db.run("ROLLBACK");
		throw error;
	}
}

/** A scratch copy of a quarantined store, opened for salvage reads. */
export interface SalvageSource extends Disposable {
	db: Database;
	/** True when the copy's header page count had to be lowered to open it. */
	headerRepaired: boolean;
}

/**
 * Lowers a copy's header page count to the pages the file really holds, when the
 * header claims more. Returns whether the header was changed. A torn checkpoint can leave
 * page 1 describing a longer file than the tail that survived; SQLite then rejects
 * every statement, though the table pages are intact.
 */
function repairHeaderPageCount(copyPath: string): boolean {
	const fd = fs.openSync(copyPath, "r+");
	try {
		const header = Buffer.alloc(100);
		if (fs.readSync(fd, header, 0, 100, 0) < 100 || header.toString("latin1", 0, 16) !== "SQLite format 3\0")
			return false;
		const rawPageSize = header.readUInt16BE(16);
		const pageSize = rawPageSize === 1 ? 65536 : rawPageSize;
		if (pageSize < 512) return false;
		const actualPages = Math.floor(fs.fstatSync(fd).size / pageSize);
		if (actualPages < 1 || header.readUInt32BE(28) <= actualPages) return false;
		const count = Buffer.alloc(4);
		count.writeUInt32BE(actualPages);
		fs.writeSync(fd, count, 0, 4, 28);
		return true;
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * Opens a private copy of a quarantined store (main file and WAL; the original is never
 * written) so its rows can be read with {@link readSalvageableRows}. When the copy is
 * rejected as corrupt, retries once after repairing the header page count on the copy.
 * Dispose the result to close the handle and delete the copy.
 */
export function openQuarantinedStoreForSalvage(backupPath: string): SalvageSource {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-salvage-"));
	let db: Database | undefined;
	const cleanup = (): void => {
		try {
			db?.close();
		} catch {}
		fs.rmSync(dir, { recursive: true, force: true });
	};
	try {
		const copyPath = path.join(dir, "store.db");
		fs.copyFileSync(backupPath, copyPath);
		fs.chmodSync(copyPath, 0o600);
		try {
			fs.copyFileSync(`${backupPath}-wal`, `${copyPath}-wal`);
			fs.chmodSync(`${copyPath}-wal`, 0o600);
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
		const probe = (): Database => {
			const opened = new Database(copyPath);
			try {
				opened.query("SELECT count(*) FROM sqlite_master").get();
				return opened;
			} catch (error) {
				opened.close();
				throw error;
			}
		};
		let headerRepaired = false;
		try {
			db = probe();
		} catch (error) {
			if (!isSqliteCorruptionError(error) || !repairHeaderPageCount(copyPath)) throw error;
			headerRepaired = true;
			db = probe();
		}
		return { db, headerRepaired, [Symbol.dispose]: cleanup };
	} catch (error) {
		cleanup();
		throw error;
	}
}

/** Damaged regions one {@link readSalvageableRows} scan skips before abandoning the rest of the table. */
const SALVAGE_MAX_DAMAGED_REGIONS = 1000;

/**
 * Largest damaged store a salvage may image in memory to bound its recovery; larger
 * stores recover with the unbounded scan instead, because a second copy of the whole
 * store can exceed what the process can spare and abort the best-effort salvage.
 */
export const SALVAGE_MAX_IMAGE_BYTES = 128 * 1024 * 1024;

/**
 * Interior table keys bound individual subtrees even when readable and damaged leaves alternate.
 * One damaged interior page voids every bound, so the caller recovers unbounded instead.
 * A readable child page outside the interval its ancestors' separators establish proves a
 * redirected link, which voids every bound the same way.
 */
function readSalvageRowidStarts(db: Database, table: string): number[] {
	const root = db
		.query<{ rootpage: number }, [string]>("SELECT rootpage FROM sqlite_schema WHERE name = ?")
		.get(table);
	if (!root) return [];
	// The image is a second copy of the whole store: past a cap the copy can
	// exceed what the process can spare and abort the salvage, so oversized
	// stores recover unbounded instead of imaging every page.
	const pageCount = db.query<{ page_count: number }, []>("PRAGMA page_count").get()?.page_count ?? 0;
	const pragmaPageSize = db.query<{ page_size: number }, []>("PRAGMA page_size").get()?.page_size ?? 0;
	if (pageCount * pragmaPageSize > SALVAGE_MAX_IMAGE_BYTES) return [];
	// Serialize through SQLite so committed WAL pages are included, without modifying the damaged store.
	const image = db.serialize();
	const encodedPageSize = image.readUInt16BE(16);
	const pageSize = encodedPageSize === 1 ? 65536 : encodedPageSize;
	const pending: Array<{ page: number; low: number; high: number }> = [
		{ page: root.rootpage, low: Number.MIN_SAFE_INTEGER, high: Number.MAX_SAFE_INTEGER },
	];
	const visited = new Set<number>();
	const starts: number[] = [];
	let trusted = true;
	while (pending.length > 0) {
		const { page, low, high } = pending.pop()!;
		const start = (page - 1) * pageSize;
		const end = start + pageSize;
		// A child link that is out of range, or reaches a page an earlier link
		// already visited, proves the tree structure itself is damaged: the
		// separators along the path to it bound the wrong subtrees, so every
		// bound is voided and the caller recovers unbounded.
		if (start < 0 || end > image.length || visited.has(page)) {
			trusted = false;
			continue;
		}
		visited.add(page);
		const header = start + (page === 1 ? 100 : 0);
		if (image[header] === 0x0d) {
			// A leaf that still decodes is validated against its parent range; one
			// that does not is ordinary damage and voids nothing here.
			const cells = image.readUInt16BE(header + 3);
			const contentStart = header + 8 + cells * 2;
			if (contentStart > end) continue;
			let min = Number.MAX_SAFE_INTEGER;
			let max = Number.MIN_SAFE_INTEGER;
			for (let index = 0; index < cells; index++) {
				const cell = start + image.readUInt16BE(header + 8 + index * 2);
				if (cell < contentStart || cell + 2 > end) continue;
				// Table leaf cell: payload-size varint, then the rowid varint.
				let offset = cell;
				for (let consumed = 0; offset < end; consumed++, offset++) {
					const byte = image[offset]!;
					if (consumed === 8 || byte < 0x80) {
						offset++;
						break;
					}
				}
				let key = 0n;
				let readable = false;
				for (let byteIndex = 0; offset < end; byteIndex++, offset++) {
					const byte = image[offset]!;
					key = (key << BigInt(byteIndex === 8 ? 8 : 7)) | BigInt(byteIndex === 8 ? byte : byte & 0x7f);
					if (byteIndex === 8 || byte < 0x80) {
						readable = true;
						break;
					}
				}
				if (!readable) continue;
				const rowid = Number(BigInt.asIntN(64, key));
				if (Number.isSafeInteger(rowid)) {
					min = Math.min(min, rowid);
					max = Math.max(max, rowid);
				}
			}
			if (min <= max && (min <= low || max > high)) trusted = false;
			continue;
		}
		if (image[header] !== 0x05) continue;
		const cells = image.readUInt16BE(header + 3);
		const contentStart = header + 12 + cells * 2;
		if (contentStart > end) continue;
		const children: Array<{ page: number; low: number; high: number }> = [];
		let previous = low;
		const pageStarts: number[] = [];
		for (let index = 0; index < cells; index++) {
			const cell = start + image.readUInt16BE(header + 12 + index * 2);
			if (cell < contentStart || cell + 5 > end) continue;
			const child: { page: number; low: number; high: number } = {
				page: image.readUInt32BE(cell),
				low: previous,
				high,
			};
			children.push(child);
			let key = 0n;
			for (let byteIndex = 0, offset = cell + 4; byteIndex < 9 && offset < end; byteIndex++, offset++) {
				const byte = image[offset]!;
				key = (key << BigInt(byteIndex === 8 ? 8 : 7)) | BigInt(byteIndex === 8 ? byte : byte & 0x7f);
				if (byteIndex === 8 || byte < 0x80) {
					const rowid = Number(BigInt.asIntN(64, key));
					if (Number.isSafeInteger(rowid)) {
						// The separator bounds this child from above and the next child
						// from below; a key outside this page's own parent range proves
						// a redirection above it.
						if (rowid <= low || rowid > high) trusted = false;
						if (rowid < Number.MAX_SAFE_INTEGER) {
							child.high = rowid;
							previous = rowid;
							pageStarts.push(rowid + 1);
						}
					}
					break;
				}
			}
		}
		// The rightmost child holds every key above the last separator.
		children.push({ page: image.readUInt32BE(header + 8), low: previous, high });
		pending.push(...children);
		// A valid interior page stores its separator keys in ascending order; a
		// page that violates the format is itself damaged, and its values must
		// not be trusted as skip points. Its subtree is still walked — child
		// pages validate independently — but this page contributes no bounds.
		let ascending = true;
		for (let index = 1; index < pageStarts.length; index++) {
			if (pageStarts[index]! <= pageStarts[index - 1]!) {
				ascending = false;
				break;
			}
		}
		if (ascending) starts.push(...pageStarts);
		else trusted = false;
	}
	// An invalid page also condemns the bounds of the ancestors that enclose its
	// subtree: a bound derived from them would make the scan resume at their next
	// surviving key and skip the readable rows the damaged subtree still holds,
	// so a single invalid page reverts the whole scan to unbounded recovery.
	if (!trusted) return [];
	return starts.sort((a, b) => a - b).filter((value, index) => index === 0 || value > starts[index - 1]!);
}

/**
 * Reads every row of a rowid table that SQLite can still decode, to salvage a
 * damaged store. A full scan aborts at the first unreadable page, so this walks
 * rowids with indexed seeks instead: when a seek hits damage it doubles its
 * stride past it, then bisects back to the first rowid from which seeking
 * works again, losing only rows on the damaged pages. When the interior pages
 * are valid, the recovery is bounded by the next interior subtree key, so a
 * probe can no longer jump across a readable island into later damage, and a
 * run of adjacent damaged leaves counts as one damaged region. Cross-linked
 * pages can still decode rows with foreign column types, so callers validate
 * types; rows returned out of rowid order count as damage. Only corruption
 * errors are treated as damage; anything else is thrown.
 */
export function readSalvageableRows<T extends object>(db: Database, table: string, columns: string): T[] {
	type Row = T & { salvage_rowid: number };
	using seek = db.prepare<Row, [number]>(
		`SELECT rowid AS salvage_rowid, ${columns} FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT 1`,
	);
	using exact = db.prepare<Row, [number]>(`SELECT rowid AS salvage_rowid, ${columns} FROM ${table} WHERE rowid = ?`);
	// The row found, null when there is none, or undefined when the read hit damage.
	const probe = (after: number, at?: number): Row | null | undefined => {
		try {
			const row = at === undefined ? seek.get(after) : exact.get(at);
			if (!row) return null;
			const valid = Number.isSafeInteger(row.salvage_rowid) && row.salvage_rowid === (at ?? row.salvage_rowid);
			return valid && row.salvage_rowid > after ? row : undefined;
		} catch (error) {
			if (isSqliteCorruptionError(error)) return undefined;
			throw error;
		}
	};

	const rows: T[] = [];
	const keep = (row: Row): void => {
		const { salvage_rowid: _, ...values } = row;
		rows.push(values as unknown as T);
	};
	let after = Number.MIN_SAFE_INTEGER;
	let damaged = 0;
	let inDamagedRun = false;
	let starts: number[] | undefined;
	let nextStart = 0;
	while (after < Number.MAX_SAFE_INTEGER) {
		const row = probe(after);
		if (row === null) break;
		if (row) {
			keep(row);
			after = row.salvage_rowid;
			inDamagedRun = false;
			continue;
		}
		// Adjacent damaged leaves belong to one region; only a region that
		// begins after readable rows counts against the cap again.
		if (!inDamagedRun && ++damaged > SALVAGE_MAX_DAMAGED_REGIONS) break;
		starts ??= readSalvageRowidStarts(db, table);
		while (nextStart < starts.length && starts[nextStart]! <= after) nextStart++;
		// The next interior key bounds the recovery: damage narrower than a
		// leaf still loses only its own rows, but a probe can no longer jump
		// across a readable island into the next damaged region.
		let bad = after;
		let clear = starts[nextStart] ?? Number.MAX_SAFE_INTEGER;
		for (let step = 1; after + step < clear; step *= 2) {
			if (probe(after + step) !== undefined) clear = after + step;
			else bad = after + step;
		}
		while (clear - bad > 1) {
			const mid = bad + Math.floor((clear - bad) / 2);
			if (probe(mid) === undefined) bad = mid;
			else clear = mid;
		}
		// An interior key bounds its left subtree inclusively, so seeking past the last
		// damaged rowid descends into the damage again and `clear` itself is skipped.
		const boundary = probe(bad, clear);
		if (boundary) keep(boundary);
		after = clear;
		inDamagedRun = clear === (starts[nextStart] ?? Number.MAX_SAFE_INTEGER) && boundary === undefined;
	}
	return rows;
}

/**
 * SQLite's busy result-code family — base `SQLITE_BUSY` plus the extended
 * variants `SQLITE_BUSY_RECOVERY` (concurrent WAL recovery), `SQLITE_BUSY_SNAPSHOT`,
 * and `SQLITE_BUSY_TIMEOUT`. All warrant the same backoff-and-retry treatment.
 */
export function isSqliteBusyError(err: unknown): boolean {
	if (err === null || typeof err !== "object" || !("code" in err)) return false;
	const code = err.code;
	return typeof code === "string" && code.startsWith("SQLITE_BUSY");
}

/** The base `SQLITE_READONLY` that `PRAGMA query_only` gives a statement that would write. */
function isSqliteReadOnlyError(err: unknown): boolean {
	return err !== null && typeof err === "object" && "code" in err && err.code === "SQLITE_READONLY";
}

/** SQLite's cannot-open result-code family: base `SQLITE_CANTOPEN` and its extended variants. */
function isSqliteCantOpenError(err: unknown): boolean {
	if (err === null || typeof err !== "object" || !("code" in err)) return false;
	const code = err.code;
	return typeof code === "string" && code.startsWith("SQLITE_CANTOPEN");
}

/**
 * SQLite's unrecoverable-corruption result codes — the `SQLITE_CORRUPT` family
 * (base plus extended variants like `SQLITE_CORRUPT_VTAB` / `SQLITE_CORRUPT_INDEX`)
 * and `SQLITE_NOTADB` (the file header is not a database). Unlike
 * {@link isSqliteBusyError}, these never clear by retrying: the store must be
 * repaired or replaced, so callers latch, quarantine, or recreate the file.
 */
export function isSqliteCorruptionError(err: unknown): boolean {
	if (err === null || typeof err !== "object" || !("code" in err)) return false;
	const code = err.code;
	return typeof code === "string" && (code.startsWith("SQLITE_CORRUPT") || code === "SQLITE_NOTADB");
}
