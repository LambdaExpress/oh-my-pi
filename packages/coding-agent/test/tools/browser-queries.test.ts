import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { disposeAllVmContexts } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { releaseAllTabs } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import { TERN_KIT_SOURCE } from "@oh-my-pi/pi-coding-agent/tools/browser/tern/page-kit";
import { browserHarness, browserValue, htmlUrl } from "../helpers/Ucodingagen5";
import { chromiumAvailable } from "./chromium-probe";

const CHROMIUM_AVAILABLE = await chromiumAvailable();
const { invoke, tab } = browserHarness();
const main = tab("queries");
const names = tab("queries-role-names");
const ax = tab("queries-role-ax");

async function call(method: string, args: unknown[] = []): Promise<unknown> {
	return browserValue(await main.call(method, ...args));
}

async function run(code: string): Promise<unknown> {
	return browserValue(await main.run(code));
}

beforeAll(async () => {
	if (!CHROMIUM_AVAILABLE) return;
	const html = `<!doctype html>
		<style>#styled { color: rgb(1, 2, 3); display: block; } #hidden { display: none; }</style>
		<label for="username">User name</label><input id="username" value="alice">
		<label>Wrapped field <input id="wrapped" value="wrapped-value"></label>
		<input id="aria" aria-label="Secret code" value="1234">
		<input id="placeholder" placeholder="Search records" value="needle">
		<div data-testid="status-card">Ready</div>
		<img alt="Company logo" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==">
		<div title="Helpful details">Titled content</div>
		<button id="save-long">Save Changes</button><button id="save-exact">Save</button>
		<div id="copy">Hello <strong>world</strong></div>
		<div class="item">one</div><div class="item">two</div>
		<div id="styled">Styled</div><div id="hidden">Hidden</div>
		<button id="enabled">Enabled</button><button id="disabled" disabled>Disabled</button>
		<input id="checked" type="checkbox" checked><input id="unchecked" type="checkbox">
		<div id="empty"></div>`;
	await main.open(htmlUrl(html));
	const namesHtml = `<!doctype html>
		<button title="Open the cart">Cart</button>
		<button><span aria-hidden="true">⚙</span> Settings</button>
		<button><img alt="bogusz's logo" src="data:,"> bogusz</button>
		<button>Sign
			in</button>
		<button>Save<span hidden>!</span></button>
		<button><div>Next</div><div>step</div></button>
		<button><span aria-label="Close dialog">×</span></button>
		<input type="submit">
		<input placeholder="Email">
		<input aria-placeholder="Search records">
		<button><span style="visibility:hidden">x</span>Keep</button>
		<button><span style="visibility:hidden">Hid<b style="visibility:visible">Shown</b></span></button>
		<button>Pick <select><option>Red</option><option selected>Blue</option></select></button>
		<label for="quantity">Size <input value="10"></label><input id="quantity">
		<button aria-labelledby="draft-label"></button><span id="draft-label" style="visibility:hidden"><b>Save draft</b></span>
		<button aria-labelledby="discard-label"></button><span id="discard-label" style="visibility:hidden">Discard<span style="display:none"> draft</span></span>
		<button aria-labelledby="publish-label"></button><span id="publish-label" style="visibility:hidden">Publish<span aria-hidden="true"> now</span></span>
		<button aria-labelledby="archive-label"></button><span id="archive-label" hidden>Archive <b>item</b></span>
		<span id="trash-label">Trash</span>
		<ul role="tree"><li role="treeitem"><input type="checkbox">Node</li><li role="treeitem"><select multiple><option selected>Red</option><option selected>Blue</option></select></li><li role="treeitem"><select aria-label="Palette"><option selected>Green</option></select></li><li role="treeitem"><input type="button" value="Delete" aria-label="Remove"></li><li role="treeitem"><input type="range" aria-valuetext="Medium" value="50"></li><li role="treeitem"><img alt="Delete" aria-labelledby="trash-label" src="data:,"></li></ul>`;
	await names.open(htmlUrl(namesHtml));
	// Markup whose role or name the page-side role/ handler computed differently from Chrome's accessibility tree.
	const axHtml = `<!doctype html>
		<style>#buy::before { content: "Buy "; }</style><button id="buy">now</button>
		<section aria-labelledby="file-target"></section><input id="file-target" type="file">
		<input list="colors"><datalist id="colors"><option>Red</option></datalist>
		<table><tr><th>Row one</th><td>1</td></tr><tr><th>Row two</th><td>2</td></tr></table>
		<details><summary>More</summary>Folded text</details>
		<label for="both">First</label><label for="both">Second</label><input id="both">
		<button>A<br>B</button>
		<div role="option">Stray option</div>
		<div aria-hidden="true"><button>Muted</button></div>
		<button style="visibility: hidden">Invisible</button>
		<video controls src="data:,"></video><input type="date">
		<div id="host"></div>
		<script>
			const shadow = document.getElementById("host").attachShadow({ mode: "open" });
			shadow.innerHTML = "<button>Shadow</button>";
			shadow.querySelector("button").onclick = event => { event.target.textContent = "Shadow clicked"; };
		</script>`;
	await ax.open(htmlUrl(axHtml));
});

