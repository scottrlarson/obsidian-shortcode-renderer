// Copyright (c) 2026 Scott Larson
// SPDX-License-Identifier: GPL-3.0-only
"use strict";

const {
	Plugin,
	PluginSettingTab,
	Setting,
	MarkdownView,
	MarkdownRenderer,
	MarkdownRenderChild,
	debounce,
	setTooltip,
	setIcon,
	ColorComponent,
	ButtonComponent,
	editorLivePreviewField,
} = require("obsidian");
const { EditorView, ViewPlugin, Decoration, WidgetType } = require("@codemirror/view");
const { StateField } = require("@codemirror/state");
const { syntaxTree } = require("@codemirror/language");

// Recognizes both Hugo shortcode delimiter styles, {{% %}} and {{< >}}.
// A leading slash right after the opening delimiter marks a closing tag, and
// a trailing slash before the closer marks a self-closing tag.
//
// Two separate features:
// - Long-form blocks: any shortcode, listed or not, whose opening tag starts
//   a line and whose closing tag ends a later line. The content is shown
//   literally, as code. The site does the real rendering.
// - Inline terms: only names in the user's rules. Each tag is handled
//   independently: an opening or self-closing tag becomes a term, a closing
//   tag is hidden.
//
// A tag must open and close on one line: CodeMirror does not allow a view
// plugin to replace line breaks, and an unfinished tag must not swallow the
// text up to the next one. Names may contain "-" and "/" (Hugo allows both)
// and must be matched in full.
const PERCENT_SOURCE =
	"\\{\\{%[^\\S\\n]*(/?)([\\w-]+(?:[./][\\w-]+)*)(?=\\s|/?%\\}\\})((?:\"(?:[^\"\\\\\\n]|\\\\.)*\"|`[^`\\n]*`|(?!\\{\\{)[^\"`\\n])*?)%\\}\\}";
const ANGLE_SOURCE =
	"\\{\\{<[^\\S\\n]*(/?)([\\w-]+(?:[./][\\w-]+)*)(?=\\s|/?>\\}\\})((?:\"(?:[^\"\\\\\\n]|\\\\.)*\"|`[^`\\n]*`|(?!\\{\\{)[^\"`\\n])*?)>\\}\\}";

function extractArgDisplayText(argsRaw) {
	const withoutSelfCloseSlash = argsRaw.replace(/\/\s*$/, "");
	const tokenRegex = /(?:[\w-]+=)?(?:"((?:[^"\\]|\\.)*)"|`([^`]*)`|(\S+))/g;
	const parts = [];
	let m;
	while ((m = tokenRegex.exec(withoutSelfCloseSlash))) {
		const value = m[1] ?? m[2] ?? m[3];
		if (value) parts.push(value);
	}
	return parts.join(" ");
}

function findShortcodeMatches(text, ruleMap) {
	const matches = [];
	for (const source of [PERCENT_SOURCE, ANGLE_SOURCE]) {
		const regex = new RegExp(source, "g");
		let match;
		while ((match = regex.exec(text))) {
			const [full, closingSlash, name, argsRaw] = match;
			const rule = ruleMap.get(name);
			if (!rule) continue;

			const isClosing = closingSlash === "/";
			matches.push({
				start: match.index,
				end: match.index + full.length,
				name,
				rule,
				isClosing,
				displayText: isClosing ? null : extractArgDisplayText(argsRaw) || name,
			});
		}
	}
	matches.sort((a, b) => a.start - b.start);
	return matches;
}

function getDefaultSettings() {
	return {
		rules: [
			{
				id: "rule-def",
				name: "def",
				tooltip: 'Hugo "def" shortcode - renders as a definition on the site',
			},
		],
	};
}

// The defaults match how blocks behave with nothing configured.
const DEFAULT_BLOCK_OPTIONS = {
	enabled: true,
	startCollapsed: false,
	showClosing: true,
	copyTags: false,
};

// The first entry of each list is the default.
const UNDERLINE_STYLES = {
	dashed: "Dashed underline",
	dotted: "Dotted underline",
	solid: "Solid underline",
	wavy: "Wavy underline",
	none: "No underline",
};
const TEXT_STYLES = {
	normal: "Normal text",
	bold: "Bold",
	italic: "Italic",
	"bold-italic": "Bold italic",
};

