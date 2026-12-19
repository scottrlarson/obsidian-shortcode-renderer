// Copyright (c) 2026 Scott Larson
// SPDX-License-Identifier: GPL-3.0-only
"use strict";

const {
	Plugin,
	PluginSettingTab,
	Setting,
	MarkdownView,
	debounce,
	setTooltip,
	editorLivePreviewField,
} = require("obsidian");
const { ViewPlugin, Decoration, WidgetType } = require("@codemirror/view");
const { syntaxTree } = require("@codemirror/language");

// Recognizes both Hugo shortcode delimiter styles, in all three forms:
//   {{% name args /%}}        self-closing, percent (markdown-safe)
//   {{< name args />}}        self-closing, angle (raw HTML)
//   {{% name args %}} ... {{% /name %}}   paired, percent
//   {{< name args >}} ... {{< /name >}}   paired, angle
// A leading slash right after the opening delimiter marks a closing tag
// ({{%|<  /name  %|>}}). Args may be absent, bare/unquoted, quoted, or
// key="value" pairs; a trailing "/" right before the closer (self-closing
// marker) is stripped before extracting display text. Only shortcode names
// present in the user's configured rules are touched; anything else, and
// anything inside <code>/<pre>, is left as raw text.
//
// Paired shortcodes are NOT merged into one term: each tag is matched and
// rendered independently. The opening tag becomes a term (same as a
// self-closing tag); the closing tag is simply hidden (no display text);
// the content in between is left completely untouched. Merging an entire
// paired span into a single term would require tracking matching
// open/close pairs across DOM elements (Reading view) or document
// positions (Live Preview), including cases where the pair spans multiple
// paragraphs -- out of scope for this simpler per-tag approach.
//
// A tag must open and close on one line: CodeMirror does not allow a view
// plugin to replace line breaks, and an unfinished tag must not swallow the
// text up to the next one. Names may contain "-" and "/" (Hugo allows both)
// and must be matched in full.
const PERCENT_SOURCE =
	"\\{\\{%[^\\S\\n]*(/?)([\\w-]+(?:/[\\w-]+)*)(?=\\s|/?%\\}\\})((?:(?!\\{\\{)[^\\n])*?)%\\}\\}";
const ANGLE_SOURCE =
	"\\{\\{<[^\\S\\n]*(/?)([\\w-]+(?:/[\\w-]+)*)(?=\\s|/?>\\}\\})((?:(?!\\{\\{)[^\\n])*?)>\\}\\}";

function extractArgDisplayText(argsRaw) {
	const withoutSelfCloseSlash = argsRaw.replace(/\/\s*$/, "");
	const tokenRegex = /(?:\w+=)?(?:"((?:[^"\\]|\\.)*)"|(\S+))/g;
	const parts = [];
	let m;
	while ((m = tokenRegex.exec(withoutSelfCloseSlash))) {
		const value = m[1] !== undefined ? m[1] : m[2];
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

function buildRuleMap(rules) {
	const map = new Map();
	for (const rule of rules) {
		if (rule.name) map.set(rule.name, rule);
	}
	return map;
}

function buildTermElement(doc, name, text, tooltip) {
	const span = doc.createElement("span");
	span.className = "shortcode-term";
	span.dataset.shortcode = name;
	span.textContent = text;
	if (tooltip) {
		setTooltip(span, tooltip.split("{{text}}").join(text));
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

// --- Reading view ---------------------------------------------------------

function processReadingViewElement(plugin, el) {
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
				frag.appendChild(buildTermElement(doc, m.name, m.displayText, m.rule.tooltip));
			}
			lastIndex = m.end;
		}

		frag.appendChild(doc.createTextNode(text.slice(lastIndex)));
		textNode.parentNode.replaceChild(frag, textNode);
	}
}

// --- Live Preview ----------------------------------------------------------

class ShortcodeTermWidget extends WidgetType {
	constructor(name, text, tooltip) {
		super();
		this.name = name;
		this.text = text;
		this.tooltip = tooltip;
	}

	eq(other) {
		return other.name === this.name && other.text === this.text && other.tooltip === this.tooltip;
	}

	toDOM(view) {
		return buildTermElement(view.dom.ownerDocument, this.name, this.text, this.tooltip);
	}

	ignoreEvent() {
		return false;
	}
}

function isCodeSyntaxNode(nodeName) {
	return /code/i.test(nodeName);
}

function buildLivePreviewExtension(plugin) {
	return ViewPlugin.fromClass(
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

						if (isCodeSyntaxNode(tree.resolveInner(start, 1).name)) continue;

						const overlapsSelection = selection.ranges.some(
							(r) => r.from <= end && r.to >= start
						);
						if (overlapsSelection) continue;

						ranges.push(
							Decoration.replace(
								m.isClosing
									? {}
									: { widget: new ShortcodeTermWidget(m.name, m.displayText, m.rule.tooltip) }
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

		containerEl.createEl("p", {
			text:
				'Configure which Hugo shortcode names (e.g. "def" in {{% def "..." /%}}) should be shown as a styled term instead of the raw tag syntax. Self-closing, angle-bracket, no-argument, multi-argument, and paired open/close tags are all recognized for a configured name.',
		});

		this.plugin.settings.rules.forEach((rule, index) => {
			new Setting(containerEl)
				.setName(`Shortcode #${index + 1}`)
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
		this.registerMarkdownPostProcessor((el) => processReadingViewElement(this, el));
		this.editorExtensions = [buildLivePreviewExtension(this)];
		this.registerEditorExtension(this.editorExtensions);
		this.refreshViews = debounce(() => this.applySettingsToViews(), 500, true);
	}

	async loadSettings() {
		const data = await this.loadData();
		if (!data || !Array.isArray(data.rules)) {
			this.settings = getDefaultSettings();
			return;
		}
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
