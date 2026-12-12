import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { CustomToolContext } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools";
import { bridgeValueFromToolResult } from "@oh-my-pi/pi-coding-agent/eval/js/tool-bridge";
import { MCPTool, type MCPToolDefinition } from "@oh-my-pi/pi-coding-agent/mcp";
import { mcpNamespaceValue } from "@oh-my-pi/pi-coding-agent/mcp/eval-namespaces";
import type { MCPServerConnection, MCPToolCallResult } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { TempDir } from "@oh-my-pi/pi-utils";
import { INTENT_FIELD } from "@oh-my-pi/pi-wire";
import { createMockConnection, createMockTransport } from "./mcp-test-utils";

type CapturedRequest = {
	method: string;
	params: Record<string, unknown> | undefined;
};

const unusedContext = {} as CustomToolContext;

const searchSchema: MCPToolDefinition["inputSchema"] = {
	type: "object",
	properties: {
		symbol: { type: "string" },
		language: { type: "string" },
		file: { type: "string" },
		line: { type: "number" },
		column: { type: "number" },
		filters: { type: "object" },
		exact: { type: "boolean" },
	},
	required: ["symbol", "language"],
};

function createCapturedConnection(calls: CapturedRequest[]): MCPServerConnection {
	const transport = createMockTransport(
		new Map([["tools/call", [{ content: [{ type: "text", text: "ok" }] }]]]),
		(method, params) => calls.push({ method, params }),
	);
	return createMockConnection({ tools: {} }, transport);
}

const imageToolDefinition: MCPToolDefinition = {
	name: "read_image_with_model",
	description: "Read an image from a local filesystem path",
	inputSchema: {
		type: "object",
		properties: {
			image_path: { type: "string" },
		},
		required: ["image_path"],
	},
};

async function createLocalImageContext(
	tempDir: TempDir,
): Promise<{ context: CustomToolContext; expectedPath: string }> {
	const artifactsDir = tempDir.join("artifacts");
	const writtenPath = path.join(artifactsDir, "local", "image-issue.png");
	await Bun.write(writtenPath, "png bytes");
	const expectedPath = await fs.realpath(writtenPath);
	return {
		context: {
			localProtocolOptions: {
				getArtifactsDir: () => artifactsDir,
				getSessionId: () => "session-id",
			},
		} as CustomToolContext,
		expectedPath,
	};
}

async function expectForwarded(
	inputSchema: MCPToolDefinition["inputSchema"],
	args: Record<string, unknown>,
	expected: Record<string, unknown>,
	context = unusedContext,
) {
	const calls: CapturedRequest[] = [];
	await new MCPTool(createCapturedConnection(calls), { name: "search", inputSchema }).execute(
		"call",
		args,
		undefined,
		context,
	);
	expect(calls).toEqual([{ method: "tools/call", params: { name: "search", arguments: expected } }]);
}

