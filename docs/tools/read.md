# read

> Read files, directories, archives, SQLite databases, internal resources, images, documents, and URLs through one `path` string.

## Source

- Entry: `packages/coding-agent/src/tools/read.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/read.md`
- On-demand doc topics (`ReadTool.docTopics()`): `help://read/sources` (`prompts/tools/read-sources.md`: SQLite, archive, JSON query, executable, video, SVG and merge-conflict selectors, plus `write` targets for archives and SQLite) and `help://read/urls` (each internal URL scheme's `promptReference()`: sub-paths, queries and limits its one-line system-prompt entry leaves out).
- Key collaborators:
   - `packages/coding-agent/src/tools/path-utils.ts` — prefer literal filenames; normalize local paths and recover accidental delimited path lists.
   - `packages/coding-agent/src/tools/details/read.ts` / `packages/coding-agent/src/tools/line-ranges.ts` — split trailing selectors and parse line ranges; `packages/coding-agent/src/tools/read-selector.ts` resolves raw, range, and tail selectors.
   - `packages/coding-agent/src/tools/read-archive.ts`, `read-sqlite.ts`, `read-binary.ts`, `read-pdf.ts`, and `read-format.ts` — specialized readers and shared formatting/pagination.
   - `packages/utils/src/ar` (`@oh-my-pi/pi-utils/ar`) — unified archive registry: detect `archive.ext:inner/path`, index archives, list/read entries.
   - `packages/coding-agent/src/tools/sqlite-reader.ts` — detect SQLite targets, parse selectors, render tables.
   - `packages/coding-agent/src/tools/fetch.ts` — URL parsing, fetch/render pipeline, URL cache/artifacts.
   - `packages/coding-agent/src/internal-urls/router.ts` — built-in internal-resource registry, including `ssh://` and `help://`; MCP may advertise additional schemes.
   - `crates/natives/src/edit.rs` (`notebook_to_editable_text`, exposed as `notebookToEditableText`) — convert `.ipynb` to editable cell text.
   - `packages/coding-agent/src/utils/cpuprofile.ts` / `sample-profile.ts` — summarize recognized profiler reports.
   - `packages/coding-agent/src/utils/file-display-mode.ts` — decide hashline vs line-number vs raw display.
   - `packages/coding-agent/src/workspace-tree.ts` — render directory trees.
   - `packages/coding-agent/src/edit/store.ts` — session-scoped native `EditStore` for snapshots and hashline verification/recovery.
   - `packages/coding-agent/src/tools/index.ts` — registers `read: s => new ReadTool(s)`.

## Registration / Visibility

- Metadata: `strict = true`, `loadMode = "essential"`. Approval normally uses the internal scheme's read tier; PDF page screenshots require `"exec"`.
- The model-facing prompt renders hashline guidance from the live display mode; it names the special sources and links `help://read/sources` for their selectors, which lists executable analysis views only when a disassembler backend resolves (`disassembler.backend`).

## Inputs

| Field  | Type     | Required | Description                                                                                              |
| ------ | -------- | -------- | -------------------------------------------------------------------------------------------------------- |
| `path` | `string` | Yes      | Filesystem path, internal URL, or web URL. May end with a trailing selector such as `:50-100` or `:raw`. |

### Selector grammar

For normal file-like reads, `splitPathAndSel()` in `packages/coding-agent/src/tools/details/read.ts` recognizes the final suffix only when it matches one of these forms:

| Suffix                        | Meaning                                                                                                                                        |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `:raw`                        | Verbatim formatting without structural summaries or line prefixes; output and large-file limits still apply.                                                                            |
| `:img`                        | Rasterize a local `.svg`/`.svgz` file and return it as an image block for vision input. Only local SVG/SVGZ files are supported.               |
| `:conflicts`                  | Scan a local file for unresolved Git merge-conflict regions, register them in session conflict history, and render a compact `#N Lx-Ly` index. |
| `:N` / `:LN` / `:N-` / `:N..` | Start at 1-indexed line `N`, open-ended.                                                                                                       |
| `:A-B` / `:LA-LB` / `:A..B`   | Inclusive 1-indexed line range (`..` is a forgiving alias normalized to `-`).                                                                  |
| `:A+C` / `:LA+LC`             | `C` lines starting at `A`; tool converts this to end line `A + C - 1`.                                                                         |
| `:-N`                         | Last `N` lines; `N` must be positive. Also combines with `:raw` and with ranges in a comma list (`:1-12,-15`).                                 |
| `:R1,R2,...`                  | Multiple ranges, sorted and merged before reading (for example `:5-16,960-973`).                                                               |
| `:range:raw` or `:raw:range`  | Same line selection, but raw output. Exception: a lone bare `N` is the single line `N` (`:17:raw`); `:N-:raw` stays open-ended.                |

Validation in `parseLineRangeChunk()`:

- line numbers are 1-indexed; `:0` throws.
- `+` counts must be `>= 1`.
- `-` end must be `>= start`.

Line addresses count physical lines: `alpha\nbeta\n` has two addressable lines, and its final terminator does not create an empty third line. Raw windows beginning at the file's start preserve its UTF-8 BOM; windows reaching EOF preserve the actual final LF or CRLF terminator, including bounded and tail selections.

Selector parsing intentionally falls through for unrecognized trailing `:...`; archive and SQLite paths consume their own colon syntax.

A comma list may repeat the selector colon after a comma (`:1-30,:-30` reads as `:1-30,-30`, `:raw` on either side included). `splitPathAndSel(path, { foldListColons: false })` keeps that colon in the path, and the literal-preferring splitters use it so an existing file named like the list's head (`a:1-30,`) still wins.

URL selectors are parsed separately in `packages/coding-agent/src/tools/fetch.ts`, but use the same line-range parser for `:raw`, `:N`, `:A-B`, `:A+C`, `:5-10,20-30`, and `:range:raw` / `:raw:range`. Because URL ports also use `:`, add a trailing slash before a selector on a host/port URL, e.g. `https://example.com/:80`.
Literal filesystem paths take precedence over selector interpretation, so an existing POSIX filename that ends in selector-looking text is read literally.

## Outputs

- Single-shot `AgentToolResult` built through `toolResult()` in `packages/coding-agent/src/tools/tool-result.ts`.
- `content` is usually one text block. Image reads may return `[text, image]`.
- `details` is path-dependent. `ReadToolDetails` may include:
   - `kind: "file" | "url"` (URL path uses `kind: "url"`; file reads usually omit `kind`)
   - `isDirectory`
   - `resolvedPath`
   - `suffixResolution`
   - URL fields: `url`, `finalUrl`, `contentType`, `method`, `notes`
   - `truncation` (`ReadTruncationStats`: counters and flags only; no duplicate `content` field)
   - `displayContent` (unprefixed text + starting line for TUI rendering)
   - `summary` (`lines`, `elidedSpans`, `elidedLines`) for structural summaries
   - `conflictCount` for `<path>:conflicts`
   - `displayReadTargets` when the tool recovered an accidental delimited list of paths for TUI display
   - `meta` from `packages/coding-agent/src/tools/output-meta.ts`
- `details.meta.source` is set to the backing path, URL, or internal URL.
- `details.meta.truncation` carries shown range, total lines/bytes, next offset, and optional `artifactId` for cached URL output.
- Read result bodies live in `content`; `details.displayContent` remains the unprefixed TUI representation. Extensions that previously read `details.truncation.content` must use those fields instead. Older session records containing the extra field still load and render without migration.
- Directory/archive listings and SQLite table lists also set `details.meta.limits` when list limits trigger.
- Oversized JSON query results retain a nonempty UTF-8 preview and a full-output artifact, including compact results whose first line exceeds the inline byte limit.

## Flow

1. `ReadTool.execute()` accepts `{ path }`. `file://...` inputs are expanded first with `expandPath()`.
2. It tries web URL handling via `parseReadUrlTarget()` from `packages/coding-agent/src/tools/fetch.ts`.
   - Plain URL reads call `executeReadUrl()`.
   - URL reads with line selectors fetch/render into the URL cache as needed, then paginate the rendered text locally.
3. It checks the internal URL router, including built-ins and MCP-advertised schemes.
   - URLs of file-backed schemes that the router locates to a local file (`local://` (spills included), `agent://`, `skill://`, `memory://root/...`, `vault://`, ...) read that file through the filesystem pipeline, so images, `:img`, conversion, selectors, streaming, and snapshots behave like filesystem reads while the URL stays the result's source. An image question (`?q=`) is split off only for `local://` and `attachment://` images; on other schemes `?q=` stays part of the URL.
   - `agent://` path extraction (`/path`) returns a discrete value that bypasses pagination.
   - Other internal resources are paginated in memory.
4. It prefers an existing literal filesystem path before treating selector-looking colons as archive, SQLite, PDF-image, or line-selector syntax.
5. It tries archive resolution next with `resolveArchiveReadPath()` in `read-archive.ts`.
   - `parseArchivePathCandidates()` uses the unified archive extension registry before `:sub/path`.
   - On success, `readArchive()` either lists a directory or decodes an entry as UTF-8 text.
6. It tries SQLite resolution with `resolveSqliteReadPath()` in `read-sqlite.ts`.
   - `parseSqlitePathCandidates()` scans for `.sqlite`, `.sqlite3`, `.db`, `.db3` before any `:table`, `:key`, or `?query` suffix.
   - `readSqlite()` dispatches on `parseSqliteSelector()`. A file owned by a disassembler backend is not read as SQLite: a Binary Ninja `.bndb` is a SQLite file, yet it takes the disassembler route. Executable and disassembler-database analysis view targets are then handled by `resolveBinaryViewPath()` and `readBinary()`.
7. Otherwise it treats the input as a local filesystem path.
   - `resolveReadPath()` expands `~`, resolves relative to session cwd, treats bare `/` as session cwd, and retries macOS screenshot/NFD/curly-quote variants.
   - If the path does not exist, `findUniqueWorkspaceSuffix()` attempts a workspace-wide unique suffix match (skipped for remote mounts). A cwd-root filename matching the active `local://` plan basename may recover that plan. As a final guarded recovery, a mistakenly delimited list of existing paths is read part by part; callers should still issue one `read` per path.
   - A resolved target that is neither a regular file nor a directory (character or block device, FIFO, socket) is rejected with a `ToolError` naming its kind. Reads run in-process, so reading `/dev/stdin` or a FIFO would block, and `/dev/zero` would never finish, on a native thread that no timeout or abort can cancel.
8. Directories go through `#readDirectory()`.
9. Non-directories branch by content type:
   - image metadata / inline image
   - summarized macOS `sample` or V8 `.cpuprofile` report
   - editable notebook text
   - markit-converted document
   - binary-file notice unless `:raw` was explicit
   - structural summary for parseable code/prose
   - buffered or streamed text/line-range read
10.   Local files up to `SNAPSHOT_MAX_BYTES` (4 MiB) are buffered once for detection, summaries, ranges, and snapshots; larger text files use `streamLinesFromFile()`. Explicit numeric selectors (`:N`, `:N-M`, `:N+K`, `:-N`, multi-range) return exactly the requested line set; only an unranged read may surface an enclosing block's boundary lines.
11.   Hashline-eligible local reads record snapshots and seen lines in the session's native `EditStore` for later hashline verification/recovery. Files over the snapshot byte cap are not snapshotted.
12.   If suffix resolution happened, the first text block is prefixed with `[Path '...' not found; resolved to '...' via suffix match]`.

## Modes / Variants

### Local text files

- No selector: if summarization is enabled and the file is eligible, `trySummarize()` (`packages/coding-agent/src/tools/read-summary.ts`) calls `summarizeCodeAsync()`.
   - Defaults: `read.summarize.enabled = true`; prose (`.md` variants and `.txt`) stays unsummarized unless `read.summarize.prose = true`; files below `read.summarize.minTotalLines = 100` stay verbatim, except C# declaration views.
   - Hard guards: file size `<= 2 MiB` (`MAX_SUMMARY_BYTES`), line count `<= 20_000` (`MAX_SUMMARY_LINES`).
   - Summary output keeps selected declarations and replaces elided spans with `…` or merged brace-pair lines containing `{ … }`. When at least one span is elided, the text content ends with a footer like `[…NNln elided; re-read needed ranges, e.g. <path>:5-16,40-80]` using concrete ranges from the actual elisions.
   - When an elided block sits between matching brace lines, `renderSummary()` may merge them into one anchored line rather than emitting separate opener/closer lines.
   - C# bare reads retain declarations and member/accessor signatures without unfolding executable bodies. Projected signatures use `~start-end:` rather than editable source-line anchors; their footer gives exact ranges for retrieving the original code. Grammar, parse and size failures explicitly identify the returned text as an excerpt.
- Explicit selector or summarization miss: text read from the buffered file, or a streamed window for larger files.
   - Default open-ended limit is `read.defaultLimit = 300`, clamped to `[1, DEFAULT_MAX_LINES]`.
   - Non-raw line ranges include one preceding and three following lines and may include the opening/closing line of a cut block. `:raw` selects exact original bytes without display context. Directory listing selectors slice rendered entries without context.
   - Non-raw output uses `resolveFileDisplayMode()`:
      - hashline numbered output when edit mode is hashline, read is not raw, source is mutable, and the edit tool exists
      - otherwise optional line numbers when `readLineNumbers === true`
      - raw mode suppresses both
- Prefix format in hashline mode is a `[PATH#TAG]` header followed by `LINE:TEXT`, e.g. `[src/foo.ts#0A1B]` and `41:def alpha():`, from the session's native `EditStore` plus `formatNumberedLine()` / `formatHashlineHeader()`.
- The `edit`/hashline path consumes that header plus bare line numbers later; the four-hex tag is a content-derived hash of the whole normalized file, resolvable through the `EditStore` that recorded it. Immutable sources and `:raw` intentionally suppress hashline headers.
- Raw comma ranges concatenate original source bytes for the resolved sorted/merged ranges, without artificial separators or elision rows. Raw output still obeys byte/line ceilings. Conflict markers remain source text: registration and `conflictCount` are retained, with instructions in `details.notes` rather than the body.
- When every range of a raw read starts past the end of a non-empty source, the body is the bounds notice instead of empty text. This applies to model-facing reads only: programmatic raw reads, including those delegated through the eval bridge, keep it in `details.notes`. When at least one range selects lines, skipped-range notices stay in `details.notes` so the body holds only the selected bytes. Repeated raw reads also keep loop hints in `details.notes`, and recovered paths stay in `details.suffixResolution` without a body prefix. `details.raw` carries the resolved mode to these shared notice emitters, including when a literal filename resembles a selector.

### Directory listings

- `#readDirectory()` calls `buildDirectoryTree()` with:
   - `maxDepth = 2`
   - `perDirLimit = 12`
   - `rootLimit = null`
   - `lineCap = null`; selectors slice the full rendered listing afterward, including tail selectors
- `buildDirectoryTree()` sorts siblings by recency, shows file sizes and relative ages, and may mark `limits.resultLimit` when the tree truncates.
- Empty directories render as `(empty directory)`.

### Archives

- Supported archive containers (extension table in `packages/utils/src/ar/registry.ts`): tar family `.tar`, `.tar.gz`/`.tgz`/`.unitypackage` (gzip-compressed TAR), `.tar.bz2`/`.tbz2`/`.tbz`, `.tar.xz`/`.txz`, `.tar.zst`/`.tzst`, `.tar.z`; ZIP family `.zip`, `.jar`, `.war`, `.ear`, `.apk`, `.whl`, `.ipa`, `.xpi`, `.vsix`, `.nupkg`, `.cbz`; standalone `.rar`/`.cbr`, `.7z`, `.iso`, `.cab`, `.cpio`, `.rpm`, `.ar`/`.a`/`.lib`, `.deb`, `.lzh`/`.lha`, `.arj`, `.asar`; single-stream `.gz`, `.bz2`, `.xz`, `.zst`, `.z`, `.lzma`.
- Syntax: `archive.ext`, `archive.ext:path/inside`, `archive.ext:path/inside:50-60`, `archive.ext:path/inside.json?q=.x`.
- File-backed internal archive URLs use the same member syntax, for example `local://bundle.tar.gz:src/module.py:10-25` or `local://bundle.tar.gz:src/`.
- Unity packages use the same listing and member selectors, for example `assets.unitypackage:<asset-directory>/pathname`.
- `openArchive()` dispatches through the `@oh-my-pi/pi-utils/ar` registry (`packages/utils/src/ar/open.ts`); limits live in `packages/utils/src/ar/limits.ts`: in-memory archives cap at 256 MiB, index reads at 64 MiB, and individual member extraction at 64 MiB.
- ZIP/APK listings inspect central-directory metadata without extracting member payloads. An unrelated oversized member does not block browsing or reading a smaller member; packed and unpacked member limits still apply before extracting the selected target. Whole-archive materialization and document packages retain separate cumulative limits.
- Plain TAR indexing reads headers and bounded metadata through byte ranges, skipping member payloads. Its container size is not subject to the whole-buffer limit; selected members retain the extraction limit.
- Archive paths normalize `/`, drop `.` segments, and reject `..`.
- Directory reads list immediate children; files show `name` plus ` (size)` when size > 0.
- Directory listing default limit is `500` entries in `readArchiveDirectory()`.
- Selected PDF entries use the same Markdown conversion as ordinary PDF files, including line, multi-range, tail, and raw selectors. The read identity retains both the archive and member path and is immutable.
- PDF page-image reads such as `a.zip:folder/sample document.pdf:page2.png` render only the selected member through Chromium. Its bounded temporary PDF is removed after success, failure, or cancellation; archive paths are never unpacked into the working directory.
- Other file entries are UTF-8 decoded. Unsupported binary entries return `[Cannot read binary archive entry '...' (...)]` instead of bytes.
- Text archive entries are paginated in memory as immutable resources (no hashline anchors) and accept [JSON queries](#json-queries).

### Executables and disassembler databases

- Bare reads of ELF/PE/Mach-O binaries (including extensionless files) and disassembler database files (IDA `.i64`/`.idb`, Binary Ninja `.bndb`) return on-disk metadata only (`entityLabel: "binary metadata"`). They never open an analysis database or provision a backend; line selectors page the metadata text. `:raw` bypasses this path. A `.bndb` is a SQLite file but takes this route, bare or with a view, rather than the SQLite one.
- The metadata footer lists the explicit analysis selectors and points to eval's `dsm` namespace (`help://eval/dsm`), or, when `disassembler.backend` resolves to no backend, says analysis is disabled.
- Analysis views are explicit opt-in: `:overview` (function list), `:<func|0xaddr>` (pseudocode), `:<func>:asm`, `:imports`, `:exports`, `:strings`, and `:xrefs:<func|0xaddr>`. Reserved view names win over same-named functions, which stay reachable by address. Append line selectors to page the rendered view (`bin:main:10-40`). They open the database through the selected backend (IDA, Ghidra, or Binary Ninja), which may provision Ghidra on first use; see [`dsm`](dsm.md).
- Universal Mach-O reads use the host-architecture slice by default; `bin:@x86_64` selects another slice's metadata and `bin:@x86_64:main` analyzes it.
- Analysis selectors fail when no backend is available. A database file opens only under the backend that owns it: `.i64`/`.idb` analysis requires `disassembler.backend=ida` and `.bndb` analysis requires `disassembler.backend=binja`; under another backend the view throws a `ToolError` naming the owner. Views are immutable generated text and do not seed hashline edits.

### Video

- Requires `ffmpeg` and `ffprobe`. Bare video reads return metadata plus a contact-sheet preview for image-capable models; text-only models receive metadata and frame-read hints.
- `:412` selects a frame index; `:1h5m42s`, `:90s`, or `:01:23` selects a timestamp. These are frame selectors, not text line numbers.
- `?q=` image questions are not supported for video.

### Profiler reports

- A whole-file read of a recognized macOS `sample` call-tree file (`*.sample.txt`) or V8 `.cpuprofile` JSON returns a bottleneck summary rather than the raw dump when valid and at most `32 MiB`.
- The summary is generated text: it has no row numbers, hashline header or `:N` continuation, and one over `tools.artifactSpillThreshold` spills to an artifact like any tool result. Line selectors, tails and `:raw` read the original file, so their line numbers and snapshot tag are the file's.
- A file that merely has one of those names/extensions but does not parse as the expected report falls through to ordinary text handling.

### SQLite databases

- Database detection requires both a matching extension and a valid SQLite file header (`isSqliteFile()`).
- Selector forms from `parseSqliteSelector()`:

#### `db.sqlite`

- `kind: "list"`
- Lists non-`sqlite_%` tables with row counts.
- `readSqlite()` caps the rendered list to `500` tables via `applyListLimit()`.

#### `db.sqlite:table`

- `kind: "schema"`
- Returns `sqlite_master.sql` plus sample rows.
- Sample size is `DEFAULT_SCHEMA_SAMPLE_LIMIT = 5`.

#### `db.sqlite:table:key`

- `kind: "row"`
- Resolves by primary key when the table has exactly one PK column; otherwise falls back to `rowid` lookup.
- No query parameters allowed on row lookups.

#### `db.sqlite:table?limit=...&offset=...&order=...&where=...`

- `kind: "query"`
- Defaults: `limit = 20`, `offset = 0`.
- `limit` is capped at `500`.
- `order` accepts `column` or `column:asc|desc` and must name an existing column.
- `where` is accepted only after `validateWhereClause()` rejects comments, semicolons, and control keywords like `LIMIT`, `OFFSET`, `UNION`, `ATTACH`, `PRAGMA`.
- Unknown query parameters throw.

#### `db.sqlite?q=SELECT ...`

- `kind: "raw"`
- Cannot be combined with a table selector; the only other query params are `limit` and `offset`, which page the query's rows as they page a table (defaults `limit = 20`, `offset = 0`, `limit` capped at `500`) and add a footer naming the next page's `?q=…&limit=…&offset=…`. Any other param throws, naming it.
- Empty `q` throws.
- `executeReadQuery()` prepares the SQL and rejects bound parameters. With `limit`/`offset` it runs the query as a subquery under `LIMIT ? OFFSET ?`, so skipped rows are never built; statements that cannot nest (`PRAGMA`, `EXPLAIN`) skip `offset` rows while iterating instead. Without them it collects rows from `statement.iterate()` capped at `MAX_RAW_QUERY_ROWS = 1000`. It does not verify that the SQL starts with `SELECT`.

- Rendering caps in `packages/coding-agent/src/tools/sqlite-reader.ts`:
   - ASCII table width `120` (`MAX_RENDER_WIDTH`)
   - per-column width `40` (`MAX_COLUMN_WIDTH`)
- `openSqliteReader()` in `@oh-my-pi/pi-utils` opens the database with strict Bun SQLite, `PRAGMA query_only = ON` and `busy_timeout = 3000`. It normally opens read-only; missing WAL sidecars or `SQLITE_CANTOPEN` trigger a read-write connection (`create: false`) solely to initialize sidecars.

### JSON queries

- Query captures use `MAX_QUERY_CAPTURE_CHARS = 5242880` UTF-16 units (JavaScript string length), separate from UTF-8 preview/artifact byte budgets. An unpaged capture stopped at that cap fails explicitly because the complete result was not captured; a paged query also fails when the cap prevents reaching its requested page. Narrow the filter or request a page rather than treating a captured prefix as the full result.
- When the preview is limited, `readJson` stores the complete captured query result for that read at `local://N.log` before the central wrapper can recapture the preview. It stores neither the clipped preview nor suffix-resolution guidance as the full capture. Valid page results still carry their normal continuation hint; a capture failure never advertises a prefix as a complete artifact.
- `file.json?q=<jq filter>` runs the embedded jq interpreter. `raw=true` returns unquoted strings; `compact=true` keeps values on one line. `offset` and `limit` page array elements or whole JSONL results with a continuation hint.
- Explicit JSON selectors also work on backups of JSON files (`config.json.bak`, dated suffixes) and on other files, such as extensionless ones, whose content opens with a JSON object or array. Existing literal filenames containing `?` win over selectors; raster image, video, SVG `:img` and PDF-page questions keep their image route. Invalid JSON in a JSON-named file reports a JSON parse error.
- Modifier-only selectors (`?limit=2`, `?offset=1`, `?raw=true`, `?compact=true`) and empty `q=`/`query=` use the identity filter `.`. Unknown-only query strings are not JSON selectors.
- One leading UTF-8 BOM is accepted per JSON input, including JSONL. U+FEFF inside strings and raw-input (`jq -R`) bytes remain unchanged; malformed JSON still reports a parse error.
- `ssh://HOST/tmp/data.json?q=.items&limit=2` resolves the bare SSH file URI and runs the same JSON renderer locally on its bounded text. The 1 MiB SSH ceiling still applies. Filters never enter the remote shell, `%3F` still names a literal `?`, and unsupported URL parameters remain errors. Temporary query input is owned and removed on success, failure, or cancellation; trailing line selectors address query output.
- Archive members accept JSON queries (`archive.tar:receipt.json?q=.x`). A literal member name containing `?` wins; otherwise the query runs on the extracted UTF-8 member text, and trailing line selectors address query output. Directory, PDF, and binary members with a JSON selector throw a `ToolError`.

### Documents

- `CONVERTIBLE_EXTENSIONS` in `packages/coding-agent/src/utils/markit.ts` covers `.pdf`, `.doc`, `.docx`, `.ppt`, `.pptx`, `.xls`, `.xlsx`, `.rtf`, `.epub`.
- `convertFileWithMarkit()` converts the file to text/markdown; line-range and `:raw` selectors then apply to the converted output (`file.pdf:50-100`, `:5-16,40-80`).
- XLSX conversion supports namespace-prefixed SpreadsheetML, shared and inline rich strings, and cached formula values. Missing worksheet relationships or parts are explicit failures; an empty worksheet still retains its sheet heading.
- PDF member-looking paths now request Chromium page screenshots, not embedded-image extraction. `doc.pdf:p11-img0.png` or `doc.pdf:page11.png` selects page 11; an empty or unrecognized member defaults to page 1. There is no member listing or extracted-image cache. Numeric line selectors still page converted document text.
- Page screenshots use the shared headless browser, a temporary 874x874 tab closed after capture, and a 30-second render deadline. The capture is the viewport, which the viewer fits the page into (`view=Fit`); a full-page capture often came back without the PDF plugin's frame. The square tab gives portrait and landscape pages the same long side. They support `?q=` image questions and otherwise follow normal image presentation.
- PDF pages without extractable text (scans) get a note after the converted text naming the page numbers and the `:page<N>.png` member.
- Conversion failures return a text block like `[Cannot read .pdf file: ...]`.

### Jupyter notebooks

- `.ipynb` goes through native `notebookToEditableText()` unless `:raw` was requested.
- Output is editable plain text with markers like:

```text
# %% [code] cell:0
...
```

- Raw mode bypasses that conversion and falls back to file-text reading.

### Images

- Image detection is metadata-based (`readImageMetadata()`).
- Max accepted image size is `20 MiB` (`MAX_IMAGE_INPUT_BYTES`, re-exported as `MAX_IMAGE_SIZE`). Larger files throw.
- `read <image>?q=<question>` loads the image for the resolved vision model and returns its answer as one text block.
- Without `?q=`, image-capable active models receive a text note plus an inline image block.
- The text note identifies the source MIME. When resizing transcodes the preview, a separate `Preview:` field identifies the emitted image MIME; the source file remains unchanged.
- Without `?q=`, text-only active models receive metadata (MIME, bytes, dimensions, channels, alpha) plus a `?q=<question>` hint.
- `images.questionTimeoutMs` limits each delegated image question; `0` disables the timeout.
- `images.questionRouting: active` answers `?q=` only with the active model and errors when it cannot read images; the default `auto` may fall back to a vision model on another provider. Text-only active models then get metadata without the `?q=` hint.
- Unsupported/undecodable image formats throw a `ToolError`.

### Internal URLs

- `read` delegates internal and MCP-advertised schemes to `InternalUrlRouter`; the built-in registry currently includes `agent://`, `attachment://`, `cfg://`, `conflict://`, `help://`, `history://`, `issue://`, `local://`, `mcp://`, `memory://`, `mr://`, `omp://`, `pr://`, `proc://`, `rule://`, `security://`, `skill://`, `ssh://`, and `vault://`.
   - `security://` is reserved for the OMP-owned, producer-neutral, read-only security-analysis store.
   - `agent://<id>` reads a subagent's latest completed output, including a successful message-result follow-up after revival that the parent requested or the user typed into the focused subagent session; while a newer turn runs, the previous output is marked superseded. Agents without published output return status and progress; unavailable or empty output is explicit. `/key/index` extracts from the latest published JSON result; `/report` also addresses a plain Markdown report and supports the bare URI's line coordinates. Peer-woken message replies and cancelled or empty message-result follow-ups do not replace the accepted result, nor do structured wakes without a `yield`. `agent://all` is write-only. Bare `history://` lists registered agents and persisted subagents; `history://<id>` reads a transcript across turns.
   - `proc://` lists caller-visible background jobs (including running agents without job rows) and project services; `proc://<id>` returns status and available output/logs without consuming async-result delivery. A running subagent's row also shows its automatic retry, if one is in progress, and its latest requests, cost, context fill, completion estimate and stage, as in `wait`. Service log files are searchable with `grep proc://<id>`.
   - `help://<tool>` lists that tool's doc topics, one `help://<tool>/<topic>` per line; `help://<tool>/<topic>` reads one topic. The scheme is read-only.
   - `ssh://host/<path>` reads a remote UTF-8 file or directory; bare `ssh://` lists configured hosts. Reads use a verified POSIX or PowerShell transfer backend and retain the 1 MiB UTF-8 limit. JSON files support the same `?q=<jq>`, raw/compact output, pagination, and trailing line selectors as local JSON; the query is consumed before remote path resolution. Percent-encode literal `:`, `?`, or `#` in filenames, keeping `%3F` distinct from the JSON query delimiter.
`ssh://host/~/path` and `ssh://host/~` resolve against the connected remote account's `HOME`, never the local home; only this literal `/~/` or `/~` URI spelling expands. `/%7E/` remains a literal absolute tilde directory, `/~user` is unsupported, and other shell expansions do not run. Percent-encode literal `:`, `?`, or `#` in the path.
   - `history://current/full` exposes the caller's complete current branch when `compaction.experimentalContextManagement` is enabled. It includes original text, tool outputs, entry IDs, and compaction boundaries. Use shared line/raw selectors such as `history://current/full:raw:1-200`. `?detail=`, `?budget=` and `?turns=` read the branch as a `history://<id>` transcript, compacted turns included. A fragment, an extra path, or a trailing slash after `full` is rejected. It requires a matching live session owner and never falls back to registry or disk lookup. Bare `history://current` reads the same unless an agent is named `current`. See [experimental context windows](../compaction.md#experimental-notes-backed-context-windows).
- `#handleInternalUrl()` behavior:
   - parses the URL with `parseInternalUrl()` so colons inside the host segment are legal
   - handles URLs with no local file (virtual and remote schemes, plus located schemes whose target is a directory or missing)
   - returns discrete values (`shape: "value"`, e.g. `agent://` path extraction) without pagination; otherwise paginates the resolved text in memory
   - `:img` is rejected here; it requires a file-backed URL. A file-backed URL that only reached this path because locate deferred to a remote resolve (an unknown `skill://` while MCP is available) reports its local miss (`Unknown skill`) instead
   - passes `immutable` (defaulted from the scheme spec) through to `resolveFileDisplayMode()` so anchors are suppressed for immutable resources such as skills, memory, and agent outputs
   - sets `ignoreResultLimits: true` for schemes whose spec is `unbounded` (`skill://`) so the full text is paginated only by explicit selectors, not by the normal default line limit; a resource can override that (`InternalResource.unbounded`), which `skill://` does for MCP-served skill text
- `conflict://` blocks are registered by the `<path>:conflicts` selector; `conflict://<N>` reads one registered marker block, and `/ours`, `/theirs`, `/base`, or `/both` selects a side. Ordinary head, tail, comma-list and `:raw` selectors address lines relative to that block or side (`conflict://1/theirs:1-3`, `conflict://1/theirs:raw:-20`); displayed line numbers retain their original file coordinates. `conflict://*` is write-only.
- `issue://<N>` / `pr://<N>` (and the long form `issue://<owner>/<repo>/<N>` / `pr://<owner>/<repo>/<N>`) route through the same SQLite cache the `github` tool writes to; `?comments=0` selects the no-comments rendering. Bare `issue://` / `pr://` (and repository-qualified variants) browse live lists with `?state=`, `?limit=`, `?author=`, and `?label=`. PR diffs use `pr://<N>/diff`, `/diff/<i>`, and `/diff/all`. Every repository-qualified form also accepts a GitHub Enterprise host prefix (`pr://ghe.example.com/<owner>/<repo>/<N>`), and a host with no dot (`pr://ghe/<owner>/<repo>/<N>`) is recognized in the numbered form. Short forms resolve the host from the session checkout, so an enterprise repo needs no prefix.
- `mr://` lists live GitLab merge requests for the current project (`mr://<host>/<group…>/<project>` for another project) with `?state=`, `?limit=`, `?author=`, `?reviewer=`, `?label=`, and `?source_branch=`. `mr://<iid>` (or `mr://<host>/<group…>/<project>/<iid>`) returns a cached MR overview with approvals, head pipeline, and discussions (`?comments=0`, `?unresolved=1`). `mr://<iid>/diff` (and host/project-qualified variants) lists changed files via `glab`; `/diff/<i>` returns one file and `/diff/all` the full diff. Rows share the `issue://`/`pr://` SQLite cache. When a `GITLAB_TOKEN`-style env token is set, only gitlab.com, `GITLAB_HOST`/`GITLAB_URI`/`GITLAB_URL`/`GL_HOST`, hosts in glab's config, or the checkout's own GitLab host are contacted.
- Unpinned PR and MR diff reads check the forge's revision before reusing a cached patch. A numeric slice such as `/diff/2` selects the second file in the diff resolved by that read; only GitHub PR links with `?at=<generation>` select a retained snapshot.
- `memory://` accepts two grammars. `memory://root[/path]` reads file-backed memory artifacts under the project memory root (`memory://root` resolves to the compact startup summary `memory_summary.md`; deeper paths address files such as `MEMORY.md` and `skills/<name>/SKILL.md`, and `memory://root/...` supports glob patterns for `glob`). `memory://<memory-id>` looks up a live Mnemopi memory row by id — working or episodic — and returns the full stored content (not the clipped recall preview) behind a YAML frontmatter header carrying `id`, `bank`, `store`, `memory_type`, `source`, `timestamp`/`created_at`, `importance`, `veracity`, `session_id`, and `metadata`. The id grammar resolves against the calling session: it needs that session on `memory.backend = mnemopi` and searches only its own scoped banks, so a row held by another live session is not reachable; with `hindsight` it returns a corrective pointer (hindsight memories are not addressable), and unknown ids error with a pointer to `recall` for the available ids. This is the read counterpart to `memory_edit update`: read the full row before overwriting a truncated preview.
- Spill `N` (truncated tool output, shaped or spotlight originals, shake placeholders, minimized-bash raw output, async job output) is the ordinary file `<N>.log` at the session's `local://` root, read as `local://N.log`; the usual selectors apply (`local://N.log:1-30`, `local://N.log:raw:1-3000`). `local://` locates the backing file and reads it through the filesystem pipeline: reads stream at any size, and unbounded `:raw` follows the located-file raw cap below. Protocol-level whole-resource resolution by other consumers (`LOCAL_TEXT_RESOURCE_MAX_BYTES` in `packages/coding-agent/src/internal-urls/local-protocol.ts`) is capped at 1 MiB; a larger file returns a notice pointing at filesystem path handling or a line selector. Path consumers (search/grep, the bash URL filesystem) use `locate` and work on files of any size.

### Web URLs

- `parseReadUrlTarget()` accepts `http://`, `https://`, or `www.` targets.
- Plain URL reads call `executeReadUrl()` in `packages/coding-agent/src/tools/fetch.ts`.
- `:raw` returns the response body without a transport header or whitespace normalization; URL, Content-Type, Method, and notes remain in structured details. Plain URL reads prefer rendered/reader-friendly output and keep the transport header below.
- `:N`, `:A-B`, `:A+C`, and comma-separated multi-ranges do not refetch when cached output is usable. They page over cached output from the prior or current URL render.
- URL render pipeline in `renderUrl()`:
   1. normalize scheme (`https://` added for bare `www.`)
   2. the native reader tries its site handlers for known sites (`crates/web/src/sites/`) unless raw
   3. fetch with `loadPage()`, which names the bot protection when the response is its challenge or block page and then never reports it `ok`, so an alternate fetched through `loadPage()` treats it as a failed fetch: on any status Cloudflare's `cf-mitigated: challenge` header or a `js_challenge` `<input>` outside comments and raw-text elements on a page of at most 64 KiB (an interstitial), and on an error status also `_cf_chl_opt` (Cloudflare), `captcha-delivery.com` (DataDome), `px-captcha` (PerimeterX) or "blocked by network security". A 2xx challenge page is not rendered: the URL goes to the remote readers (Parallel, Firecrawl, Jina) only, skipping the alternates, content negotiation, local renderers, `llms.txt` and raw-HTML fallbacks, and if none returns more than a JavaScript gate or a short block page the read ends with `method: "blocked"` and a note naming the protection and status and pointing to the `browser` tool, which runs the challenge script. A walled error status stays `method: "failed"`, with the protection named in its notes
   4. if content is image/PDF/DOCX/etc., try binary fetch + markit/image handling
   5. handle JSON directly, feeds via feed parser, plain text directly
   6. for HTML and non-raw mode, try declared markdown alternates, content negotiation, HTML-to-text renderers, extracted linked documents, then `llms.txt`; advertised site/comment feeds do not replace the requested HTML article
   7. fall back to raw body text/html
- The native HTML renderer's front matter keeps the title, canonical, base, `description`, `author` and `article:published_time`/`article:modified_time` lines. `pruneFrontMatter()` folds every other `<meta>` line into one `meta_omitted` line naming the tags (25 at most, then `+N more`) and pointing to `:raw` for their values; it runs on the returned copy only, after the reader and fallback checks have judged the whole rendering.
- Non-raw whole-URL output is wrapped with a small header; line selectors address body lines, not these header rows. Raw URL artifacts and search materialization use the same unwrapped body coordinates:

```text
URL: ...
Content-Type: ...
Method: ...
Notes: ...

---
```

- X URLs (`x.com`, `twitter.com`, and their `www.`/`mobile.` hosts) never reach `loadPage()`; X blocks scraping. The native reader's `twitter` site handler (`crates/web/src/sites/twitter.rs`) classifies the URL and has Grok's `x_search` tool read it with the fixed call plan and output format in `crates/web/src/sites/x-read.md`:
   - post (`/<handle>/status/<id>`, `/i/web/status/<id>`, trailing `/photo/N` etc.) → `x_thread_fetch`: the post, parent thread, quoted post, replies, metrics, and media URLs;
   - profile (`/<handle>`, `/with_replies`, `/media`) → `x_user_search` plus a `from:<handle>` `x_keyword_search` (Latest, 10 posts), with `allowed_x_handles` pinned to the handle;
   - search (`/search?q=`; `f=live` → Latest, `f=media` → `filter:media`, `f=user` → `x_user_search`) and hashtag (`/hashtag/<tag>`) → `x_keyword_search`.
   - The handler makes one xAI Responses request with the `x_search` tool (`allowed_x_handles` pinned to the profile handle), `max_turns: 2`, and low reasoning effort; settings `x.model` (default `grok-4.5`) and `x.baseUrl` (default `https://api.x.ai/v1`) with the `x` credential select the model and endpoint, so the call bills the xAI account per post and profile fetched. The answer is the model's rendering of the tool output, which the API does not expose raw; the `Notes:` header names the model and fetch counts, and the method is `x-search`. Without the `x` credential, on app routes and other X pages (home, explore, followers, lists), or when the request fails, the handler declines and the URL falls through to the ordinary page fetch, which X blocks.
- `method` records the winning path (`json`, `feed`, `text`, `alternate-markdown`, `content-negotiation`, `image`, `markit`, `llms.txt`, `raw`, `raw-html`, `blocked`, etc.).
- Without a Jina key, the Jina reader (`r.jina.ai`) runs only while `providers.webKeyless` is on; Parallel and Firecrawl readers always require their credentials.
- A Jina rendering whose header warns `Target URL returned error`, or a Firecrawl scrape whose `metadata.statusCode` is 400 or more, is rejected like an empty one: the reader's own fetch got the target's error or block page. A Parallel, Firecrawl or Jina rendering of at most 2 KB carrying block-page or JavaScript-gate wording ("blocked by network security", "verify you are human", "are you a robot", "access to this page has been denied", "enable javascript", "javascript required") is skipped the same way, so later readers still run.
- URL reads may return an inline image block when the fetched resource is a supported image and survives resizing.
- A version-qualified PyPI project URL reads that exact release's metadata and description; only an unversioned project URL selects the latest release.
- GitHub tree/blob URLs resolve their ref/path boundary against repository heads and tags, including slash-containing names. Ambiguous references are explicit; a failed directory request is not a successful empty tree.
- JSON and explicit raw URL artifacts retain all downloaded content rather than an earlier 500000-character renderer prefix. Downloads remain bounded at 50 MiB; when that underlying limit truncates a response, both the preview and artifact identify it as incomplete. Raw tail selectors address physical source lines and do not bypass inline byte limits.
- PDF extraction consumes the original successful HTTP response body. Concurrent reads share extraction, and successful PDF text is retained as a bounded session snapshot for subsequent ranges and searches. HTTP, invalid-PDF and extraction failures remain explicit errors rather than short documents with misleading line counts.

## Side Effects

- Filesystem
   - Buffers local files up to 4 MiB once; streams larger text files. SQLite reads may initialize WAL sidecars without permitting SQL writes.
   - Reads tar/tgz archives fully into memory before indexing (256 MiB cap); ZIP archives are indexed via ranged central-directory reads.
   - May read URL-cache spill files (`<id>.log`) from the session's `local://` root.
   - Writes URL output artifacts when URL output is truncated or when line-range pagination needs a persisted cache body.
- Network
   - URL mode performs HTTP fetches, binary refetches, and alternate-endpoint probes.
- Subprocesses / native bindings
   - Uses Bun SQLite for `.db`/`.sqlite*`.
   - Reads archives through the unified `@oh-my-pi/pi-utils/ar` registry; ZIP is framed in `packages/utils/src/ar/zip.ts` over the `node:zlib` DEFLATE codec.
   - URL rendering tries the native reader's site handlers (`crates/web/src/sites/`) before fetching and can delegate into HTML-to-text backends from `packages/coding-agent/src/tools/fetch.ts`.
   - Video invokes `ffmpeg`/`ffprobe`; PDF page screenshots use headless Chromium; executable analysis views may create/open a database in the active disassembler backend (IDA, Ghidra, or Binary Ninja) and request rendered views.
- Session state
   - Records local text snapshots and seen lines in the session's native `EditStore` for later stale-anchor recovery.
   - Passes session `cwd`, `settings`, and `localProtocolOptions` into the process-global `InternalUrlRouter.instance().resolve()` for internal URLs.
   - Uses `session.allocateOutputArtifact()` for cached/truncated URL output.
- Background work / cancellation
   - Only the deterministic disk reads are non-abortable: plain-file line/range reads (`streamLinesFromFile`, multi-range) and directory listings (`#readDirectory`) are called with `undefined` instead of the `AbortSignal`, so an interrupt mid-read can't surface a misleading "Operation aborted" on a read that would have finished instantly. Every other branch keeps the signal and its helpers call `throwIfAborted(signal)` to stop promptly: URL/internal-URL reads (network), archive, sqlite, document conversion, image decode, structural summary, conflict scan, and the suffix-glob path resolution.

## Limits & Caps

- Shared text truncation defaults from `packages/coding-agent/src/tools/streaming-output.ts`:
   - `DEFAULT_MAX_LINES = 3000`
   - `DEFAULT_MAX_BYTES = 50 * 1024`
- Local text open-ended default line limit: `read.defaultLimit` (default `300`), clamped to `[1, DEFAULT_MAX_LINES]`.
- Explicit numeric selectors return exactly the requested lines; only an unranged read may surface an enclosing block's boundary lines.
- File streaming chunk size: `8 * 1024` bytes (`READ_CHUNK_SIZE`).
- Local streamed byte budget for line reads: `max(DEFAULT_MAX_BYTES, maxLinesToCollect * 512)`. Numbered reads charge a line cut to `tools.outputMaxColumns` the UTF-8 bytes of its cut display, not its source size; `:raw` reads and a cap of `0` charge source bytes. Past the 4 MiB buffering cap a line longer than `3 * outputMaxColumns + 6` bytes (always cut) is kept only as the head its display needs, however much page budget remains, and such a window never builds the whole-file hashline snapshot or registers a conflict block from those heads. A multi-range read whose budget stops a range early appends `[Range A-B stopped before line N at the … read budget. Use :N-B to continue]`.
- Structural summaries only run when file size `<= 2 MiB` and line count `<= 20_000`.
- Profile summaries run only for whole-file reads of recognized reports at most `32 MiB`; line selectors and `:raw` read the file.
- Image input max: `20 MiB`.
- Directory tree caps for local directories: depth `2`, per-directory children `12`.
- Archive directory default list cap: `500` entries; archive members cap at `64 MiB`. Whole-buffer archive reads cap at `256 MiB`; plain TARs are ranged, and large gzip/zstd TARs use bounded decompression passes.
- SQLite:
   - default row query limit `20`
   - schema sample limit `5`
   - max query limit `500`
   - raw `?q=` row cap `1000` (`MAX_RAW_QUERY_ROWS`)
   - table list cap `500`
   - render width `120`, column width `40`
   - busy timeout `3000` ms
- URL read result shown to the model is truncated to `300` lines and `50 KiB` in `executeReadUrl()`; full cached output can be attached as an artifact.
- Inline fetched URL images:
   - source bytes cap `20 MiB`
   - post-resize inline output cap `300 KiB`
- Unique suffix auto-resolution glob timeout: `5000` ms.
- The local read buffering cap is `4 MiB` (`SNAPSHOT_MAX_BYTES`); larger files use streamed windows instead of a whole-file buffer.
- An unbounded `:raw` read of a URL-located file (any file-backed scheme except `unbounded` ones such as `skill://`) is refused above `50 KiB` (`MAX_URL_RAW_INLINE_BYTES`) with a notice naming bounded ranges (`<url>:raw:1-3000`, `<url>:1-3000`) and the backing file path.
- The 50 KiB raw inline guard prevents an unbounded spill read from flooding the model response; it is separate from the 4 MiB local buffering cap.
- A numbered page of an immutable URL-located file (for example `skill://`) over `50 KiB` appends the same backing-file notice; writable schemes (`local://`, `vault://`) never get it, so a write-back cannot persist it. Line-page reads of any `local://` file (spills included) get the full page budget and skip the artifact spill (`SchemeSpec.unspilledPages` on the local handler), since selectors re-read the file; every other URL read spills over `tools.artifactSpillThreshold` like a plain file.

## Errors

- Validation and operational failures surface as `ToolError`.
- Selector errors include:
   - `Line selector 0 is invalid; lines are 1-indexed. Use :1.`
   - invalid `A+B` / `A-B` shapes
   - `Cannot combine query extraction with line selectors` for `agent://.../path:50`
   - multi-ranges on directory/archive-directory listings
- `conflict://*` reads are rejected; unknown/stale conflict ids require re-reading `<path>:conflicts`.
- Missing local/archive/sqlite paths first attempt unique suffix resolution; if no unique match or guarded recovery exists they error. Explicit semicolon lists fan out after literal/archive/SQLite precedence, including when the combined filename is too long; each member keeps its selectors and errors. A single overlong filename retains its filesystem error. Permission and I/O errors do not trigger missing-path recovery.
- Targets that are neither regular files nor directories (character or block device, FIFO, socket) throw a `ToolError` naming the file kind; SQLite detection skips them rather than sniffing their header.
- Out-of-bounds line reads do not throw. They return explanatory text with a suggestion such as `Use :1 ...` or `Use :<last line> ...`.
- Probable binary local files return a notice unless `:raw` was requested; executables and disassembler databases return metadata instead (see [Executables and disassembler databases](#executables-and-disassembler-databases)).
- Binary archive entries return a text notice without throwing, unless a JSON selector is attached (JSON selectors on directory, PDF, or binary archive entries throw a `ToolError`).
- Document conversion failure returns a text notice.
- Image oversize/unsupported/invalid cases throw.
- SQLite parser rejects unsupported parameter combinations early; DB/runtime errors are caught and rethrown as `ToolError(message)`.
- URL fetch failure does not throw when HTTP fetch succeeds but `response.ok === false`; it returns a failed URL read with `method: "failed"` and explanatory notes.
- Large unbounded raw reads of URL-located files return that notice rather than loading the file into memory.

## Notes

- Hashline anchors are suppressed for raw reads and immutable internal resources because there is no editable backing target for later `edit` consumption.
- `splitPathAndSel()` intentionally treats unknown trailing `:...` as part of the path so `archive.zip:inner/file` and `db.sqlite:table:key` still work.
- `resolveReadPath()` contains macOS-specific filename fallbacks for screenshot timestamps, NFD Unicode normalization, and curly apostrophes.
- A bare `/` resolves to the session cwd, not the filesystem root.
- URL cache keys are session-scoped and normalized by requested URL + raw/rendered mode; both requested URL and final redirected URL are cached.
- URL line-range reads request `ensureArtifact: true, preferCached: true` so a later paginated read can reopen the same rendered body from artifact storage.
- Raw SQLite `q=` execution is not keyword-restricted beyond “no bound parameters”; `PRAGMA query_only = ON` prevents database writes.
- The file snapshot store is not a read acceleration cache. It exists to verify and recover hashline edits when the file changed after the read.
- From the third identical successful text result for the same path, a per-session loop-breaking hint advises narrowing the selector or proceeding with the edit; tracking resets when the output changes.
- Every call of a message starts at once. `execute()` first waits for the batch's earlier commands (effect `exec`, e.g. `bash`) and its earlier writes to the file it reads or to files they cannot name (`ctx.toolCall.earlierSettled`; a call's effect is by default its approval tier asked with its arguments), so it returns the file as they left it; an abort during the wait rejects the read. A single web URL (no `;`) does not wait.
