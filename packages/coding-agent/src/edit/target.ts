import {
	type InternalUrl,
	InternalUrlRouter,
	type LocalProtocolOptions,
	type ProtocolHandler,
	type RemoteEditLocation,
	type RemoteEditSource,
	RemoteEditMissingError,
	parseInternalUrl,
	type ResolveContext,
	type WriteContext,
} from "../internal-urls";
import type { ToolSession } from "../tools";
import { assertEditableFile } from "../tools/auto-generated-guard";
import { unwrapHashlineHeaderPath } from "../tools/hashline-header-path";
import { enforcePlanModeWrite, resolvePlanPath } from "../tools/plan-mode-guard";
import { remoteVirtualUrl } from "./remote-mirror";

export type EditTargetOperation = "create" | "delete" | "update";

export type EditTarget =
	| {
			kind: "local";
			requestedPath: string;
			absolutePath: string;
			displayPath: string;
			canonicalPath: string;
	  }
	| {
			kind: "internal";
			scheme: string;
			requestedPath: string;
			url: InternalUrl;
			handler: MutableEditProtocolHandler;
			canonicalPath: string;
			displayPath: string;
			observedKind?: "file" | "missing";
			remoteLocation?: RemoteEditLocation;
			remoteSource?: RemoteEditSource;
	  };

type InternalEditTarget = Extract<EditTarget, { kind: "internal" }>;

export interface EditTargetContext {
	cwd: string;
	signal?: AbortSignal;
	localProtocolOptions?: LocalProtocolOptions;
	sshHosts?: WriteContext["sshHosts"];
	session?: ToolSession;
}

export interface ResolveEditTargetOptions {
	op?: EditTargetOperation;
	move?: string;
	signal?: AbortSignal;
	assertLocalEditable?: boolean;
	enforcePlanMode?: boolean;
	allowMissing?: boolean;
	context?: EditTargetContext;
}

export type MutableEditProtocolHandler = ProtocolHandler & {
	write?: NonNullable<ProtocolHandler["write"]>;
	delete?: NonNullable<ProtocolHandler["delete"]>;
	move?: NonNullable<ProtocolHandler["move"]>;
};

export interface EditVirtualResourceInput {
	canonicalUrl: string;
	displayUrl: string;
	content?: string;
}

export interface ResolvedEditVirtualResource {
	target: InternalEditTarget;
	resource: EditVirtualResourceInput;
	remoteSource?: RemoteEditSource;
}

export interface InternalEditWriteRequest {
	op: string;
	content?: string;
	moveTo?: string;
}

const LOCAL_BACKED_INTERNAL_SCHEMES: Record<string, true> = { local: true, vault: true };

export function isHostBackedEditTargetPath(requestedPath: string): boolean {
	const router = InternalUrlRouter.instance();
	const unwrapped = router.normalize(unwrapHashlineHeaderPath(requestedPath));
	if (!router.canHandle(unwrapped)) return false;
	const url = parseInternalUrl(router.peelWriteSelector(unwrapped, "edit"));
	return !LOCAL_BACKED_INTERNAL_SCHEMES[normalizeScheme(url)];
}

async function contextFromSession(session: ToolSession, signal?: AbortSignal): Promise<EditTargetContext> {
	return {
		cwd: session.cwd,
		signal,
		localProtocolOptions: session.localProtocolOptions,
		sshHosts: await session.getSessionSshHosts?.(),
		session,
	};
}

function resolveContext(context: EditTargetContext): ResolveContext {
	return {
		cwd: context.cwd,
		signal: context.signal,
		localProtocolOptions: context.localProtocolOptions,
		sshHosts: context.sshHosts,
		session: context.session,
		settings: context.session?.settings,
	};
}

function writeContext(context: EditTargetContext, expectedRemoteEditLocation?: RemoteEditLocation): WriteContext {
	return {
		cwd: context.cwd,
		signal: context.signal,
		localProtocolOptions: context.localProtocolOptions,
		sshHosts: context.sshHosts,
		session: context.session,
		expectedRemoteEditLocation,
	};
}

function normalizeScheme(url: InternalUrl): string {
	return url.protocol.replace(/:$/, "").toLowerCase();
}

function handlerSupportsOperation(
	handler: ProtocolHandler | undefined,
	op: EditTargetOperation,
	move: boolean,
): handler is MutableEditProtocolHandler {
	if (handler?.edit && op === "update" && !move) return true;
	if (!handler?.stat || (!handler.canonicalKey && !handler.edit)) return false;
	if (move) return Boolean(handler.move);
	if (op === "delete") return Boolean(handler.delete);
	return Boolean(handler.write);
}

function operationName(op: EditTargetOperation, move: boolean): string {
	if (move) return "move";
	return op === "create" ? "create" : op === "delete" ? "delete" : "update";
}