describe("MCP tool arguments", () => {
	it("preserves nested required null values", async () => {
		const payload = { keep: null };
		await expectForwarded(
			{
				type: "object",
				properties: { payload: { type: "object", properties: { keep: { type: "null" } }, required: ["keep"] } },
				required: ["payload"],
			},
			{ payload },
			{ payload },
		);
	});

	it("omits optional empty placeholders without dropping required or falsy values", async () => {
		const kept = { symbol: "Foo", language: "", line: 0, exact: false };
		await expectForwarded(searchSchema, { ...kept, file: "", filters: {} }, kept);
	});

	const intent = { [INTENT_FIELD]: "token" };
	const intentProperty = { properties: { i: { type: "string" } }, required: ["i"] };
	type SchemaCase = [string, Omit<MCPToolDefinition["inputSchema"], "type">, boolean, Record<string, unknown>?];
	const schemas: SchemaCase[] = [
		["ordinary search", searchSchema, false, { symbol: "Foo", language: "TypeScript" }],
		["declared property", intentProperty, true],
		[
			"closed property names",
			{ properties: { value: {} }, propertyNames: { type: "string" }, additionalProperties: false },
			false,
			{ value: "x" },
		],
		["object const", { const: intent }, true],
		["object enum", { enum: [intent] }, true],
		["false property", { properties: { i: false } }, false],
		["false pattern", { patternProperties: { "^i$": false } }, false],
		["unevaluated properties", { unevaluatedProperties: { type: "string" }, minProperties: 1 }, true],
		["forbidden required property", { not: { required: ["i"] } }, false],
		["admitted property name", { propertyNames: { const: INTENT_FIELD }, minProperties: 1 }, true],
		[
			"excluded property name",
			{ properties: { value: { type: "string" } }, propertyNames: { not: { const: INTENT_FIELD } } },
			false,
			{ value: "x" },
		],
		[
			"referenced definition",
			{ $ref: "#/$defs/input", $defs: { input: { type: "object", ...intentProperty } } },
			true,
		],
		[
			"legacy dependencies",
			{ properties: { mode: { type: "string" } }, dependencies: { mode: [INTENT_FIELD] } },
			true,
			{ mode: "active" },
		],
		[
			"unreferenced definition",
			{ ...searchSchema, $defs: { unused: { type: "object", ...intentProperty } } },
			false,
			{ symbol: "Foo", language: "TypeScript" },
		],
	];
	it.each(schemas.map(([name, schema, ownsIntent, args = {}]) => [name, schema, ownsIntent, args] as const))(
		"forwards intent only when the MCP schema owns it: %s",
		async (_name, schema, ownsIntent, args = {}) => {
			await expectForwarded(
				{ type: "object", ...schema },
				{ ...args, ...intent },
				ownsIntent ? { ...args, ...intent } : args,
			);
		},
	);

	it("resolves only standalone local image paths before tools/call", async () => {
		using tempDir = TempDir.createSync("pi-mcp-local-image-");
		const { context, expectedPath } = await createLocalImageContext(tempDir);
		for (const [input, output] of [
			["local://image-issue.png", expectedPath],
			["Attached notes/local://image-issue.png", "Attached notes/local://image-issue.png"],
		]) {
			await expectForwarded(imageToolDefinition.inputSchema, { image_path: input }, { image_path: output }, context);
		}
	});
});

