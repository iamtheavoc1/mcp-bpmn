import { chromium } from "playwright";
import path from "path";
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 2400, height: 1400 } });
await page.goto("file://" + path.resolve("demo-multi-pool.html"));
await page.waitForTimeout(3000);
await page.screenshot({ path: "shot.png" });
// Zoomed into the Sales reject area (the problem area)
await page.screenshot({ path: "shot-sales.png", clip: { x: 600, y: 350, width: 900, height: 500 } });
// Right margin
await page.screenshot({ path: "shot-right.png", clip: { x: 1600, y: 0, width: 800, height: 1400 } });
await browser.close();