// An empty color means the theme's own colors, except that an underline with
// no color of its own follows a custom text color. Values come from data.json,
// so anything unrecognized falls back to the default.
function applyTermStyle(el, rule) {
	const underline = Object.hasOwn(UNDERLINE_STYLES, rule.underline) ? rule.underline : "dashed";
	const textStyle = Object.hasOwn(TEXT_STYLES, rule.textStyle) ? rule.textStyle : "normal";
	el.className = `shortcode-term is-underline-${underline} is-text-${textStyle}`;
	const setColor = (property, value) => {
		if (/^#[0-9a-f]{6}$/i.test(value)) el.style.setProperty(property, value);
		else el.style.removeProperty(property);
	};
	setColor("--shortcode-term-color", rule.color);
	setColor("--shortcode-underline-color", rule.underlineColor);
}

function buildRuleMap(rules) {
	const map = new Map();
	for (const rule of rules) {
		if (rule.name) map.set(rule.name, rule);
	}
	return map;
}

function buildTermElement(doc, rule, text) {
	const span = doc.createElement("span");
	applyTermStyle(span, rule);
	span.dataset.shortcode = rule.name;
	span.textContent = text;
	if (rule.tooltip) {
		setTooltip(span, rule.tooltip.split("{{text}}").join(text));
	}
	return span;
}

function isInsideCode(el, root) {
	let node = el;
	while (node && node !== root) {
		const tag = node.tagName;
		if (tag === "CODE" || tag === "PRE") return true;
		node = node.parentElement;
	}
	return false;
}

// --- Multi-line blocks ------------------------------------------------------

// A block is a matching pair of tags, for any shortcode name, where the
// opening tag starts a line and the closing tag ends a later one. Tags in
// fenced code, inline code, indented code or frontmatter are ignored.
const ANY_NAME = { get: () => true };

function findShortcodeBlocks(lines) {
	const pairs = [];
	const open = [];
	let fence = null;
	let i = 0;

	if (lines[0] === "---") {
		const end = lines.indexOf("---", 1);
		if (end !== -1) i = end + 1;
	}

	for (; i < lines.length; i++) {
		const line = lines[i];
		const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line);
		if (fence) {
			if (marker && marker[1].startsWith(fence) && line.trim() === marker[1]) fence = null;
			continue;
		}
		if (marker) {
			fence = marker[1];
			continue;
		}
		if (open.length === 0 && /^( {4}|\t)/.test(line)) continue;
		if (line.indexOf("{{") === -1) continue;

		const codeSpans = [...line.matchAll(/(`+)[^`]*?\1/g)].map((c) => [c.index, c.index + c[0].length]);
		for (const m of findShortcodeMatches(line, ANY_NAME)) {
			if (codeSpans.some(([from, to]) => m.start >= from && m.start < to)) continue;
			const inner = line.slice(m.start + 3, m.end - 3).trim();
			if (m.isClosing) {
				// Pair with the nearest opening tag of the same name.
				for (let k = open.length - 1; k >= 0; k--) {
					if (open[k].name !== m.name) continue;
					pairs.push({ open: open[k], close: { line: i, start: m.start, end: m.end } });
					open.length = k;
					break;
				}
			} else if (!inner.endsWith("/")) {
				open.push({ line: i, start: m.start, end: m.end, name: m.name, label: inner });
			}
		}
	}

	pairs.sort((a, b) => a.open.line - b.open.line || a.open.start - b.open.start);
	const blocks = [];
	for (const { open: o, close: c } of pairs) {
		if (c.line === o.line) continue;
		if (lines[o.line].slice(0, o.start).trim() || lines[c.line].slice(c.end).trim()) continue;
		// Nested blocks are part of the outer block's content.
		if (blocks.length && o.line <= blocks[blocks.length - 1].endLine) continue;

		const content = [
			lines[o.line].slice(o.end),
			...lines.slice(o.line + 1, c.line),
			lines[c.line].slice(0, c.start),
		];
		// Drop the empty remainder of a line that held only a tag.
		if (!content[0].trim()) content.shift();
		if (content.length && !content[content.length - 1].trim()) content.pop();

		blocks.push({ startLine: o.line, endLine: c.line, name: o.name, label: o.label, content: content.join("\n"), source: lines.slice(o.line, c.line + 1).join("\n") });
	}
	return blocks;
}

