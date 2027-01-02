# ComfyUI-lyw-MA-Loader

A standalone, visual LoRA loader node for ComfyUI — organize LoRAs into groups, manage presets and favorites, fetch Civitai previews and trigger words, and browse a built-in multi-site gallery node (Danbooru / Gelbooru / Civitai / Pixiv), with optional sync to [Lora Manager](https://github.com/willmiao/ComfyUI-Lora-Manager).

中文说明：[README.md](README.md)

If this plugin helps you, please consider giving it a ⭐ **Star** — it helps other ComfyUI users find it.

📺 **Video tutorials (Bilibili, Chinese)**: [Tutorial 1](https://www.bilibili.com/video/BV1jN1vzdEy5/) · [Tutorial 2](https://www.bilibili.com/video/BV1Cmkez4Ekj/) · [Tutorial 3](https://www.bilibili.com/video/BV1S4kXzXE5R/)

## Changelog

### 1.0.40

- **Gallery plugin isolation**: gallery backend endpoints, frontend CSS classes and runtime namespace now use dedicated names (`/malora_gallery`, `/malora_civitai`, `lywma-*`) so they no longer clash with other gallery or Danbooru plugins; Danbooru / Gelbooru credentials are stored separately in `gallery_auth.json` under the user directory, with compatible fallback to existing settings, and auth endpoints no longer return plaintext keys
- **Gallery browsing restore**: returning from Favorites / Workflow / History / Author modes now restores the previously selected card, page and scroll position; single-select mode always keeps one card selected
- **LoRA import parsing fixes**: saved MA Loader nodes that keep only a placeholder `[]` in workflow widgets now expose their real LoRA stack; legacy subgraphs and object-style links are supported, only subgraphs actually connected to the workflow are scanned, and external resource lists are deduplicated without guessing a branch in multi-branch workflows
- **Gallery filtering and dictionary cleanup**: blocked-prompt samples in the Civitai gallery are now matched locally by digest instead of storing raw sample text in frontend code; duplicate rows in the Chinese supplemental CSV were removed, keeping 100 supplemental mappings with translation and search results unchanged

### 1.0.39

- **Off-canvas floating panels**: both the MA Loader and the gallery node can switch to a floating panel from the title bar, with drag, resize and remembered size/position; switching back keeps the scroll/browse position, and the gallery floating panel supports Ctrl + wheel zoom
- **Original image download fixes**: Danbooru / Gelbooru / Civitai / Pixiv now download the official original image, with filename and extension derived from the source URL and actual response type; Civitai switches to `/original=true/`, D/G prefer `file_url`, and files no longer get the compressed thumbnail or generic `danbooru_<id>.jpg` name
- **Gallery browsing improvements**: filter dropdowns use a unified custom menu; panning or zooming the canvas only renders cards visible on screen to reduce drag jank; list load failures show a lightweight notice instead of a full error panel
- **Format default**: the gallery Format dropdown now defaults to No conversion; old saved Anima defaults migrate to No conversion and prompts stay unchanged
- **LoRA string import improvements**: dropping an image directly onto the MA Loader node on the canvas now parses it; supports subgraphs (`definitions.subgraphs` and legacy subgraphs) and the loader's own saved `properties.lora_data_state`, and merges external model resource lists
- **Apple HIG interface polish**: the sidebar keeps its blue/gold accents while improving background, hierarchy, indentation and hover feedback; title-bar floating panel, locate and GitHub icons share a clean line style and cool light-gray palette; edit, delete and relink buttons use rounded squares with bolder, softer icons

### 1.0.38

- **Pixiv multi-image collections**: multi-image posts are merged into one cover card with a collection icon and image count at the bottom-left; click to open a page showing only that collection's images, and click the bottom-left back button to return to the cover list; AI-type corner badges are hidden (still detected internally)
- **Gallery format conversion**: Pixiv / Danbooru / Gelbooru panels add a Format dropdown with Convert to Anima, Convert to Illustrious and No artists; converts NAI weights and artist tags (including adding `@` to bare artists, cleaning up `::` blocks and preserving weights), adapted to Danbooru / Gelbooru tag categories
- **Prompt detection fix**: image filenames in workflow prompts (such as `ComfyUI temp ... .png`) are treated as no prompt instead of being shown as prompt text

<details>
<summary>Earlier versions (1.0.3 – 1.0.37)</summary>

### 1.0.37

- **Advanced dropdown setting**: the gallery switch under Other settings is now a dropdown with **Enable advanced dropdown** and **ComfyUI native picker**; your choice is saved and takes effect after restarting ComfyUI

### 1.0.36

- **Trigger management upgrades**: the trigger right-click panel now supports search, per-word enable/mute, whole-group toggles and **Solo**, and opens for single triggers too; left-click quickly mutes or restores the whole row; triggers group by double separators, blank lines or matching outfit markers, and duplicate words can be toggled independently by position and saved with the workflow
- **Loader ↔ gallery shortcuts**: the MA Loader title bar adds **Go to Gallery**, and the gallery node title bar adds **Go to Loader**; with multiple nodes a clickable list opens, and the gallery list shows each node's source site; when no gallery exists you can confirm to create and focus one
- **Viewport-aware context menus**: base model, preset, LoRA row, add-card and folder menus stay inside the visible viewport and scroll when long, so top or bottom options are no longer unreachable

### 1.0.35

- **Multi-site gallery node**: built-in `lyw-画廊 Super (Danbooru/Gelbooru/Civitai/P站)` with search, sorting, time range, rating and workflow filters, favorites, history and pagination across Danbooru, Gelbooru, Civitai and Pixiv; the Civitai API key is shared with the MA loader
- **Gallery prompts**: workflow cards on Civitai / Pixiv automatically extract their positive prompt from the ComfyUI workflow, viewable and copyable from right-click details; Pixiv offers a Prompt only / No prompt filter (Prompt only by default)
- **Gallery browsing**: ratings are unified as All / Safe / Restricted; Sensitive-content blur uses a low-cost two-color gradient that keeps no original image details; filters are saved with the node
- **Unified language setting**: the gallery, MA loader and Style Filter follow ComfyUI's interface language, and can also be switched between Chinese / English under Other settings → Interface language
- MA-Loader prompt parsing now filters LLM instruction text and supports Switch / PreviewAny / StringConcatenate branches; collaborator patches merged (slot preservation, family matching, duplicate prompts, etc.)

<details>
<summary>Earlier versions (1.0.3 – 1.0.34)</summary>

### 1.0.34

- Added a unified **Civitai API Key** setting under both Other settings and the MA node's Settings dialog: the key saved here is used first, and when unset or cleared the loader automatically falls back to the key in Lora Manager
- Added a GitHub icon to the top-right of the node title bar that opens the plugin repository
- Filled in English translations for dynamic backend error and status messages, so English mode no longer shows Chinese notices

### 1.0.33

- Fixed base-model detection from image generation metadata (A1111 / Civitai text) missing the inline `Steps: … Model: xxx` form: it now correctly extracts the model name from comma-separated `Model / Checkpoint / Base Model` fields without pulling in the following `Seed` or other fields

### 1.0.32

- LoRA string import now parses **base models (Checkpoint / UNet)** from images and workflows and shows whether each is available locally; base-model-only workflows or images (no LoRA) can now be imported, with base models shown for reference only and never added to the node
- Missing lookup is now **Find Missing Models**: searches for missing LoRAs and base models together, grouping candidates by LoRA / base model (base models shown in orange; local matches are display-only and do not replace text)
- The missing-model dialog now keeps its header and footer buttons fixed while only the candidate list scrolls, so the Close button is always visible

### 1.0.31

- Added an interface language switch under Other settings: Follow ComfyUI / Chinese / English, applied to all node UI in this plugin
- Filled in missing English UI strings and tooltips, and prevented other translation plugins from rewriting our English UI back to Chinese
- Fixed Local match in Missing Model Repair not clearing the missing-model warning, with the old filename returning after saving
- Security hardening for preview image downloads, LoRA file saving and SDNQ path validation

### 1.0.30

- Fixed MOSS prompt reconstruction from PNG dropping LoRA trigger words: disabling one trigger word now filters only that word instead of skipping the whole row; also compatible with older toggle values and folder-format data

### 1.0.29

- Fixed the node failing to load in an English UI and falling back to raw `lora_stack` controls (an interface-dictionary initialization order issue in 1.0.28)

### 1.0.28

- Security hardening: path validation for preset names, preview paths and style-filter model paths now rejects escaping paths and network shares
- Node and panel text is English by default and follows ComfyUI's language setting; Chinese UI stays Chinese
- Renamed English ports keep old workflow links working automatically

### 1.0.27

- New **LoRA path re-matching**: after moving to another machine or relocating your `models/loras` folder, rows whose name is unchanged but whose path no longer exists are re-pointed automatically. A small magnet icon sits at the right end of the toolbar (always muted grey-blue; missing count is shown in its tooltip), and a manual run shows a one-line result that disappears after a second
- Matching only compares the file name itself: case, slash direction and a missing `.safetensors` suffix are ignored, but there is no partial matching and no version guessing — a row is left untouched rather than filled with a guess

### 1.0.26

- The model / image picker now shows **exactly one "Filter…" input**: other plugins that inject a similar search box can no longer end up side by side with ours
- A **Refresh** button in the picker toolbar: after adding, renaming or deleting files on disk, one click replaces the list in place and keeps your current folder, filter text and scroll position — no need to close and reopen the menu, and no ComfyUI restart
- Below **22%** canvas zoom the MA node panel is no longer rendered at all (just the node frame, like native nodes), which makes panning while zoomed out noticeably smoother; it comes back automatically when you zoom in

### 1.0.25

- Fixed **"the image has generation parameters but no LoRA was found"** when dragging an image into LoRA string import: some images store `is_changed` as `NaN`, which is not valid JSON, so the browser parse failed and returned zero LoRAs. Such dirty metadata is now read correctly (10 dirty test images went from 0 rows to 7 rows each) — no need to re-generate anything
- Also fixed **lost CLIP weights** when importing from a `Lora Loader (LoraManager)` node (it keeps the value in `clipStrength`), so they no longer fall back to "follow model weight"
- Prompt / sampling-parameter grabbing and base-model family isolation are no longer tripped up by the same kind of dirty data

### 1.0.24

- LoRAs that already have metadata and only lack the recommended weight now carry a purple **weight pending** badge in the info manager; automatic selection and "only pending" skip them, so a model is no longer crawled again just to fill in one weight
- Bulk selection is now four explicit buttons — **Select all / Invert / Only pending / Clear**. Select all includes the weight-pending rows and reports "N of these only lack the recommended weight" in the progress line; all four are disabled while a job is running
- The MA tools floating panel remembers its last position across workflow reloads and restarts, and saves while you drag; shrinking the window or collapsing/expanding only clamps the panel back into view instead of jumping to an older spot

### 1.0.23

- The LoRA edit window can be dragged and stays where you drop it; it is clamped inside the UI, so it can no longer be dragged off-screen and lost
- Trigger words and notes are now **per-file** values like the recommended weight: edit once and every row that references that LoRA (inside folders, other MA nodes, presets) updates together
- Opening another workflow shows the same value instead of keeping its own stale trigger words / note
- Clearing is propagated too: after you empty the trigger words or the note, other rows and other workflows no longer bring the old text back. Restart ComfyUI once after upgrading for this to take effect

### 1.0.22

- Slider-style LoRAs now show their recommended weight as a **range** (`-4~4`, `0.4~1.2`, …), and the badge sizes itself to the text so it no longer crushes the trigger-word button next to it
- When the recommended value falls outside the slider's current min/max, the badge turns amber with a hint about where to change the limits
- The slider's zero point now sits at the real zero: changing min/max no longer makes the fill and the zero tick drift to the midpoint
- Fixed the list collapsing after a click on a LoRA group title or collapse arrow — rows after a certain point disappeared
- The recommended weight (ranges included) is now handled the same way by the LoRA info manager, manual fetch and one-click complete — it is remembered, shown, and no longer available in one place but missing in another
- The recommended weight field in the info editor is now editable (`0.7` or `0.5~1.5`); the change is saved immediately and survives removing and re-adding the LoRA
- The recommended weight is a **per-file** value: edit it once and every row that references that LoRA (inside folders, other MA nodes, presets) updates together, and opening another workflow re-aligns to the same value instead of keeping its own stale range
- Complete selected info now checks weight ranges too: a LoRA that only has a single value while the author description is a range is treated as needing a fresh info update
- The missing-models panel has a new remembered **"Scan all"** switch: by default only loaders that actually run are counted; turn it on to also include unloaded, unlinked, ignored and muted models (including disabled entries inside stack loaders such as WeiLin)

### 1.0.21

- Seed / parameter sync is now exact: 20-digit seeds keep the original text from the image instead of being rounded into a different number
- When a seed is driven by a link, the write follows the link up to 3 hops upstream and refreshes the node's input box afterwards
- Base-model family isolation now traces each node's own model chain: a mixed canvas (MOSS + Krea2) keeps each segment on its own sampler instead of leaking MOSS values into a Krea2 node
- Honest write receipts: if a widget is owned by internal state and the assignment is ignored, the panel reports "not applied" instead of claiming success
- After a programmatic write the input box and the real value stay in sync, so the panel and the canvas no longer show different numbers

### 1.0.20

- Fixed empty **presets and favorites sidebar** after creating a loader from the top bar ("LoRA models" / "LoRA string import") on a canvas that had none
- The ready state of "Find missing LoRA links" now reads **LoRA missing-link search ready**

### 1.0.19

- LoRA string import gains **📝 Grab prompt** / **⚙ Grab sampling params**: metadata is prefetched right after an image or workflow is imported, and each button shows its own state (fetching / ready / no data) before you open the text
- Prompt grabbing no longer requires a sampler wired straight into CLIPTextEncode: text is traced upstream through WeiLin prompt nodes, text links, Set/Get relays and guider chains; a negative zeroed by ConditioningZeroOut is labelled as effectively empty
- The M menu can stay on screen as a floating panel (Settings → Show floating panel): draggable, collapses into an icon strip, and remembers its position and state
- Locally missing LoRAs are highlighted red with a **⚠ missing** tag in front of the name; folder headers and the top bar also report how many are missing
- Civitai metadata fetching is faster: on-disk cache, connection reuse and parallel preview downloads

### 1.0.18

- Model picker now has three separate view buttons — **Thumbnail / Icon / Text** — with a uniform 2px green selection border; gallery thumbnails share one cache with the LoRA dialog and are pre-decoded while idle, so covers are ready the moment the menu opens
- Fixed bugs in the Missing models panel and Find missing LoRA links, plus a few other small issues

### 1.0.17

- New **Missing models** panel in the M menu: scans the loaders that actually run on the canvas and lists locally missing models by type, one RED/Civitai candidate each
- **Fix references in one click**: a local file with the same name is swapped in and the workflow saved; the fix is remembered and reapplied after a reload
- Candidates are filtered by base-model family (Krea2 / Anima / Flux / XL family / SD1.5 / Moss / Qwen…), so no cross-base mismatches
- Search splits titles into stems (Chinese numeral suffixes, aliases, prefix truncation) and shows filename similarity; a **direct download** button appears when a version can be pinned
- Thumbnails ride the browser HTTP cache, so scrolling lists no longer refetches every image; a warm start costs almost no requests
- LoRA / base-model grids now render the first screen only and append as you scroll, so switching folders no longer rebuilds the whole folder
- Card covers appear together with the card itself — no black frame first, and no spinner or fade

### 1.0.16

- Top-bar M menu gains **LoRA string import**; when the canvas holds several loaders you can choose which one to add to
- Sharper image parsing: LoRAs are read even from Civitai-Saver images that only store hashes; muted, bypassed or unconnected nodes are ignored
- "Find missing LoRA links" shows up to 3 RED/Civitai candidates with a similarity score, 100% same-name hits highlighted, one click to open or copy
- The import dialog remembers its position; links open in your default browser

### 1.0.15

- LoRA string import accepts a dropped image or workflow and fills in `<lora:name:model:clip>`, WeiLin stacks included
- Missing files are matched by filename with the name's leading part weighted higher; near matches open a picker to confirm or keep the original

### 1.0.14

- Fresh installs start in text view: the model list opens as plain names, and thumbnail view is remembered once you switch to it. The image picker (LoadImage) still defaults to thumbnails
- With no MA loader on the canvas, the top-bar "LoRA models" dialog is no longer read-only: its footer button creates a loader node in the middle of the view, and the LoRAs you selected are added to that new node
- The top-bar M menu now closes when you click empty canvas

### 1.0.13

- Text-view hover preview works again; models with no cover show nothing instead of an empty box
- Base models accept a hand-picked cover, and the gallery card updates the moment the cover changes
- Only base-model / LoRA pickers offer thumbnail view; other model lists stay in text view, and node menus open without a delay

### 1.0.11

**More reliable Civitai lookups**

- Fixed the occasional "it exists on Civitai but the plugin can't find it": a direct connection stalled until timeout and was treated as a miss
- When the hash misses, the plugin now searches Civitai by filename and matches the model page; hits are labelled "matched by name"
- Models that genuinely are not on Civitai are recorded and skipped, so bulk downloads stop retrying them

**Context menu on base-model cards**

- Fetch info (single model, refreshes the card when done)
- Open on Civitai / reveal the folder / copy the file path

### 1.0.10

**Smoother canvas**

- Removed both full-canvas blur effects (drag-and-drop mask, gallery name bar), so panning and zooming no longer stutter
- Nodes no longer re-check their layout every 600 ms; correction only happens when something actually changed (resize, toggle, workflow load)

**Lighter, faster previews**

- List rows, the edit dialog and the hover preview now use small cached thumbnails (72 / 272 / 320 px) from the plugin's own cache instead of full-size images
- Hover preview is more reliable: scrolling the list no longer closes it, and switching rows no longer leaks it onto a neighbour

**List scrolling no longer repaints the canvas**

- Scrolling and reflow inside the panel stay inside the panel

**New "Base models" page**

- Click the M icon in the top bar: **Base models / LoRA models / Settings**. The base-model page lists every checkpoint and diffusion_model, with folders, sorting and search; it focuses the search box on open and remembers your last folder
- The info dialog mirrors the LoRA one: preview on the left; file name, location (one click reveals the file in Explorer), a Civitai model-page button, and an editable note on the right
- The title shows the Civitai model name (e.g. "MOSS Image"), falling back to the file name when no metadata has been downloaded yet
- Metadata downloads work with this plugin alone; if Lora Manager is installed, changes are pushed to it immediately so names, previews and notes match in both UIs
- Bulk "download info" only fetches what is really missing; files whose hash Civitai does not know (local quantized/merged builds) are flagged and skipped instead of retried forever

**Settings page**

- New "enable gallery" toggle; turn it off to fall back to ComfyUI's native LoRA picker

**Small extras**

- The LoRA row context menu now has "Fetch this one" under "Fetch info": with several rows selected it fetches only the right-clicked LoRA's metadata and preview

### 1.0.9

- The LoRA edit dialog now shows a preview thumbnail and supports click/drag image upload or replacement
- New nodes default to the slider weight control with the CLIP and recommended-weight columns hidden
- Added "Edit info" to the LoRA row context menu
- Added a top toolbar MA button that opens the Add/Replace LoRA dialog, shows the target node name, and provides a jump-to-node button for topbar launches
- Added a global header background color for groups that are not ignored and contain enabled LoRAs

### 1.0.8

- LORA string import now ignores common personal prefixes (krea2, k2, anima) and tolerates small filename differences, including OCR-confusable 1/i/I/l/L and 0/o/O; near matches open a picker with local candidates
- Replacing a LoRA now resyncs trigger words, note, and recommended weight from the new file while keeping model/CLIP weights and enabled state
- Dragging LoRAs now treats folder top/bottom edges and inter-folder gaps as easier insert targets, while the header center still drops into the folder
- Folder ignore now uses a crossed-out eye icon and supports separate global colors for ignored and normal states

### 1.0.7

- Added ComfyUI Desktop compatibility by replacing native prompt/confirm/alert dialogs with in-page dialogs across presets, folders, weights, and metadata actions

### 1.0.5

- Added author recommended weights: row badges, metadata refresh statistics, and one-click apply
- Recommended weights are detected and saved from every metadata crawl path; newly added LoRAs inherit saved values
- The LoRA info dialog shows recommended weight; LORA string imports sync trigger words and recommended weights
- The metadata manager only lists LoRAs whose Civitai info has a recommendation but local info does not; items without one are skipped
- Added a layout option to hide the recommended-weight column

### 1.0.4

- Added preset and favorites export/import in Settings
- Trigger-word toggling moved to right-click; multi-word triggers support per-word blocking and only enabled words are previewed
- Folder ignore now uses a dedicated eye button; clicking the folder title collapses or expands it
- Added CLIP weight follow/custom modes
- Added one-click metadata refresh for all LoRAs in the current workflow
- Added "Save as preset group" to the folder context menu
- Added target-group selection in the Add LoRA dialog
- Added a layout guard that keeps the embedded panel aligned with the node width
- Added a layout option to hide the CLIP weight column

### 1.0.3

- Initial public ComfyUI Registry release with groups, presets, Civitai metadata, Lora Manager integration, colors, chaining and i18n

</details>
</details>

**Main node UI**

<img src="docs/preview-node.png" width="520" alt="lyw-MA Loader node">

**Add / Replace LoRA dialog**

<img src="docs/preview-lora-picker.png" width="520" alt="Add or Replace LoRA dialog">

> The screenshots show the Chinese UI. The node follows ComfyUI's language setting: Chinese shows Chinese, other languages show English.

## Credits

This plugin is developed on top of [ComfyUI-ZML-Image](https://github.com/zml-w/ComfyUI-ZML-Image) (author: [**zml-w**](https://github.com/zml-w)) and [ComfyUI-Magic-Assistant](https://github.com/shigjfg/ComfyUI-Magic-Assistant) (author: [**shigjfg**](https://github.com/shigjfg)), and references [ComfyUI-Lora-Manager](https://github.com/willmiao/ComfyUI-Lora-Manager) (author: [**willmiao**](https://github.com/willmiao)). Thanks to all the original authors, and to group friend **you** for contributing bug fixes, new features, and improvement suggestions.

## Features

### Visual LoRA list

Every LoRA is a row with a thumbnail, weight slider, note field, trigger-word button and an enable toggle. Click a row to include/exclude it from loading; the row is dimmed when disabled. Weights, notes and trigger words are stored in the workflow, so each canvas keeps its own setup.

### Folders (groups)

- Group any selection of LoRAs into a folder
- Drag a row or a folder title's blank area to reorder freely — the position under the mouse pointer is the exact drop position, with a blue insertion line
- Drop a row onto a folder to move it inside; drop it on empty list space to move it back out
- **Ignore a group**: its LoRAs stop participating in loading while each row keeps its own enable state. Un-ignore and everything comes back exactly as before. Ignored groups also do not take part in *Group* / *Extra group* operations

### LoRA string import (image / workflow)

Drop a generated image (PNG / WebP / JPG) or a workflow `.json` into the import dialog and the `<lora:name:model:clip>` string is filled in automatically — WeiLin LoRA stacks included, muted / bypassed / unconnected LoRA nodes skipped (Civitai-Saver images that only store LoRA hashes work too). Names that are not on disk are matched against your LoRA folder with the leading part of the filename weighted far higher; near matches open a picker where you can pick a local file, keep the original name, or skip matching entirely.

The dialog remembers where you left it, and when the canvas holds several loaders you pick which one to add to. For files still missing, "Find missing LoRA links" lists 3 RED/Civitai candidates with a similarity score (100% same-name highlighted) to open or copy.

The same dialog carries two read-only buttons, **📝 Grab prompt** and **⚙ Grab sampling params**. Metadata is prefetched automatically after import and each button reports its own state (fetching / ready / no data); opening it shows the positive and negative text plus segmented sampling settings. Text is traced upstream along the links, so WeiLin prompt nodes, text links, Set/Get relays and guider chains all resolve; a negative zeroed by ConditioningZeroOut is labelled as effectively empty.

<img src="docs/preview-lora-string.png" width="520" alt="LoRA string import dialog">

### Presets and favorites

The left sidebar holds presets (multi-LoRA snapshots) and favorite collections. Drag a preset or favorite into the right-hand list and it is inserted exactly where you drop it — no more "always appended to the bottom". Single click still appends to the end.

### Multi-select and batch operations

Right-click any row to:

| Action          | Behavior                                                              |
| --------------- | --------------------------------------------------------------------- |
| Replace LoRA    | Swap the model file, keep position and settings                       |
| Duplicate LoRA  | Copy the selected rows to the end of the root list                    |
| Group selection | Move the selected rows into a new folder (original positions cleared) |
| Extra group     | Copy the selected rows into a new folder, originals untouched         |
| Fetch info      | Batch-fetch Civitai metadata for the selection                        |
| Fetch this one  | With multiple rows selected, fetch only the right-clicked row         |
| Colors          | Per-row color settings                                                |
| Delete          | Remove the row                                                        |

### Civitai metadata and previews

Trigger words and preview images are resolved by SHA256 against Civitai; when the hash misses, the plugin searches Civitai by filename and matches the model page (such hits are labelled **matched by name**). Results are saved next to the model file (`<model>.txt`, `<model>.png/.jpg/.webp`), together with a `<model>.metadata.json` sidecar. A built-in info manager can:

- batch fill missing info for the whole scope, a folder, or the current selection
- re-check sources, or update existing info
- keep **not found** items in their own category instead of polluting the fill results
- record models that genuinely are not on Civitai and skip them in later bulk runs
- pause automatically when Civitai rate-limits the requests

### Base models page

The M icon in the node title bar opens a small menu: **Base models / LoRA models / LoRA string import / Missing models / Settings**. Settings can turn this menu into a **floating panel** that stays on screen: drag it anywhere, click once to collapse it into an icon strip, and its position and state are remembered; click the same entry again to close it. The base-model page browses every checkpoint and diffusion_model in your `models` folder:

- grid of previews, folders, sorting, and a search box that is focused as soon as the page opens
- remembers the folder you were in when you come back
- an info dialog like the LoRA one: preview, file name, location (click to reveal the file in Explorer), a Civitai model-page button, and an editable note
- the title is the Civitai model name once metadata is downloaded, otherwise the file name
- "Download info" works standalone; with Lora Manager installed the result is pushed to it right away, so both UIs agree
- per-card context menu: **Fetch info** (single model, refreshes the card when done), open on Civitai, reveal the folder, copy the file path

### Missing models

**Missing models** in the M menu scans the canvas and only counts loaders that actually run (muted, bypassed, unconnected ones and ignored groups are skipped), then lists what is missing locally by type (LoRA / Checkpoint / UNet / CLIP / VAE / ControlNet / upscale…):

- one RED/Civitai candidate per item with a filename similarity score, 100% same-name hits highlighted; otherwise search each site manually
- click an item to jump to its node on the canvas (subgraphs are opened first)
- **Fix references in one click**: when a local file of the same name exists it is swapped in, errors cleared, missing models rescanned and the workflow saved; the fix is remembered and reapplied next time
- candidates are filtered by base-model family (Krea2 / Anima / Flux / XL family / SD1.5 / Moss / Qwen / HiDream / Chroma / Wan)
- missing LoRAs are highlighted red in the list with a **⚠ missing** tag in front of the name; folder headers and the top bar also report how many are missing, visible even when folded

### LoRA path re-matching

After switching machines or moving the `models/loras` folder, a workflow still points at the old paths and queues with a missing-model error. This runs automatically whenever a workflow loads or the LoRA list refreshes:

- Only rows whose recorded path really does not exist are touched; readable rows stay exactly as they are
- The name stored in the node is compared against the actual file names, **ignoring case, slash direction and a missing `.safetensors` suffix**
- No partial matching, no stem or version guessing, no cross-extension substitution: unmatched rows keep their original value and stay marked as missing
- The magnet icon at the right end of the toolbar is always visible and keeps the same muted grey-blue (missing count is shown in its tooltip). Click it to run again; the result pops up to the right of the icon and vanishes after a second, or immediately when you click the empty canvas or do anything else
- The node's right-click menu offers the same action

### Lora Manager integration (optional)

When [Lora Manager](https://github.com/willmiao/ComfyUI-Lora-Manager) is installed, the loader reuses the same sidecar format and its download endpoint, so both UIs show the same previews, titles and trigger words — and anything written here (including base models and notes) is pushed to Lora Manager immediately, no rescan needed. Without Lora Manager the loader falls back to its own crawl and still works standalone.

You can save a unified Civitai API Key under **Other settings** or **MA node → Settings → Civitai API Key**: the key saved in this plugin is used first, and when unset or cleared the loader automatically falls back to `civitai_api_key` from Lora Manager.

### Colors

Per-LoRA and per-folder colors, each with two modes:

- **Follow global** — the item uses the global default and changes with it
- **Fixed** — the item keeps its own colors regardless of global changes

The chosen mode is stored with the workflow.

### Chain output

`lora串输出` can be connected to another loader. Only the terminal loader applies LoRAs, so one model is patched once for the whole chain. Use `触发词输出` to emit the merged trigger words of the LoRAs that actually loaded.

### Language

Node title, ports, dialogs and the gallery UI all follow ComfyUI's language setting (Settings → ComfyUI Locale): Chinese shows Chinese, everything else shows English. You can also switch under **Other settings → Interface language** between Chinese / English; that entry updates ComfyUI's `Comfy.Locale` directly. Legacy local language overrides are no longer used.

### Performance notes

Only enabled LoRAs outside ignored groups are serialized into the node's stack. Disabled and ignored rows never reach the backend. LoRA tensors are cached by `(path, weight)` and unused entries are released after each run, so switching weights does not leak memory.

### Top-bar icon (M)

The **M** button opens **Base models / LoRA models / LoRA string import / Missing models / Settings**, and works even with no loader on the canvas — the LoRA dialog's footer button then creates one in the middle of the view and drops your selection into it.

<img src="docs/entry-m-menu.png" width="190" alt="Top-bar M menu"> <img src="docs/entry-base-models.png" width="380" alt="Base models page">

### Model picker

Clicking a model widget opens a list window with folder tabs, a search box, sorting (name or modified time, ascending/descending) and three independent view buttons:

- **Thumbnail** — cover grid
- **Icon** — single-column list with a small cover on each row
- **Text** — single-column names; hovering a row pops up the larger cover, and models without one show nothing

The selected entry has a uniform 2px green border. All three views share the same thumbnail cache and idle pre-decoding, so first-screen covers are usually ready the moment the menu opens. Only base-model (Checkpoint / UNet) and LoRA lists can switch views; CLIP, VAE, ControlNet, upscale and the rest stay in text view.

<img src="docs/view-thumb.png" width="330" alt="Thumbnail view"> <img src="docs/view-text.png" width="330" alt="Text view">

### Gallery node (Danbooru / Gelbooru / Civitai / Pixiv)

The gallery node from Super-Gallery is now merged into this plugin as `lyw-画廊 Super (Danbooru/Gelbooru/Civitai/P站)`; the standalone Civitai nodes are no longer exposed, while the MA loader and Style Filter nodes stay unchanged.

- Four sources: Danbooru, Gelbooru, Civitai and Pixiv; the Civitai API key is shared with the MA loader
- Ratings are unified as **All / Safe / Restricted**; Pixiv has a prompt filter that defaults to **Prompt only**; workflow cards on Civitai and Pixiv extract their positive prompt from the workflow
- Right-click details can show the prompt, copy tags and copy the prompt; supports workflow filtering, search, sorting, time range, favorites, history and pagination
- Sensitive-content blur uses a low-cost two-color gradient that discards original image details; filters are saved in node state

## Installation

```bash
cd ComfyUI/custom_nodes
git clone https://github.com/shengdaklp99/ComfyUI-lyw-MA-Loader.git
```

Restart ComfyUI. The node appears under **✨ Magic Assistant → lyw-MA Loader**.

Requirements: ComfyUI with its bundled `torch`, `numpy` and `Pillow`. `opencv-python` is optional and only used to extract the first frame from video previews.

## Quick start

1. Add **lyw-MA Loader** and connect `model`.
2. Click **Add** to append LoRAs, or drag presets/favorites from the sidebar.
3. Click a row to toggle loading; adjust weight and note inline.
4. Right-click a row for batch operations.
5. To manage base models, click the **M** icon in the node title bar → **Base models** (browse, download info, edit notes).
6. Optionally connect the trigger-word output to a text encoder.

## Node reference

| Port      | Direction        | Description                          |
| --------- | ---------------- | ------------------------------------ |
| `model`   | input            | Model to patch                       |
| `lora串接受` | input (optional) | LoRA chain from an upstream loader   |
| `model`   | output           | Patched model                        |
| `触发词输出`   | output           | Merged trigger words of loaded LoRAs |
| `lora串输出` | output           | LoRA chain for the next loader       |

## Troubleshooting

- **Node title stays Chinese on an English system** — ComfyUI caches `/i18n` at startup; restart ComfyUI, then hard-refresh the browser (Ctrl+Shift+R).
- **"Missing LoRA file(s)" on queue** — the workflow references a model that no longer exists; the node validates the stack before running.
- **Preview not showing** — run the info manager once, or check that the preview file sits next to the model.

## Contributing

Issues and pull requests are welcome.

