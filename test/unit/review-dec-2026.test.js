/**
 * Regression tests for the December 2026 review: the progressive loader only
 * uses files the build produced, failed images are reported, and
 * `concurrency` bounds how many HTML files are processed at once.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as cheerio from 'cheerio';
import Metalsmith from 'metalsmith';
import sharp from 'sharp';
import optimizeImages from '../../src/index.js';
import { createProgressiveWrapper, progressiveImageLoader } from '../../src/processors/progressiveProcessor.js';

/**
 * Create a real Metalsmith instance on an empty temporary project.
 * @returns {import('metalsmith')} Metalsmith instance
 */
function tempMetalsmith() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'optimize-images-'));
  fs.mkdirSync(path.join(dir, 'src'));
  return Metalsmith(dir);
}

/**
 * Run a plugin function to completion.
 * @param {Function} plugin - Metalsmith plugin
 * @param {Object} files - Files object
 * @param {import('metalsmith')} metalsmith - Metalsmith instance
 * @returns {Promise<void>}
 */
function runPlugin(plugin, files, metalsmith) {
  return new Promise((resolve, reject) => {
    plugin(files, metalsmith, (err) => (err ? reject(err) : resolve()));
  });
}

describe('progressive loader sources', () => {
  const placeholder = { path: 'p.jpg', originalWidth: 640, originalHeight: 480 };
  const jpeg = [
    { path: 'a-320w-h.jpeg', width: 320, height: 240, format: 'jpeg' },
    { path: 'a-640w-h.jpeg', width: 640, height: 480, format: 'jpeg' }
  ];

  it('names no modern-format file when none was generated', () => {
    const $ = cheerio.load('<img src="a.jpg" alt="">');
    const $highRes = createProgressiveWrapper($, $('img'), jpeg, placeholder, {}).find('.high-res');

    assert.equal($highRes.attr('data-source'), '/a-640w-h.jpeg');
    assert.equal($highRes.attr('data-source-avif'), undefined);
    assert.equal($highRes.attr('data-source-webp'), undefined);
  });

  it('names the generated AVIF and WebP files of the same width', () => {
    const variants = [
      ...jpeg,
      { path: 'a-640w-h.webp', width: 640, height: 480, format: 'webp' },
      { path: 'a-320w-h.avif', width: 320, height: 240, format: 'avif' },
      { path: 'a-640w-h.avif', width: 640, height: 480, format: 'avif' }
    ];
    const $ = cheerio.load('<img src="a.jpg" alt="">');
    const $highRes = createProgressiveWrapper($, $('img'), variants, placeholder, {}).find('.high-res');

    assert.equal($highRes.attr('data-source-avif'), '/a-640w-h.avif');
    assert.equal($highRes.attr('data-source-webp'), '/a-640w-h.webp');
  });

  it('does not derive image URLs by rewriting the file extension', () => {
    assert.ok(!/replace\(/.test(progressiveImageLoader), 'the loader must not guess URLs');
    assert.ok(progressiveImageLoader.includes('sourceAvif') && progressiveImageLoader.includes('sourceWebp'));
  });
});

describe('failed images', () => {
  it('leaves the markup alone and reports the image on stderr', async (t) => {
    const warnings = [];
    t.mock.method(console, 'warn', (message) => warnings.push(String(message)));

    const files = {
      'index.html': { contents: Buffer.from('<html><body><img src="/images/broken.jpg" alt="x"></body></html>') },
      'images/broken.jpg': { contents: Buffer.from('this is not an image') }
    };

    await runPlugin(optimizeImages({ processUnusedImages: false }), files, tempMetalsmith());

    assert.ok(files['index.html'].contents.toString().includes('<img src="/images/broken.jpg" alt="x">'));
    assert.ok(
      warnings.some((w) => w.includes('could not be processed') && w.includes('images/broken.jpg')),
      warnings.join('\n')
    );
  });
});

describe('concurrency', () => {
  it('never has more than `concurrency` HTML files in flight', async () => {
    const image = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#888' } })
      .png()
      .toBuffer();

    const files = { 'images/a.png': { contents: image } };
    let open = 0;
    let peak = 0;

    // Each page's contents Buffer reports when the plugin reads it and when the
    // plugin replaces it, which brackets the time that page is being processed.
    for (let i = 0; i < 6; i++) {
      const name = `page-${i}.html`;
      const html = Buffer.from(`<html><body><img src="/images/a.png" alt="${i}"></body></html>`);
      let current = html;
      files[name] = {};
      Object.defineProperty(files[name], 'contents', {
        enumerable: true,
        get() {
          return current;
        },
        set(value) {
          current = value;
          open--;
        }
      });
      const read = html.toString.bind(html);
      html.toString = (...args) => {
        open++;
        peak = Math.max(peak, open);
        return read(...args);
      };
    }

    await runPlugin(
      optimizeImages({ concurrency: 2, widths: [4], formats: ['original'], processUnusedImages: false }),
      files,
      tempMetalsmith()
    );

    assert.ok(peak >= 1, 'pages were processed');
    assert.ok(peak <= 2, `at most 2 pages in flight, saw ${peak}`);
    assert.ok(files['page-5.html'].contents.toString().includes('<picture>'));
  });
});