// Blocks the user has opened or closed, remembered until Obsidian restarts.
// Editing a block's title or content returns it to the default state.
const toggledBlocks = new Set();

function buildBlockElement(doc, block, options, onToggle) {
	const box = doc.createElement("div");
	box.className = "shortcode-block";
	box.dataset.shortcode = block.name;

	const header = box.appendChild(doc.createElement("div"));
	header.className = "shortcode-block-header";
	header.setAttribute("role", "button");
	header.setAttribute("tabindex", "0");
	const icon = header.appendChild(doc.createElement("span"));
	icon.className = "shortcode-block-icon";
	const title = header.appendChild(doc.createElement("span"));
	title.textContent = block.label;
	setTooltip(title, block.label);

	const pre = box.appendChild(doc.createElement("pre"));
	pre.appendChild(doc.createElement("code")).textContent = block.content;

	const copy = pre.appendChild(doc.createElement("button"));
	copy.className = "shortcode-block-copy";
	copy.setAttribute("aria-label", "Copy");
	setIcon(copy, "copy");
	// Keep the editor from treating a button press as a click into the block.
	copy.addEventListener("mousedown", (event) => {
		event.preventDefault();
		event.stopPropagation();
	});
	copy.addEventListener("click", async (event) => {
		event.preventDefault();
		event.stopPropagation();
		try {
			await navigator.clipboard.writeText(options.copyTags ? block.source : block.content);
			setIcon(copy, "check");
		} catch (error) {
			console.error("Shortcode Renderer: copy failed", error);
			setIcon(copy, "x");
		}
		setTimeout(() => setIcon(copy, "copy"), 1500);
	});

	if (options.showClosing) {
		const footer = box.appendChild(doc.createElement("div"));
		footer.className = "shortcode-block-footer";
		footer.textContent = `/${block.name}`;
	}

	const key = `${block.label}\n${block.content}`;
	const show = () => {
		const collapsed = toggledBlocks.has(key) !== options.startCollapsed;
		box.classList.toggle("is-collapsed", collapsed);
		header.setAttribute("aria-expanded", String(!collapsed));
		setIcon(icon, collapsed ? "chevron-right" : "chevron-down");
	};
	const toggle = (event) => {
		event.preventDefault();
		event.stopPropagation();
		if (!toggledBlocks.delete(key)) toggledBlocks.add(key);
		show();
		if (onToggle) onToggle();
	};
	// Keep the editor from treating a header press as a click into the block.
	header.addEventListener("mousedown", (event) => {
		event.preventDefault();
		event.stopPropagation();
	});
	header.addEventListener("click", toggle);
	header.addEventListener("keydown", (event) => {
		if (event.key === "Enter" || event.key === " ") toggle(event);
	});
	show();
	return box;
}

// Rebuilds a Reading view section that overlaps a block, from the note source.
// The section holding the opening tag draws the whole block; later sections
// of the same block draw nothing. Returns false if no block is involved.
function processReadingViewBlocks(plugin, el, ctx) {
	const options = plugin.settings.blocks;
	if (!options.enabled) return false;
	const info = ctx.getSectionInfo(el);
	if (!info) return false;

	const lines = info.text.split("\n");
	const blocks = findShortcodeBlocks(lines).filter(
		(b) => b.startLine <= info.lineEnd && b.endLine >= info.lineStart
	);
	if (blocks.length === 0) return false;

	const doc = el.doc;
	el.empty();
	const child = new MarkdownRenderChild(el);
	ctx.addChild(child);

	const renderMarkdown = (from, to) => {
		const markdown = lines.slice(from, to).join("\n");
		if (!markdown.trim()) return;
		const target = el.appendChild(doc.createElement("div"));
		MarkdownRenderer.render(plugin.app, markdown, target, ctx.sourcePath, child);
	};

	let next = info.lineStart;
	for (const block of blocks) {
		renderMarkdown(next, block.startLine);
		if (block.startLine >= info.lineStart) {
			el.appendChild(buildBlockElement(doc, block, options));
		}
		next = block.endLine + 1;
	}
	renderMarkdown(next, info.lineEnd + 1);
	el.toggleClass("shortcode-block-hidden", el.childElementCount === 0);
	return true;
}

// --- Reading view ---------------------------------------------------------

