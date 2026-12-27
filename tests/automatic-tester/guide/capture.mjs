/**
 * Takes the pictures of the user guide (public/guide), by doing on a local system what the people of the
 * example farm do, in the same order. How to run: README.md in this folder.
 *
 *   node guide/capture.mjs            all the stages, on a new farm that is removed at the end
 *   node guide/capture.mjs 3 5        stages 3 to 5 only, on the farm of the previous run
 */
import * as farm from './farm.mjs';
import { openBrowser } from './shoot.mjs';
import { STAGES } from './stages.mjs';

const [from, to] = process.argv.slice(2).map(Number);
const whole = !from;
if (whole || from === 1) await farm.removeFarm();
const browser = await openBrowser();
try {
  for (const [index, stage] of STAGES.entries()) {
    if (!whole && (index + 1 < from || index + 1 > (to || from))) continue;
    console.log(`stage ${index + 1}: ${stage.name}`);
    await stage(browser, farm);
  }
} catch (error) {
  await browser.failed();
  console.error(error.message.split('\n').slice(0, 12).join('\n'), error.stack.split('\n').filter((line) => line.includes('stages')).slice(0, 2).join('\n'));
  process.exitCode = 1;
} finally {
  await browser.close();
}
if (whole && !process.exitCode) await farm.removeFarm();
