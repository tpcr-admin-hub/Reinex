/**
 * Pictures of the user guide: opens a browser as one of the people of the example farm, and takes a
 * picture of a part of the screen with a numbered mark on each thing the guide's steps speak of.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');
export const PICTURES = path.join(REPO, 'public/guide');
const LIST = path.join(REPO, 'src/features/guide/pictures.json');

/** On Windows a file that the dev server is reading at that moment cannot be written: tries for two seconds. */
async function write(file, content) {
  for (let left = 10; ; left -= 1) {
    try {
      return fs.writeFileSync(file, content);
    } catch (error) {
      if (!left) throw error;
      await new Promise((resolve) => { setTimeout(resolve, 200); });
    }
  }
}
export const STATE = path.join(REPO, 'local/guide');
export const HOME = process.env.BASE_URL || 'http://localhost:5173';

const DESK = { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1.5 };
const PHONE = { viewport: { width: 390, height: 780 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };

export async function openBrowser() {
  const browser = await chromium.launch();
  const people = [];
  const painter = await (await browser.newContext()).newPage();

  /** One person's browser. Who they are signed in as is kept between runs, in local/guide. */
  async function person(name, { phone = false } = {}) {
    const stateFile = path.join(STATE, `${name}.json`);
    const context = await browser.newContext({
      ...(phone ? PHONE : DESK), locale: 'he-IL', timezoneId: 'Asia/Jerusalem', acceptDownloads: true,
      ...(fs.existsSync(stateFile) ? { storageState: stateFile } : {}),
    });
    // Nothing leaves this computer: a message to WhatsApp stops here.
    await context.route((url) => !/^(localhost|127\.0\.0\.1)$/.test(url.hostname), (route) => route.fulfill({ contentType: 'text/html', body: '' }));
    const page = await context.newPage();
    page.setDefaultTimeout(9000);
    people.push({ name, page });

    const settle = async () => {
      await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
      await page.waitForFunction(() => ![...document.querySelectorAll('.animate-spin')].some((element) => element.offsetParent), null, { timeout: 8000 }).catch(() => {});
      await page.waitForTimeout(350);
    };
    return {
      page,
      settle,
      go: async (route) => { await page.goto(`${HOME}/#${route}`); await settle(); },
      keep: () => context.storageState({ path: stateFile }),
      button: (text, options = {}) => page.getByRole('button', { name: text, ...options }).first(),
      dialog: () => page.locator('[role="dialog"],[role="alertdialog"]').last(),
      /** Brings a part of a long window to the middle of it. */
      middle: async (locator) => { await locator.first().evaluate((element) => element.scrollIntoView({ block: 'center' })); await page.waitForTimeout(250); },
      /** Chooses in a list of ours: opens it and presses the option. */
      choose: async (trigger, option) => {
        await trigger.click();
        await page.getByRole('option', { name: option }).first().click();
        await page.waitForTimeout(150);
      },
      /**
       * name: the file. area: what is in the picture (a locator, or null for the screen).
       * marks: what the steps speak of, in their order; null skips a number.
       * below: the numbers of small buttons are under them, when what is above them should be read.
       */
      picture: async (name, { area = null, marks = [], pad = 10, height = null, toasts = false, below = false } = {}) => {
        await settle();
        // What is still loading is not shown.
        await page.waitForFunction(() => ![...document.querySelectorAll('.animate-spin')].some((item) => item.getClientRects().length), null, { timeout: 15000 });
        if (!toasts) await page.addStyleTag({ content: '[data-sonner-toaster]{display:none!important}' }).catch(() => {});
        const boxes = [];
        for (const mark of marks) boxes.push(mark ? await mark.first().boundingBox() : null);
        const missing = boxes.findIndex((box, index) => marks[index] && !box);
        if (missing >= 0) throw new Error(`${name}: mark ${missing + 1} is not on the screen`);
        await page.evaluate(({ list, under }) => {
          const layer = document.createElement('div');
          layer.id = 'guide-marks';
          layer.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none';
          list.forEach((box, index) => {
            if (!box) return;
            const frame = document.createElement('div');
            frame.style.cssText = `position:absolute;left:${box.x - 3}px;top:${box.y - 3}px;width:${box.width + 6}px;height:${box.height + 6}px;border:2.5px solid #ea580c;border-radius:10px`;
            const number = document.createElement('div');
            number.textContent = String(index + 1);
            number.style.cssText = `position:absolute;left:${Math.max(2, box.width < 60 ? box.x + box.width / 2 - 12 : box.x - 14)}px;top:${Math.max(1, box.width >= 60 ? box.y - 14 : (under ? box.y + box.height + 5 : box.y - 28))}px;width:24px;height:24px;border-radius:50%;background:#ea580c;color:#fff;font:700 14px/24px Arial;text-align:center;box-shadow:0 0 0 2px #fff`;
            layer.append(frame, number);
          });
          document.body.append(layer);
        }, { list: boxes, under: below });
        const view = page.viewportSize();
        let clip = { x: 0, y: 0, width: view.width, height: view.height };
        if (area) {
          const box = await area.first().boundingBox();
          if (!box) throw new Error(`${name}: the area is not on the screen`);
          const x = Math.max(0, box.x - pad);
          const y = Math.max(0, box.y - pad - 6);
          clip = { x, y, width: Math.min(view.width, box.x + box.width + pad) - x, height: Math.min(view.height, box.y + box.height + pad) - y };
        }
        if (height) clip.height = Math.min(clip.height, height);
        const png = await page.screenshot({ clip });
        await page.evaluate(() => document.getElementById('guide-marks')?.remove());
        const webp = await painter.evaluate(async (data) => {
          const image = new Image();
          image.src = `data:image/png;base64,${data}`;
          await image.decode();
          const canvas = document.createElement('canvas');
          canvas.width = image.width;
          canvas.height = image.height;
          canvas.getContext('2d').drawImage(image, 0, 0);
          return canvas.toDataURL('image/webp', 0.82).split(',')[1];
        }, png.toString('base64'));
        await write(path.join(PICTURES, `${name}.webp`), Buffer.from(webp, 'base64'));
        // The size keeps the page from jumping while it loads; the marks tell the page which steps are numbered on the picture.
        const list = fs.existsSync(LIST) ? JSON.parse(fs.readFileSync(LIST, 'utf8')) : {};
        list[name] = { width: Math.round(clip.width), height: Math.round(clip.height), marks: marks.length };
        await write(LIST, `${JSON.stringify(Object.fromEntries(Object.entries(list).sort()), null, 2)}\n`);
        console.log('picture', name, Math.round(clip.width), Math.round(clip.height), `${Math.round(webp.length * 0.75 / 1024)}KB`);
      },
    };
  }

  const failed = async () => {
    for (const { name, page } of people) await page.screenshot({ path: path.join(STATE, `failed-${name}.png`) }).catch(() => {});
  };
  return { person, failed, close: () => browser.close() };
}