function processReadingViewElement(plugin, el, ctx) {
	if (processReadingViewBlocks(plugin, el, ctx)) return;
	const ruleMap = buildRuleMap(plugin.settings.rules);
	if (ruleMap.size === 0) return;

	const doc = el.doc;
	const walker = doc.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
		acceptNode(node) {
			if (isInsideCode(node.parentElement, el)) return NodeFilter.FILTER_REJECT;
			return NodeFilter.FILTER_ACCEPT;
		},
	});

	const textNodes = [];
	let current;
	while ((current = walker.nextNode())) textNodes.push(current);

	for (const textNode of textNodes) {
		const text = textNode.nodeValue;
		if (!text || (text.indexOf("{{%") === -1 && text.indexOf("{{<") === -1)) continue;

		const matches = findShortcodeMatches(text, ruleMap);
		if (matches.length === 0) continue;

		const frag = doc.createDocumentFragment();
		let lastIndex = 0;

		for (const m of matches) {
			frag.appendChild(doc.createTextNode(text.slice(lastIndex, m.start)));
			if (!m.isClosing) {
				frag.appendChild(buildTermElement(doc, m.rule, m.displayText));
			}
			lastIndex = m.end;
		}

		frag.appendChild(doc.createTextNode(text.slice(lastIndex)));
		textNode.parentNode.replaceChild(frag, textNode);
	}
}

// --- Live Preview ----------------------------------------------------------

class ShortcodeTermWidget extends WidgetType {
	constructor(rule, text) {
		super();
		// A copy, so widgets built before a settings change compare as different.
		this.rule = { ...rule };
		this.text = text;
	}

	eq(other) {
		return other.text === this.text && JSON.stringify(other.rule) === JSON.stringify(this.rule);
	}

	toDOM(view) {
		return buildTermElement(view.dom.ownerDocument, this.rule, this.text);
	}

	ignoreEvent() {
		return false;
	}
}

function isCodeSyntaxNode(nodeName) {
	return /code/i.test(nodeName);
}

class ShortcodeBlockWidget extends WidgetType {
	constructor(block, options) {
		super();
		this.block = block;
		this.options = options;
	}

	eq(other) {
		return (
			other.block.source === this.block.source &&
			JSON.stringify(other.options) === JSON.stringify(this.options)
		);
	}

	toDOM(view) {
		const el = buildBlockElement(view.dom.ownerDocument, this.block, this.options, () =>
			view.requestMeasure()
		);
		// Clicking the block moves the cursor into it, which reveals the source.
		el.addEventListener("mousedown", (event) => {
			event.preventDefault();
			view.dispatch({ selection: { anchor: view.posAtDOM(el) } });
			view.focus();
		});
		return el;
	}
}

// Block decorations that cover line breaks must come from a state field.
function buildBlockField(plugin) {
	// A copy, so widgets built before a settings change compare as different.
	const options = { ...plugin.settings.blocks };
	const find = (doc) => {
		const lines = doc.toString().split("\n");
		if (!options.enabled) return [];
		return findShortcodeBlocks(lines).map((b) => ({
			...b,
			from: doc.line(b.startLine + 1).from,
			to: doc.line(b.endLine + 1).to,
		}));
	};

	const decorate = (state, blocks) => {
		if (!state.field(editorLivePreviewField, false)) return Decoration.none;
		const ranges = [];
		for (const b of blocks) {
			if (state.selection.ranges.some((r) => r.from <= b.to && r.to >= b.from)) continue;
			ranges.push(
				Decoration.replace({ widget: new ShortcodeBlockWidget(b, options), block: true }).range(
					b.from,
					b.to
				)
			);
		}
		return Decoration.set(ranges, true);
	};

	return StateField.define({
		create(state) {
			const blocks = find(state.doc);
			return { blocks, decorations: decorate(state, blocks) };
		},
		update(value, tr) {
			const modeChanged =
				tr.startState.field(editorLivePreviewField, false) !==
				tr.state.field(editorLivePreviewField, false);
			if (!tr.docChanged && !tr.selection && !modeChanged) return value;
			const blocks = tr.docChanged ? find(tr.state.doc) : value.blocks;
			return { blocks, decorations: decorate(tr.state, blocks) };
		},
		provide: (field) => EditorView.decorations.from(field, (value) => value.decorations),
	});
}

