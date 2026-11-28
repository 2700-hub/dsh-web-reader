import { chromium } from 'playwright-core';

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const browser = await chromium.launch({ executablePath: EDGE, headless: false });
const page = await (await browser.newContext()).newPage();
await page.goto('about:blank');
await page.waitForTimeout(1500);
const info = await page.evaluate(() => new Promise((resolve) => {
  const done = () => resolve({
    ua: navigator.userAgent,
    voices: window.speechSynthesis.getVoices().map((v) => ({
      name: v.name, lang: v.lang, local: v.localService, def: v.default,
    })),
  });
  if (window.speechSynthesis.getVoices().length) { done(); return; }
  window.speechSynthesis.onvoiceschanged = done;
  setTimeout(done, 2500);
}));
console.log(JSON.stringify(info, null, 2));
await browser.close();