function mutableHandlerForTarget(
	scheme: string,
	op: EditTargetOperation,
	move: boolean,
	displayPath: string,
): MutableEditProtocolHandler {
	const handler = InternalUrlRouter.instance().getHandler(scheme);
	if (handler && (!handler.spec.write || handler.spec.immutable)) {
		throw new Error(`${displayPath} is read-only`);
	}
	if (!handlerSupportsOperation(handler, op, move)) {
		throw new Error(
			`${scheme}:// edit ${operationName(op, move)} requires a protocol handler with resolve, stat, canonicalKey, and ${
				move ? "move" : op === "delete" ? "delete" : "write"
			}: ${displayPath}`,
		);
	}
	return handler;
}

function tryParseInternalEditTarget(
	requestedPath: string,
	op: EditTargetOperation,
	move: boolean,
): InternalEditTarget | undefined {
	const router = InternalUrlRouter.instance();
	const unwrappedPath = router.normalize(unwrapHashlineHeaderPath(requestedPath));
	if (!router.canHandle(unwrappedPath)) return undefined;
	const wholeFilePath = router.peelWriteSelector(unwrappedPath, "edit");
	const authority = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(wholeFilePath)?.[1] ?? "";
	const userInfo = authority.includes("@") ? authority.slice(0, authority.lastIndexOf("@")) : "";
	if (userInfo.includes(":")) {
		throw new Error(
			"Internal edit resource URLs must not contain passwords; configure credentials on the host alias instead",
		);
	}
	const url = parseInternalUrl(wholeFilePath);
	if (url.password) {
		throw new Error(
			"Internal edit resource URLs must not contain passwords; configure credentials on the host alias instead",
		);
	}
	const scheme = normalizeScheme(url);
	if (LOCAL_BACKED_INTERNAL_SCHEMES[scheme]) return undefined;
	const handler = mutableHandlerForTarget(scheme, op, move, wholeFilePath);
	const canonicalPath = handler.canonicalKey?.(url) ?? wholeFilePath;
	return {
		kind: "internal",
		scheme,
		requestedPath,
		url,
		handler,
		canonicalPath,
		// Keep the authored URL as a virtual-resource alias. WHATWG href
		// percent-encodes Unicode paths, while native lookups use the patch header.
		displayPath: wholeFilePath,
	};
}

function classifyRemoteKind(kind: "directory" | "file" | "missing" | "other", displayPath: string): void {
	if (kind === "missing") throw new Error(`File not found: ${displayPath}`);
	if (kind === "directory") throw new Error(`Cannot edit remote directory: ${displayPath}`);
	if (kind === "other") throw new Error(`Cannot edit remote special file: ${displayPath}`);
}

async function readInternalTargetText(
	target: Extract<EditTarget, { kind: "internal" }>,
	context: EditTargetContext,
	knownKind?: "file",
): Promise<string> {
	if (!knownKind) {
		if (!target.handler.stat) throw new Error(`Cannot stat internal edit target: ${target.displayPath}`);
		const kind = await target.handler.stat(target.url, resolveContext(context));
		classifyRemoteKind(kind, target.displayPath);
	}
	const resource = await target.handler.resolve(target.url, resolveContext(context));
	if (resource.isDirectory) throw new Error(`Cannot edit remote directory: ${target.displayPath}`);
	if (resource.immutable) throw new Error(`Cannot edit immutable remote resource: ${target.displayPath}`);
	// EditSession applies the native auto-generated-file guard when this content
	// is preloaded as a virtual resource.
	if (typeof resource.content !== "string")
		throw new Error(`Cannot edit binary remote resource: ${target.displayPath}`);
	return resource.content;
}

async function preflightInternalTarget(
	target: Extract<EditTarget, { kind: "internal" }>,
	context: EditTargetContext,
	op: EditTargetOperation,
	allowMissing: boolean,
): Promise<"file" | "missing"> {
	if (!target.handler.stat) throw new Error(`Cannot stat internal edit target: ${target.displayPath}`);
	const kind = await target.handler.stat(target.url, resolveContext(context));
	if (kind === "missing" && (op === "create" || allowMissing)) return "missing";
	classifyRemoteKind(kind, target.displayPath);
	return "file";
}

