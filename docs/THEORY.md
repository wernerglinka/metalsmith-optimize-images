# Theory of Operation

This document explains how `metalsmith-optimize-images` works and why it is
built the way it is. The README covers usage (including a detailed cache
walkthrough); this covers the design and its invariants.

## Problem

Shipping one large `<img>` per photo wastes bandwidth: browsers download more
pixels and older byte-heavy formats than they need. The modern answer is a
`<picture>` element offering several widths in several formats (AVIF, WebP,
with a JPEG/PNG fallback) so the browser picks the smallest file it supports at
the right size. Producing all those variants by hand is impractical, and doing
it with Sharp on every build is slow — a site with 20 images × 5 widths × 3
formats is 300 files and tens of seconds of work. The plugin automates variant
generation and rewrites the HTML, while a persistent cache keeps repeat builds
(especially clean CI checkouts) from paying the Sharp cost again.

## Pipeline

The plugin is orchestrated by `src/index.js` and decomposed into processors and
utilities:

1. **Config** (`utils/config.js`) deep-merges user options over defaults so
   nested `formatOptions`/`placeholder` can be partially overridden.
2. **HTML processing** (`processors/htmlProcessor.js`) parses each matched HTML
   file with Cheerio, finds `<img>` elements matching `imgSelector`, and for
   each one drives image generation and replaces the tag with a `<picture>` (or
   a progressive-loading wrapper).
3. **Image processing** (`processors/imageProcessor.js`) runs Sharp to produce
   each width×format variant, honoring `skipLarger`, per-format compression
   options, and the cache.
4. **Background images**: after HTML-referenced images are done, images that
   were never referenced are processed for CSS `image-set()` use (1x/2x,
   hashless filenames). Discovery scans `imageFolder` under the Metalsmith
   source directory, then the files object — never the build directory.
5. **Progressive loading** (`processors/progressiveProcessor.js`) optionally
   emits a low-quality placeholder plus injected client JS/CSS that swaps in the
   full image on intersection.

Two levels of batching (HTML files, then images within a file) are bounded by
`concurrency`: batches run one after another, so at most `concurrency` HTML
files are open and at most `concurrency` images per open file are in Sharp.
The worst case is therefore `concurrency` squared images at once. Until
December 2026 all batches were started together, which bounded nothing.

## Key decisions

- **Content hashing for HTML images, deterministic names for backgrounds.**
  HTML variant filenames include a content hash, SHA-256 truncated to eight hex characters, (`hero-640w-a1b2c3d4.webp`)
  so a changed source yields a new filename and the cache misses naturally.
  Background images intentionally omit the hash for easier CSS authoring, which
  means their cache cannot auto-detect content changes — a documented trade-off
  (delete the cache dir to force regeneration).
- **The persistent cache moves the plugin earlier in the pipeline.** With the
  cache on, variants are written into a committed source-tree directory and the
  plugin runs *before* the static-files copy (which then ships the cache dir).
  With the cache off, it runs *after* assets are copied because it needs images
  in the files object. This positional difference is the main integration
  subtlety and is spelled out in the README.
- **Image resolution is a fixed four-step lookup** (`utils/resolve.js`): the
  Metalsmith files object, then the Metalsmith source directory on disk, then
  the legacy `sourcePrefix` mapping, then the build directory. The source-
  directory step is what makes `metalsmith.statik()` sites work — their images
  are copied outside the file tree at build finalization, so at plugin time
  they exist only under `metalsmith.source()`. Checking source() *before* the
  build directory keeps builds deterministic: leftovers from a previous build
  can never change the outcome. When any lookups fail, the plugin warns on
  stdout with the missed paths rather than only logging at debug level.
- **`sourcePrefix` bridges disk and build paths (legacy layouts).** When assets
  live next to, not inside, the source directory (e.g. `lib/assets` with
  `metalsmith-static-files`), the plugin derives a prefix from the cache path to
  read them from disk and map HTML references correctly. Layouts whose images
  live under `metalsmith.source()` never need it — the source-directory lookup
  covers them.
- **Skip what doesn't benefit.** SVGs (vector), external/data URLs, and elements
  opting out via `data-no-responsive` are left untouched.

## Invariants and failure modes

- **Output never depends on the previous build.** A clean build and a build
  over a populated destination must emit identical markup and variants. This
  is why image resolution consults the source directory before the build
  directory, and why background-image discovery never scans the destination.
- **No recursive reprocessing.** Generated responsive variants must never be
  treated as source images; background-image discovery filters them out, so
  filenames like `image-320w-640w.jpg` cannot occur.
- **AVIF stays `.avif`.** Sharp's AVIF output is normalized to the `.avif`
  extension rather than `.heif`.
- **Cache read before Sharp.** If an expected variant file already exists it is
  read from disk; Sharp runs only for genuinely missing/changed variants.
- **Fail soft per image, loud per build.** An image that cannot be resolved
  or that Sharp cannot process keeps its original `<img>` tag and the build
  continues; the page is valid, only not optimized. Both cases are collected
  and reported once with `console.warn`, naming the images, because a debug
  line alone hid whole builds that optimized nothing. Configuration errors and
  anything outside per-image processing (an `outputDir` escaping the build,
  a write failure) reach the plugin callback and fail the build.
- **The progressive loader never guesses a URL.** The build writes the
  generated AVIF and WebP files into `data-source-avif` and
  `data-source-webp` on each image, and the client script chooses among
  those. It used to rewrite the file extension of `data-source`, which
  requested files that did not exist whenever those formats were not built.
- **Options are deep-merged into fresh objects**, never mutating the caller's
  options.

## Testing philosophy

Tests use **real Metalsmith instances and real Sharp/filesystem operations**
rather than mocks, so they exercise actual image generation and catch
integration breaks. Because real image processing is slow, the test timeout is
raised (60s) relative to the ecosystem default. Unit tests cover the pure
utilities (hashing, path tokens, config merge); integration tests run full
builds against fixtures.