function buildLivePreviewExtension(plugin) {
	const blockField = buildBlockField(plugin);
	const inlinePlugin = ViewPlugin.fromClass(
		class {
			constructor(view) {
				this.decorations = this.buildDecorations(view);
			}

			update(update) {
				if (
					update.docChanged ||
					update.viewportChanged ||
					update.selectionSet ||
					syntaxTree(update.startState) !== syntaxTree(update.state) ||
					update.startState.field(editorLivePreviewField, false) !==
						update.state.field(editorLivePreviewField, false)
				) {
					this.decorations = this.buildDecorations(update.view);
				}
			}

			buildDecorations(view) {
				const ruleMap = buildRuleMap(plugin.settings.rules);
				if (ruleMap.size === 0) return Decoration.none;
				// Source mode shows the raw text.
				if (!view.state.field(editorLivePreviewField, false)) return Decoration.none;

				const ranges = [];
				const selection = view.state.selection;
				const tree = syntaxTree(view.state);

				for (const { from, to } of view.visibleRanges) {
					const text = view.state.sliceDoc(from, to);
					const matches = findShortcodeMatches(text, ruleMap);

					for (const m of matches) {
						const start = from + m.start;
						const end = from + m.end;

						// Blocks are handled by the state field, and their content is literal.
						const { blocks } = view.state.field(blockField);
						if (blocks.some((b) => start >= b.from && end <= b.to)) continue;

						if (isCodeSyntaxNode(tree.resolveInner(start, 1).name)) continue;

						const overlapsSelection = selection.ranges.some(
							(r) => r.from <= end && r.to >= start
						);
						if (overlapsSelection) continue;

						ranges.push(
							Decoration.replace(
								m.isClosing
									? {}
									: { widget: new ShortcodeTermWidget(m.rule, m.displayText) }
							).range(start, end)
						);
					}
				}

				return Decoration.set(ranges, true);
			}
		},
		{
			decorations: (v) => v.decorations,
		}
	);
	return [blockField, inlinePlugin];
}

// --- Settings ----------------------------------------------------------

