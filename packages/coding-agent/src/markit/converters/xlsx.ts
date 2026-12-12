// Adapted from markit-ai (MIT). See ../NOTICE.

import { ZipPackage } from "@oh-my-pi/pi-utils/ar";
import { type ConversionResult, type Converter, type StreamInfo, streamMatches } from "../types";
import { attribute, childElements, firstChild, nodeText, readRelationships, readXmlPart } from "./xml";

const EXTENSIONS = [".xlsx"];
const MIMETYPES = ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"];

function stringItemText(item: Bun.XML.Node | undefined): string {
	const text = firstChild(item, "t");
	if (text) return nodeText(text);
	let result = "";
	for (const run of childElements(item, "r")) result += nodeText(firstChild(run, "t"));
	return result;
}

function cellValue(cell: Bun.XML.Node, shared: string[]): string {
	switch (attribute(cell, "t")) {
		case "s": {
			const index = firstChild(cell, "v");
			return index ? (shared[Number(nodeText(index))] ?? "") : "";
		}
		case "inlineStr":
			return stringItemText(firstChild(cell, "is"));
		case "b":
			return nodeText(firstChild(cell, "v")) === "1" ? "TRUE" : "FALSE";
		default:
			return nodeText(firstChild(cell, "v"));
	}
}

export class XlsxConverter implements Converter {
	name = "xlsx";

	accepts(streamInfo: StreamInfo): boolean {
		return streamMatches(streamInfo, EXTENSIONS, MIMETYPES);
	}

	async convert(input: Buffer, _streamInfo: StreamInfo): Promise<ConversionResult> {
		const zip = await ZipPackage.open(input);
		const sst = await readXmlPart(zip, "xl/sharedStrings.xml", "sst");
		const shared = Array.from(childElements(sst, "si"), stringItemText);
		if (!zip.members.has("xl/workbook.xml")) throw new Error("Invalid XLSX: missing workbook.xml");
		const workbook = await readXmlPart(zip, "xl/workbook.xml", "workbook");
		if (!workbook) throw new Error("Invalid XLSX: missing workbook element");
		const sheets = Array.from(childElements(firstChild(workbook, "sheets"), "sheet"));
		if (sheets.length === 0) throw new Error("Invalid XLSX: workbook contains no sheets");
		const relationships = await readRelationships(zip, "xl/_rels/workbook.xml.rels");
		const sections: string[] = [];
		for (const sheet of sheets) {
			const sheetName = attribute(sheet, "name") ?? "";
			const relationshipId = attribute(sheet, "id");
			const target = relationshipId ? relationships.get(relationshipId) : undefined;
			if (!target) throw new Error(`Invalid XLSX: missing worksheet relationship for '${sheetName}'`);
			const sheetPath = target.startsWith("/") ? target.slice(1) : `xl/${target}`;
			if (!zip.members.has(sheetPath)) throw new Error(`Invalid XLSX: missing worksheet '${sheetPath}'`);
			const worksheet = await readXmlPart(zip, sheetPath, "worksheet");
			if (!worksheet) throw new Error(`Invalid XLSX: missing worksheet element in '${sheetPath}'`);
			sections.push(`## ${sheetName}`);
			const tableRows: string[][] = [];
			let maxCols = 0;
			for (const row of childElements(firstChild(worksheet, "sheetData"), "row")) {
				const values = Array.from(childElements(row, "c"), cell => cellValue(cell, shared));
				maxCols = Math.max(maxCols, values.length);
				tableRows.push(values);
			}
			if (tableRows.length === 0) continue;
			const lines: string[] = [];
			for (const row of tableRows) {
				while (row.length < maxCols) row.push("");
				lines.push(`| ${row.join(" | ")} |`);
				if (lines.length === 1) lines.push(`| ${row.map(() => "---").join(" | ")} |`);
			}
			sections.push(lines.join("\n"));
		}
		return { markdown: sections.join("\n\n") };
	}
}
