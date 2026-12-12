import type { ZipPackage } from "@oh-my-pi/pi-utils/ar";

function localName(name: string): string {
	const colon = name.indexOf(":");
	return colon < 0 ? name : name.slice(colon + 1);
}

/** Read an XML package part using its declared encoding. Parse errors identify the offending member. */
export async function readXmlPart(zip: ZipPackage, path: string, rootName: string): Promise<Bun.XML.Node | undefined> {
	const bytes = await zip.readBytes(path);
	if (!bytes) return undefined;
	try {
		const root = Bun.XML.parse(bytes, { compact: false });
		return localName(root.name) === localName(rootName) ? root : undefined;
	} catch (error) {
		if (error instanceof SyntaxError) throw new SyntaxError(`${path}: ${error.message}`, { cause: error });
		throw error;
	}
}

function hasName(item: Bun.XML.Node["children"][number], name: string): item is Bun.XML.Node {
	return typeof item === "object" && "name" in item && localName(item.name) === localName(name);
}

/** Direct children with this local name, in document order; namespace prefixes are arbitrary. */
export function* childElements(node: Bun.XML.Node | undefined, name: string): IterableIterator<Bun.XML.Node> {
	if (!node) return;
	for (const item of node.children) {
		if (hasName(item, name)) yield item;
	}
}

/** First direct child with this local name, if present. */
export function firstChild(node: Bun.XML.Node | undefined, name: string): Bun.XML.Node | undefined {
	if (!node) return undefined;
	for (const item of node.children) {
		if (hasName(item, name)) return item;
	}
	return undefined;
}

/** Find an attribute by qualified or local name without rewriting the XML or its text. */
export function attribute(node: Bun.XML.Node, name: string): string | undefined {
	if (Object.hasOwn(node.attributes, name)) return node.attributes[name];
	const wanted = localName(name);
	for (const key in node.attributes) {
		if (localName(key) === wanted) return node.attributes[key];
	}
	return undefined;
}

/** An element's own text, preserving whitespace, leading zeros and CDATA. */
export function nodeText(node: Bun.XML.Node | undefined): string {
	if (!node) return "";
	let text = "";
	for (const item of node.children) {
		if (typeof item === "string") text += item;
	}
	return text;
}

/** Resolve Office relationship IDs to their stored targets; callers interpret targets relative to the owning part. */
export async function readRelationships(zip: ZipPackage, path: string): Promise<Map<string, string>> {
	const relationships = await readXmlPart(zip, path, "Relationships");
	const targets = new Map<string, string>();
	for (const { attributes } of childElements(relationships, "Relationship")) {
		if (attributes.Id && attributes.Target) targets.set(attributes.Id, attributes.Target);
	}
	return targets;
}
