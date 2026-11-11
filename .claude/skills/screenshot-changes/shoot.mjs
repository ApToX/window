#!/usr/bin/env node
// Saves a full-page PNG of the Window UI. Uses the repo's own @playwright/test + Chromium.
//   node .claude/skills/screenshot-changes/shoot.mjs --out shots/after-hashes.png --tab "Malicious hashes"
//   options: --url (default http://localhost:5173) --tab <label> --dark --width <px> --wait <ms>
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium } from '@playwright/test';

const { values } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://localhost:5173' },
    out: { type: 'string' },
    tab: { type: 'string' },
    dark: { type: 'boolean', default: false },
    width: { type: 'string', default: '1440' },
    wait: { type: 'string', default: '1000' },
  },
});
if (!values.out) throw new Error('--out <file.png> is required');

const out = resolve(values.out);
mkdirSync(dirname(out), { recursive: true });

const browser = await chromium.launch();
try {
  const page = await browser.newPage({
    viewport: { width: Number(values.width), height: 900 },
    colorScheme: values.dark ? 'dark' : 'light',
  });
  await page.goto(values.url, { waitUntil: 'networkidle' });
  if (values.tab) await page.getByRole('tab', { name: values.tab }).click();
  await page.waitForTimeout(Number(values.wait)); // let queries settle and animations finish
  await page.screenshot({ path: out, fullPage: true });
  console.log(out);
} finally {
  await browser.close();
}