describe("MCP undiagnosed results", () => {
	it.each([true, false])(
		"settles an aborted call once without waiting for the owner's unrelated rebind (pre-aborted: %s)",
		async preAborted => {
			const gate = Promise.withResolvers<void>();
			const settling = Promise.withResolvers<void>();
			const caller = new AbortController();
			const reason = new Error("cancel this call only");
			const calls: CapturedRequest[] = [];
			const connection = createCapturedConnection(calls);
			let settlements = 0;
			const tool = new MCPTool(
				connection,
				{ name: "test", inputSchema: { type: "object" } },
				undefined,
				() => () => {
					settlements++;
					settling.resolve();
					return gate.promise;
				},
			);
			if (preAborted) caller.abort(reason);
			const execution = tool.execute("abort", {}, undefined, unusedContext, caller.signal);
			if (!preAborted) {
				await settling.promise;
				caller.abort(reason);
			}
			try {
				await expect(execution).rejects.toBe(reason);
				expect(settlements).toBe(1);
				expect(calls).toHaveLength(preAborted ? 0 : 1);
			} finally {
				gate.resolve();
			}
		},
	);

	const definition: MCPToolDefinition = {
		name: "validate",
		inputSchema: { type: "object" },
		annotations: { destructiveHint: true },
	};

	it("exposes execution uncertainty without replacing the server payload or retrying", async () => {
		const payload = { success: false, message: null, data: null };
		const upstream = {
			content: [{ type: "text", text: JSON.stringify(payload) }],
			structuredContent: payload,
			_meta: { requestId: "validation-request" },
			isError: false,
		} satisfies MCPToolCallResult;
		let calls = 0;
		let reconnects = 0;
		const connection = createMockConnection(
			{ tools: {} },
			createMockTransport(new Map([["tools/call", [upstream]]]), () => calls++),
		);
		const tool = new MCPTool(connection, definition, async () => {
			reconnects++;
			return connection;
		});

		const result = await tool.execute("validation", {}, undefined, unusedContext);
		const value = bridgeValueFromToolResult(tool.name, {}, result);
		if (typeof value !== "object" || value === null || !("text" in value) || !("details" in value)) {
			throw new Error("Expected an MCP bridge value");
		}

		expect(calls).toBe(1);
		expect(reconnects).toBe(0);
		expect(result.isError).toBeUndefined();
		expect(result.details?.isError).toBe(false);
		expect(value.hasError).toBeUndefined();
		expect(result.details?.structuredContent).toBe(payload);
		expect(result.details?.rawContent).toBe(upstream.content);
		expect(result.details?.mcpMeta).toBe(upstream._meta);
		expect(result.content[0]).toEqual(upstream.content[0]);
		expect(result.details?.diagnostic).toMatchObject({
			source: "client",
			kind: "undiagnosed_server_result",
			executionOutcome: "unknown",
			automaticRetry: false,
		});
		const namespace = await mcpNamespaceValue("validation.check", result, {
			getArtifactsDir: () => import.meta.dir,
			getSessionId: () => "test",
		});
		if (typeof namespace !== "object" || namespace === null || !("diagnostic" in namespace))
			throw new Error("Client guidance was dropped by the namespace");
		expect(namespace.diagnostic).toEqual(result.details?.diagnostic);
		expect(namespace.structured).toEqual(payload);
		expect(calls).toBe(1);
		const diagnostics = result.content.flatMap(block =>
			block.type === "text"
				? [...block.text.matchAll(/```json\n([\s\S]*?)\n```/g)].map(match => JSON.parse(match[1]!))
				: [],
		);
		expect(diagnostics).toEqual([{ diagnostic: result.details?.diagnostic }]);
	});

	it("recognizes a text-only failure envelope while preserving standard MCP isError", async () => {
		const payload = { success: false, message: null, data: null };
		const upstream: MCPToolCallResult = {
			content: [{ type: "text", text: JSON.stringify(payload) }],
			isError: true,
		};
		const connection = createMockConnection(
			{ tools: {} },
			createMockTransport(new Map([["tools/call", [upstream]]])),
		);
		const rebind = Promise.withResolvers<void>();
		let settlements = 0;
		const tool = new MCPTool(connection, definition, undefined, () => () => {
			settlements++;
			return rebind.promise;
		});
		try {
			const result = await tool.execute("validation-error", {}, undefined, unusedContext);
			expect(settlements).toBe(1);
			expect(result.isError).toBe(true);
			expect(result.details?.isError).toBe(true);
			expect(result.details?.rawContent).toBe(upstream.content);
			expect(result.details?.diagnostic?.executionOutcome).toBe("unknown");
			expect(result.details?.structuredContent).toBeUndefined();
		} finally {
			rebind.resolve();
		}
	});

	it.each([
		{ success: false },
		{ success: false, message: "Validation rejected the input", data: null },
		{ success: false, message: null, data: { failures: ["Invalid configuration"] } },
		{ success: false, message: null, data: false },
		{ success: false, message: null, data: 0 },
		{ success: false, message: null, data: [] },
		{ success: false, message: null, data: null, reason: "Already completed" },
		{ success: true, message: null, data: null },
	])("leaves domain results and useful diagnostics unchanged: %j", async payload => {
		const upstream = {
			content: [{ type: "text", text: JSON.stringify(payload) }],
			structuredContent: payload,
			isError: false,
		} satisfies MCPToolCallResult;
		const connection = createMockConnection(
			{ tools: {} },
			createMockTransport(new Map([["tools/call", [upstream]]])),
		);

		const result = await new MCPTool(connection, definition).execute("domain-result", {}, undefined, unusedContext);

		expect(result.details?.diagnostic).toBeUndefined();
		expect(result.isError).toBeUndefined();
		expect(result.content).toEqual(upstream.content);
	});

	it("does not call a failure undiagnosed when explanatory content is present", async () => {
		const payload = { success: false, message: null, data: null };
		const upstream: MCPToolCallResult = {
			content: [
				{ type: "text", text: JSON.stringify(payload) },
				{ type: "text", text: "Validation found an invalid configuration; inspect the generated report." },
			],
			structuredContent: payload,
			isError: true,
		};
		const connection = createMockConnection(
			{ tools: {} },
			createMockTransport(new Map([["tools/call", [upstream]]])),
		);

		const result = await new MCPTool(connection, definition).execute(
			"diagnosed-result",
			{},
			undefined,
			unusedContext,
		);

		expect(result.details?.diagnostic).toBeUndefined();
		expect(result.isError).toBe(true);
	});
});