afterAll(async () => {
	await releaseAllTabs({ kill: true });
	await disposeAllVmContexts();
});

describe.skipIf(!CHROMIUM_AVAILABLE)("browser semantic selectors and queries", () => {
	it("resolves semantic selector prefixes, role names, and exact role names", async () => {
		expect(await call("value", ["label/User name"])).toBe("alice");
		expect(await call("value", ["label/Wrapped field"])).toBe("wrapped-value");
		expect(await call("value", ["label/Secret code"])).toBe("1234");
		expect(await call("value", ["placeholder/Search records"])).toBe("needle");
		expect(await call("text", ["testid/status-card"])).toBe("Ready");
		expect(await call("attr", ["alt/Company", "alt"])).toBe("Company logo");
		expect(await call("text", ["title/Helpful"])).toBe("Titled content");
		expect(await call("text", ['role/button[name="save"]'])).toBe("Save Changes");
		expect(await call("text", ['role/button[name="save" exact]'])).toBe("Save");
		expect(await call("count", ["role/button"])).toBe(4);
	});

	it.each([
		["a title does not replace the text content", "button", "Cart"],
		["aria-hidden text is left out", "button", "Settings"],
		["an embedded image contributes its alt", "button", "bogusz's logo bogusz"],
		["whitespace collapses", "button", "Sign in"],
		["hidden text is left out", "button", "Save"],
		["block children are separated", "button", "Next step"],
		["a child's aria-label replaces its text", "button", "Close dialog"],
		["a textbox is named by its placeholder", "textbox", "Email"],
		["a textbox is named by its aria-placeholder", "textbox", "Search records"],
		["visibility: hidden text is left out", "button", "Keep"],
		["visible text inside a visibility: hidden parent stays", "button", "Shown"],
		["a nested select contributes its selected option", "button", "Pick Blue"],
		["a label contributes another field's value", "textbox", "Size 10"],
		["aria-labelledby points at hidden text", "button", "Save draft"],
		["a checkbox's value is not its text", "treeitem", "Node"],
		["a multi-select contributes every selected option", "treeitem", "Red Blue"],
		["a nested select contributes its value, not its label", "treeitem", "Green"],
		["a nested input button contributes its label", "treeitem", "Remove"],
		["a hidden aria-labelledby target keeps its display: none text", "button", "Discard draft"],
		["a nested range contributes its ARIA value text", "treeitem", "Medium"],
		["a nested image's aria-labelledby wins over its alt", "treeitem", "Trash"],
		["a hidden aria-labelledby target keeps its aria-hidden text", "button", "Publish now"],
		["a display-hidden aria-labelledby target is read whole", "button", "Archive item"],
	])("matches role/ exact names to the name observe() shows when %s", async (_, role, elementName) => {
		const value = browserValue<number>(
			await names.run(`const observed = (await tab.observe()).elements.find(entry => entry.role === ${JSON.stringify(role)} && entry.name.trim() === ${JSON.stringify(elementName)});
			return observed && await tab.count(\`role/${role}[name="\${observed.name}" exact]\`);`),
		);
		expect(value).toBe(1);
	});

	it("reselects a submit input by its observed native default caption", async () => {
		const value = browserValue<{ name: string; count: number }>(
			await names.run(`for (const element of (await tab.observe()).elements.filter(entry => entry.role === "button")) {
				const submit = await (await tab.id(element.id)).evaluate(node => node.localName === "input" && node.type === "submit");
				if (submit) return { name: element.name, count: await tab.count(\`role/button[name=\${JSON.stringify(element.name)} exact]\`) };
			}
			throw new Error("Expected the submit input in the observation");`),
		);
		expect(value.name.length).toBeGreaterThan(0);
		expect(value.count).toBe(1);
	});

	it("matches role/ exact names to every name the Tern page kit's observe() shows", async () => {
		const value = browserValue<[string, number][]>(
			await names.run(`await tab.evaluate(${JSON.stringify(`(function () {\n${TERN_KIT_SOURCE}\n})()`)});
			return await tab.evaluate(() => {
				const kit = globalThis.__ompTernKit;
				return kit.observe({}).elements
					.filter(entry => entry.name && ["button", "textbox", "treeitem"].includes(entry.role))
					.map(entry => [entry.name, kit.count({ engine: "role", query: entry.role + '[name="' + entry.name + '" exact]' })]);
			});`),
		);
		const named = value ?? [];
		expect(named.map(([observed]) => observed)).toEqual(
			expect.arrayContaining([
				"Cart",
				"Settings",
				"Keep",
				"Shown",
				"Pick Blue",
				"Size 10",
				"Search records",
				"Save draft",
				"Node",
			]),
		);
		expect(named.filter(([, matched]) => matched !== 1)).toEqual([]);
	});

	it("collapses whitespace in the queried role/ name and skips a title that is not the button's name", async () => {
		const value = browserValue<number[]>(
			await names.run(
				`return [await tab.count('role/button[name="Sign   in" exact]'), await tab.count('role/button[name="Open the cart" exact]')];`,
			),
		);
		expect(value).toEqual([1, 0]);
	});

	it.each([
		["CSS generated content is part of the name", "button", "Buy now"],
		["a th that starts a row is a row header", "rowheader", "Row one"],
		["a summary is Chrome's disclosure triangle", "DisclosureTriangle", "More"],
		["every label of a field names it", "textbox", "First Second"],
		["a line break separates words", "button", "A B"],
		["the button sits in an open shadow root", "button", "Shadow"],
	])(
		"matches role/ to the role and name Chrome's accessibility tree reports when %s",
		async (_, role, elementName) => {
			const value = browserValue<[boolean, number]>(
				await ax.run(`const observed = (await tab.observe({ includeAll: true })).elements.some(entry => entry.role === ${JSON.stringify(role)} && entry.name === ${JSON.stringify(elementName)});
			return [observed, await tab.count(${JSON.stringify(`role/${role}[name="${elementName}" exact]`)})];`),
			);
			expect(value).toEqual([true, 1]);
		},
	);

	it("names a region after the file input it is labelled by, and finds a datalist field as a combobox", async () => {
		const value = browserValue<[string, number, number]>(
			await ax.run(`const region = (await tab.observe({ includeAll: true })).elements.find(entry => entry.role === "region");
			return [region?.name, await tab.count(\`role/region[name="\${region?.name}" exact]\`), await tab.count("role/combobox")];`),
		);
		const [regionName, regions, comboboxes] = value ?? [];
		// Chrome names a file input "Choose File: No file chosen" (localized); the region takes that name.
		expect(regionName).toBeTruthy();
		expect([regions, comboboxes]).toEqual([1, 1]);
	});

	it("leaves out what Chrome's accessibility tree leaves out, and the browser's own shadow controls", async () => {
		const value = browserValue<number[]>(
			await ax.run(`return await Promise.all([
				'role/button[name="Muted"]',
				'role/button[name="Invisible"]',
				"role/option",
				'role/button[name="play"]',
				'role/button[name="date picker"]',
			].map(selector => tab.count(selector)));`),
		);
		expect(value).toEqual([0, 0, 0, 0, 0]);
	});

	it("waits for, clicks inside shadow DOM, and times out on role/ selectors through the accessibility tree", async () => {
		const value = browserValue<[boolean, number, string] | null>(
			await ax.run(`const appearing = tab.waitForSelector('role/button[name="Later" exact]', { timeout: 10_000 });
			await page.evaluate(() => {
				const later = document.createElement("button");
				later.id = "later";
				later.textContent = "Later";
				document.body.append(later);
			});
			const appeared = await appearing;
			const leaving = tab.waitForSelector('role/button[name="Later" exact]', { hidden: true, timeout: 10_000 });
			await page.evaluate(() => document.getElementById("later").remove());
			await leaving;
			await tab.click('role/button[name="Shadow" exact]');
			const clicked = await tab.count('role/button[name="Shadow clicked" exact]');
			try {
				await tab.waitForSelector('role/button[name="Never" exact]', { timeout: 300 });
				return null;
			} catch (error) {
				return [Boolean(appeared), clicked, error.message];
			}`),
		);
		const [appeared, clicked, message] = value ?? [];
		expect([appeared, clicked]).toEqual([true, 1]);
		expect(message).toContain("timed out after 300ms; selector currently matches no elements");
	});

	it("returns DOM content, values, attributes, counts, boxes, styles, and query state branches", async () => {
		expect(await call("text", ["#copy"])).toBe("Hello world");
		expect(await call("html", ["#copy"])).toBe("Hello <strong>world</strong>");
		expect(await call("value", ["#username"])).toBe("alice");
		expect(await call("value", ["#missing"])).toBeNull();
		expect(await call("attr", ["#username", "id"])).toBe("username");
		expect(await call("attr", ["#username", "missing"])).toBeNull();
		expect(await call("count", [".item"])).toBe(2);
		expect(await call("box", ["#copy"])).toEqual(
			expect.objectContaining({
				x: expect.any(Number),
				y: expect.any(Number),
				width: expect.any(Number),
				height: expect.any(Number),
			}),
		);
		expect(await call("box", ["#missing"])).toBeNull();
		expect(await call("styles", ["#styled", ["color", "display"]])).toEqual({
			color: "rgb(1, 2, 3)",
			display: "block",
		});
		const defaultStyles = (await call("styles", ["#styled"])) as Record<string, string>;
		expect(defaultStyles["font-family"]).toBeTruthy();
		expect(defaultStyles.color).toBe("rgb(1, 2, 3)");
		expect(await call("styles", ["#missing"])).toBeNull();
		expect(await call("isVisible", ["#copy"])).toBe(true);
		expect(await call("isVisible", ["#hidden"])).toBe(false);
		expect(await call("isVisible", ["#missing"])).toBe(false);
		expect(await call("isEnabled", ["#enabled"])).toBe(true);
		expect(await call("isEnabled", ["#disabled"])).toBe(false);
		expect(await call("isEnabled", ["#missing"])).toBe(false);
		expect(await call("isChecked", ["#checked"])).toBe(true);
		expect(await call("isChecked", ["#unchecked"])).toBe(false);
		expect(await call("isChecked", ["#missing"])).toBe(false);
	});

	it("reads the whole page body when text or html gets no selector", async () => {
		const text = (await call("text")) as string;
		expect(text).toContain("Titled content");
		expect(text).toContain("Hello world");
		expect(await call("html")).toContain('<div id="copy">Hello <strong>world</strong></div>');
		expect(await run(`return (await tab.text()).includes("Save Changes")`)).toBe(true);
	});

	it("exposes the same read queries on element handles", async () => {
		expect(
			await run(`const element = await tab.waitFor("#username"); return {
				text: await element.text(), html: await element.html(), value: await element.value(),
				attr: await element.attr("id"), styles: await element.styles(["display"]),
				enabled: await element.isEnabled(), checked: await element.isChecked()
			}`),
		).toEqual({
			text: "",
			html: "",
			value: "alice",
			attr: "username",
			styles: { display: "inline-block" },
			enabled: true,
			checked: false,
		});
	});

	it("隐藏的首个表单返回空作用域观察，保留页面信息和选择器错误", async () => {
		const scopedName = `hidden-form-${crypto.randomUUID()}`;
		const html = `<!doctype html>
<meta charset="utf-8">
<title>隐藏表单观察</title>
<form hidden><button>隐藏操作</button></form>
<form><button>可见操作</button></form>`;
		const url = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
		try {
			await invoke({ action: "open", name: scopedName, url });
			const result = (await invoke({
				action: "run",
				name: scopedName,
				code: `const scoped = [];
for (const options of [
	{selector:"form"},
	{selector:"form",includeAll:true},
	{selector:"form",viewportOnly:true},
	{selector:"form",includeAll:true,viewportOnly:true,compact:true},
]) scoped.push(await tab.observe(options));
const full = await tab.observe();
const geometry = await page.evaluate(() => ({
	viewport: {width:innerWidth,height:innerHeight,deviceScaleFactor:devicePixelRatio},
	scroll: {
		x:scrollX,y:scrollY,width:innerWidth,height:innerHeight,
		scrollWidth:document.documentElement.scrollWidth,scrollHeight:document.documentElement.scrollHeight,
	},
}));
let missing;
try { await tab.observe({selector:"#missing-form"}); }
catch (error) { missing = {name:error.name,message:error.message}; }
return {scoped,full,geometry,missing};`,
			})) as {
				details?: {
					value?: {
						scoped: Array<{
							url: string;
							title: string;
							elements: unknown[];
							viewport: unknown;
							scroll: unknown;
						}>;
						full: { elements: Array<{ role: string; name: string }> };
						geometry: { viewport: unknown; scroll: unknown };
						missing?: { name: string; message: string };
					};
				};
			};
			const value = result.details?.value;
			expect(value).toBeDefined();
			for (const observation of value!.scoped) {
				expect(observation.elements).toEqual([]);
				expect(observation.url).toBe(url);
				expect(observation.title).toBe("隐藏表单观察");
				expect(observation.viewport).toEqual(value!.geometry.viewport);
				expect(observation.scroll).toEqual(value!.geometry.scroll);
			}
			expect(value!.full.elements.filter(element => element.role === "button").map(element => element.name)).toEqual(
				["可见操作"],
			);
			expect(value!.missing?.name).toBe("ToolError");
			expect(value!.missing?.message).toContain("#missing-form");
			expect(value!.missing?.message).toContain("matched no element");
		} finally {
			await invoke({ action: "close", name: scopedName, kill: true }).catch(() => undefined);
		}
	}, 30_000);

	it("observes and clicks rendered modal controls despite AX omissions, split text, and paused rendering", async () => {
		const modalName = `modal-${crypto.randomUUID()}`;
		const modalHtml = `<!doctype html>
<meta charset="utf-8">
<style>
body { margin:0; font:16px sans-serif; }
#backdrop { position:fixed; inset:0; background:#0006; z-index:1; }
#active-modal { position:fixed; top:40px; left:40px; width:480px; padding:24px; background:white; z-index:2; }
#confirm span { display:block; }
#scroller { height:70px; overflow:auto; border:1px solid black; }
button { margin:8px; padding:10px; }
</style>
<button id="background" onclick="recordClick('background')">继续连接到 微信消息网关</button>
<section role="dialog" style="display:none"><button>继续连接到 微信消息网关</button></section>
<section role="dialog" style="visibility:hidden"><button>继续连接到 微信消息网关</button></section>
<div id="backdrop"></div>
<section id="active-modal" role="dialog" aria-modal="true" aria-label="连接 微信消息网关">
  <button id="close">关闭</button>
  <button disabled>继续连接到 微信消息网关</button>
  <div aria-hidden="true">
    <button id="confirm" onclick="recordClick('confirm')"><span>继续连接到</span><span>微信消息网关</span></button>
  </div>
  <button id="inline" onclick="recordClick('inline')"><span>返回到 </span><strong>授权页面</strong></button>
  <div id="scroller"><div style="height:180px">说明</div>
    <button id="scroll-confirm" onclick="recordClick('scroll')"><span>滚动后 </span><strong>继续连接</strong></button>
  </div>
  <output id="status"></output>
</section>
<script>
window.clicks = [];
window.recordClick = name => { clicks.push(name); document.querySelector("#status").textContent = clicks.join(","); };
</script>`;
		try {
			await invoke({
				action: "open",
				name: modalName,
				url: `data:text/html;charset=utf-8,${encodeURIComponent(modalHtml)}`,
			});
			const result = (await invoke({
				action: "run",
				name: modalName,
				timeout: 20,
				code: `await tab.waitFor("#active-modal");
const cdp = await page.createCDPSession();
await cdp.send("Emulation.setVirtualTimePolicy", { policy:"pause" });
try {
	const all = await tab.observe();
	const viewport = await tab.observe({viewportOnly:true});
	const scoped = await tab.observe({selector:"#active-modal"});
	const onlyControl = await tab.observe({selector:"#confirm"});
	const enabledConfirm = observation => observation.elements.filter(element =>
		element.role === "button" && element.name === "继续连接到 微信消息网关" && !element.states.includes("disabled")
	).length;
	const hasScroll = observation => observation.elements.some(element => element.name === "滚动后 继续连接");
	const cached = onlyControl.elements.find(element => element.role === "button");
	if (cached) await (await tab.id(cached.id)).click();
	await tab.click("text/继续连接到 微信消息网关");
	await tab.click("text/返回到 授权页面");
	await tab.click("text/滚动后 继续连接");
	return {
		enabled:[all,viewport,scoped,onlyControl].map(enabledConfirm),
		scroll:{all:hasScroll(all),viewport:hasScroll(viewport)},
		clicks:await page.mainFrame().mainRealm().evaluate(() => clicks),
		status:await tab.text("#status"),
	};
} finally {
	await cdp.send("Emulation.setVirtualTimePolicy", {policy:"advance"});
	await cdp.detach();
}`,
			})) as { details?: Record<string, unknown> };
			expect(result.details?.value).toEqual({
				enabled: [1, 1, 1, 1],
				scroll: { all: true, viewport: false },
				clicks: ["confirm", "confirm", "inline", "scroll"],
				status: "confirm,confirm,inline,scroll",
			});
		} finally {
			await invoke({ action: "close", name: modalName, kill: true }).catch(() => undefined);
		}
	}, 30_000);

	it("waits for delayed body and scoped exact text and reports a named timeout", async () => {
		// Chromium and the worker share the CI host with other test processes; allow for scheduling delays
		// while still exercising the page's real timer and the text polling path.
		expect(
			await run(`await page.evaluate(() => {
				setTimeout(() => {
					const node = document.createElement("div");
					node.textContent = "appeared later";
					document.body.append(node);
				}, 100);
			});
			await tab.waitForText("appeared later", { timeout: 10_000 });
			return true`),
		).toBe(true);
		const mismatch = (await run(`await page.evaluate(() => {
			document.querySelector("#empty").textContent = "prefix exact scoped text suffix";
			const outside = document.createElement("div");
			outside.textContent = "exact scoped text";
			document.body.append(outside);
		});
		try {
			await tab.waitForText("exact scoped text", { selector: "#empty", exact: true, timeout: 150 });
			return null;
		} catch (error) {
			return { name: error.name, message: error.message };
		}`)) as { name: string; message: string } | null;
		expect(mismatch?.name).toBe("ToolError");
		expect(mismatch?.message).toContain("tab.waitForText");
		expect(
			await run(`await page.evaluate(() => {
				setTimeout(() => { document.querySelector("#empty").textContent = "exact scoped text"; }, 100);
			});
			await tab.waitForText("exact scoped text", { selector: "#empty", exact: true, timeout: 10_000 });
			return true`),
		).toBe(true);
	}, 60_000);
});
