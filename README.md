---
title: Shortcode Renderer
date-created: 2026-12-19
author: Claude
date-updated: 2026-12-19
notes: Purpose and usage of the Shortcode Renderer Obsidian plugin.
---

Write real Hugo shortcodes in your Obsidian notes without the tag syntax getting in the way. Configured shortcodes appear as styled terms in Reading view and Live Preview. In Live Preview the raw tag returns when the cursor moves into it. Source mode and your note files are never changed.

## Example

`{{% def "entertainment" /%}}` is shown as the term **entertainment** with a dashed underline and a hover tooltip.

## Setup

Open Settings, then Shortcode Renderer, and add the shortcode names you use. `def` is configured by default. A tooltip may include `{{text}}`, which is replaced by the term.

## Supported forms

- Both delimiter styles: `{{% name %}}` and `{{< name >}}`
- Self-closing or paired open and close tags
- No arguments, positional arguments or `key="value"` arguments

## Limitations

- A tag must open and close on the same line.
- In paired shortcodes, the opening tag becomes the term and the closing tag is hidden. The content between them is unchanged.
- Tags inside code are left as raw text.

## License

Copyright (c) 2026 Scott Larson

Licensed under the GNU General Public License, version 3 only (GPL-3.0-only). See [LICENSE](LICENSE). There is no warranty.