export async function resolveEditTarget(
	session: ToolSession,
	path: string,
	options: ResolveEditTargetOptions = {},
): Promise<EditTarget> {
	const op = options.op ?? "update";
	const internalTarget = tryParseInternalEditTarget(path, op, Boolean(options.move));
	if (options.enforcePlanMode !== false) {
		await enforcePlanModeWrite(session, path, { op, move: options.move, signal: options.signal });
	}

	if (internalTarget) {
		const context = options.context ?? (await contextFromSession(session, options.signal));
		if (internalTarget.handler.edit && op === "update" && !options.move) {
			try {
				const remoteSource = await internalTarget.handler.edit.fetch(internalTarget.url, resolveContext(context));
				return {
					...internalTarget,
					remoteSource,
					remoteLocation: remoteSource,
					observedKind: "file",
					canonicalPath: remoteVirtualUrl(remoteSource, internalTarget.displayPath),
				};
			} catch (error) {
				if (
					!(error instanceof RemoteEditMissingError) ||
					!options.allowMissing ||
					!internalTarget.handler.stat ||
					!internalTarget.handler.write
				)
					throw error;
			}
		}
		const remoteLocation = await internalTarget.handler.edit?.locate(internalTarget.url, resolveContext(context));
		if (internalTarget.handler.edit && !remoteLocation)
			throw new Error(`Cannot locate remote edit resource: ${internalTarget.displayPath}`);
		const target = {
			...internalTarget,
			remoteLocation,
			canonicalPath: remoteLocation
				? remoteVirtualUrl(remoteLocation, internalTarget.displayPath)
				: internalTarget.canonicalPath,
		};
		const observedKind = await preflightInternalTarget(target, context, op, options.allowMissing ?? false);
		return { ...target, observedKind };
	}

	const absolutePath = await resolvePlanPath(session, path, options.signal);
	if (options.assertLocalEditable) {
		await assertEditableFile(absolutePath, path);
	}
	return {
		kind: "local",
		requestedPath: path,
		absolutePath,
		displayPath: path,
		canonicalPath: absolutePath,
	};
}

export async function resolveEditVirtualResource(
	session: ToolSession,
	path: string,
	options: ResolveEditTargetOptions = {},
): Promise<ResolvedEditVirtualResource | undefined> {
	const context = options.context ?? (await contextFromSession(session, options.signal));
	const target = await resolveEditTarget(session, path, { ...options, allowMissing: true, context });
	if (target.kind === "local") return undefined;
	let content: string | undefined;
	let remoteSource: RemoteEditSource | undefined;
	if (target.observedKind !== "missing") {
		if (target.handler.edit) {
			remoteSource = target.remoteSource ?? (await target.handler.edit.fetch(target.url, resolveContext(context)));
			if (
				target.remoteLocation &&
				(remoteSource.target !== target.remoteLocation.target || remoteSource.path !== target.remoteLocation.path)
			) {
				throw new Error(`Remote edit target changed while it was being read: ${target.displayPath}`);
			}
			content = remoteSource.content;
		} else {
			content = await readInternalTargetText(target, context, "file");
		}
	}
	return {
		target,
		remoteSource,
		resource: { canonicalUrl: target.canonicalPath, displayUrl: target.displayPath, content },
	};
}

function protocolAuthority(target: InternalEditTarget): string {
	const match = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)/i.exec(target.canonicalPath);
	if (!match) throw new Error(`Invalid canonical internal edit URL: ${target.displayPath}`);
	return `${match[1].toLowerCase()}://${match[2]}`;
}

/** Validate every move before the batch can write any file; repeat at commit as a trust boundary. */
export function assertInternalEditMove(source: InternalEditTarget, destination: InternalEditTarget): void {
	if (
		source.handler !== destination.handler ||
		source.scheme !== destination.scheme ||
		protocolAuthority(source) !== protocolAuthority(destination) ||
		(source.remoteLocation !== undefined && destination.remoteLocation?.target !== source.remoteLocation.target)
	) {
		throw new Error(
			"Remote move destination must use the same protocol authority and resolved destination as the source",
		);
	}
}

export async function applyInternalEditWrite(
	source: InternalEditTarget,
	request: InternalEditWriteRequest,
	context: EditTargetContext,
	destination?: InternalEditTarget,
): Promise<string> {
	if (request.op === "delete") {
		if (!source.handler.delete) throw new Error(`Cannot delete internal URL: ${source.displayPath}`);
		await source.handler.delete(source.url, writeContext(context, source.remoteLocation));
		return "";
	}
	if (request.op === "move") {
		if (!destination || !request.moveTo) {
			throw new Error(`Internal edit move is missing a resolved destination: ${source.displayPath}`);
		}
		assertInternalEditMove(source, destination);
		if (!source.handler.move) throw new Error(`Cannot move internal URL: ${source.displayPath}`);
		await source.handler.move(
			source.url,
			destination.url,
			request.content,
			writeContext(context, source.remoteLocation),
		);
		return request.content ?? "";
	}
	if (request.op !== "create" && request.op !== "update") {
		throw new Error(`Unsupported internal edit operation: ${request.op}`);
	}
	if (request.content === undefined) {
		throw new Error(`Internal edit ${request.op} is missing content: ${source.displayPath}`);
	}
	if (!source.handler.write) throw new Error(`Cannot write internal URL: ${source.displayPath}`);
	await source.handler.write(source.url, request.content, {
		...writeContext(context, source.remoteLocation),
		exclusiveRemoteCreate: request.op === "create" ? true : undefined,
	});
	return request.content;
}
