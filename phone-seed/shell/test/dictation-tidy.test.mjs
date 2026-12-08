// dictation.mjs tidy(): the final text's normalisation (Parakeet's British forms, spoken web addresses, phone numbers
// read digit by digit). Run: node shell/test/dictation-tidy.test.mjs   (no phone needed)
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "phone-dict-tidy-"));
process.env.HOME = home;
process.env.XDG_RUNTIME_DIR = home;
const { tidy } = await import("../dictation.mjs");
const cases = [
  ["Set the brightness to 40 per cent.", "Set the brightness to 40 percent."],
  ["Set an alarm for 6.45am tomorrow.", "Set an alarm for 6:45 AM tomorrow."],
  ["Set an alarm for 6.45 a.m. tomorrow.", "Set an alarm for 6:45 AM tomorrow."],
  ["My flight lands at 9.15, and I'll grab a taxi.", "My flight lands at 9:15, and I'll grab a taxi."],
  ["It costs 9.15 dollars", "It costs 9.15 dollars"],
  ["version 3.10 is out", "version 3.10 is out"],
  ["Meeting at 2 p.m. today", "Meeting at 2 PM today"],
  ["Open reddit dot com slash r slash linux.", "Open reddit.com/r/linux."],
  ["Go to news.ycombinator.com", "Go to news.ycombinator.com"],
  ["Call five oh three five zero one three two.", "Call 50350132."],
  ["One, two, three, four.", "One, two, three, four."],
  ["I have one or two ideas", "I have one or two ideas"],
  ["What's 15% of$84?", "What's 15% of $84?"],
];
for (const [a, b] of cases) assert.equal(tidy(a), b, a);
console.log(`ok   ${cases.length} tidy cases`);