class ShortcodeRendererSettingTab extends PluginSettingTab {
	constructor(app, plugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display() {
		const { containerEl } = this;
		containerEl.empty();
		containerEl.addClass("shortcode-settings");
		const options = this.plugin.settings.blocks;

		new Setting(containerEl).setName("Code blocks").setHeading();

		const addToggle = (key, name, description) => {
			new Setting(containerEl)
				.setName(name)
				.setDesc(description)
				.addToggle((toggle) =>
					toggle.setValue(options[key]).onChange(async (value) => {
						options[key] = value;
						await this.plugin.saveSettings();
						this.display();
					})
				);
		};
		addToggle(
			"enabled",
			"Show shortcodes as code blocks",
			"Any shortcode with an opening tag at the start of a line and a matching closing tag at the end of a later line is shown as a code block. The content is shown as written, because your site does the real rendering."
		);
		addToggle(
			"startCollapsed",
			"Start collapsed",
			"Blocks show only their header until you click it."
		);
		addToggle(
			"showClosing",
			"Show closing tag",
			"Adds a bar with the closing tag name under the content."
		);
		addToggle(
			"copyTags",
			"Copy the whole shortcode",
			"When on, the copy icon includes the opening and closing tags. When off, it copies only the content between them."
		);

		const example = new Setting(containerEl)
			.setName("Example")
			.setDesc("Click the header to collapse it, or use the icon to copy.");
		example.settingEl.addClass("shortcode-example");
		const content = "Text with **Markdown** or <strong>HTML</strong> stays as written.";
		example.settingEl.appendChild(
			buildBlockElement(
				containerEl.doc,
				{
					name: "alert",
					label: 'alert title="Example title"',
					content,
					source: `{{% alert title="Example title" %}}\n${content}\n{{% /alert %}}`,
				},
				options
			)
		);

		new Setting(containerEl).setName("Inline terms").setHeading();
		new Setting(containerEl)
			.setName("Shortcodes shown as terms")
			.setDesc(
				'Listed shortcodes appear as styled terms within your text, so {{% def "entertainment" /%}} reads as "entertainment". Each row takes a shortcode name and the text shown on hover. Use {{text}} in the hover text to include the term.'
			);

		this.plugin.settings.rules.forEach((rule, index) => {
			const preview = containerEl.doc.createElement("span");
			preview.textContent = "Example term";
			applyTermStyle(preview, rule);
			const description = containerEl.doc.createDocumentFragment();
			description.appendChild(preview);

			const saveStyle = async (key, value) => {
				rule[key] = value;
				applyTermStyle(preview, rule);
				await this.plugin.saveSettings();
			};

			const row = new Setting(containerEl)
				.setName(`Shortcode #${index + 1}`)
				.setDesc(description)
				.addText((text) =>
					text
						.setPlaceholder("shortcode name, e.g. def")
						.setValue(rule.name)
						.onChange(async (value) => {
							rule.name = value.trim();
							await this.plugin.saveSettings();
						})
				)
				.addText((text) =>
					text
						.setPlaceholder("hover tooltip text")
						.setValue(rule.tooltip)
						.onChange(async (value) => {
							rule.tooltip = value;
							await this.plugin.saveSettings();
						})
				)
				.addDropdown((dropdown) =>
					dropdown
						.addOptions(UNDERLINE_STYLES)
						.setValue(rule.underline || "dashed")
						.onChange((value) => saveStyle("underline", value))
				)
				.addDropdown((dropdown) =>
					dropdown
						.addOptions(TEXT_STYLES)
						.setValue(rule.textStyle || "normal")
						.onChange((value) => saveStyle("textStyle", value))
				)
				.addExtraButton((btn) =>
					btn
						.setIcon("trash")
						.setTooltip("Remove this rule")
						.onClick(async () => {
							this.plugin.settings.rules.splice(index, 1);
							await this.plugin.saveSettings();
							this.display();
						})
				);
			row.settingEl.addClass("shortcode-rule");

			const addColor = (key, label) => {
				const colorRow = row.controlEl.createDiv({ cls: "shortcode-color-row" });
				colorRow.createSpan({ text: label });
				const picker = new ColorComponent(colorRow);
				if (rule[key]) picker.setValue(rule[key]);
				picker.onChange((value) => saveStyle(key, value));
				new ButtonComponent(colorRow)
					.setButtonText("Theme color")
					.setTooltip(`Restore the theme's ${label.toLowerCase()}`)
					.onClick(async () => {
						await saveStyle(key, "");
						this.display();
					});
			};
			addColor("color", "Text color");
			addColor("underlineColor", "Underline color");
		});

		new Setting(containerEl).addButton((btn) =>
			btn
				.setButtonText("Add shortcode rule")
				.setCta()
				.onClick(async () => {
					this.plugin.settings.rules.push({
						id: `rule-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
						name: "",
						tooltip: "",
					});
					await this.plugin.saveSettings();
					this.display();
				})
		);
	}
}

// --- Plugin ----------------------------------------------------------

module.exports = class ShortcodeRendererPlugin extends Plugin {
	async onload() {
		await this.loadSettings();
		this.addSettingTab(new ShortcodeRendererSettingTab(this.app, this));
		this.registerMarkdownPostProcessor((el, ctx) => processReadingViewElement(this, el, ctx));
		this.editorExtensions = [buildLivePreviewExtension(this)];
		this.registerEditorExtension(this.editorExtensions);
		this.refreshViews = debounce(() => this.applySettingsToViews(), 500, true);
	}

	async loadSettings() {
		const data = await this.loadData();
		const blocks = { ...DEFAULT_BLOCK_OPTIONS, ...data?.blocks };
		if (!data || !Array.isArray(data.rules)) {
			this.settings = { ...getDefaultSettings(), blocks };
			return;
		}
		data.blocks = blocks;
		// data.json can be edited by hand or damaged by sync; drop bad entries.
		data.rules = data.rules.filter((rule) => rule && typeof rule.name === "string");
		for (const rule of data.rules) {
			if (typeof rule.tooltip !== "string") rule.tooltip = "";
		}
		this.settings = data;
	}

	async saveSettings() {
		await this.saveData(this.settings);
		this.refreshViews();
	}

	applySettingsToViews() {
		// Swapping in a new extension makes open editors rebuild decorations.
		this.editorExtensions.length = 0;
		this.editorExtensions.push(buildLivePreviewExtension(this));
		this.app.workspace.updateOptions();
		this.app.workspace.iterateAllLeaves((leaf) => {
			if (leaf.view instanceof MarkdownView) leaf.view.previewMode.rerender(true);
		});
	}
};
