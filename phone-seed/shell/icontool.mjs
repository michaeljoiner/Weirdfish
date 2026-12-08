// Command line for the icon styles (docs/ICONS.md): one render, and the contrast audit over every icon the shell shows.
import fs from "node:fs";
import path from "node:path";
import { render, STYLES, MIN_RATIO } from "./icontint.mjs";

//   node icontool.mjs render SRC OUT.png STYLE TONE TINT
//   node icontool.mjs audit [FILES...]   (no files: every icon the shell shows; prints ratio per style and tone, lists failures)
if (process.argv[2]) {
  const [, , cmd, ...rest] = process.argv;
  if (cmd === "render") {
    const [src, out, style, tone, tint] = rest;
    const { png, report } = await render(src, style, tone, tint);
    fs.writeFileSync(out, png);
    console.log(JSON.stringify(report));
  } else if (cmd === "audit") {
    let files = rest, bases = null;
    if (!files.length) {
      const ic = await import("./icons.mjs");
      const pl = await import("./iconplate.mjs");
      files = ic.allIconSources();
      bases = async (f) => (ic.isStockFile(f) ? f : (await pl.plated(f, "color")) || f);
    }
    const tint = process.env.TINT || "6ea8ff";
    const fails = [], rows = [];
    for (const f of files) {
      let base = f;
      try { if (bases) base = await bases(f); } catch {}
      const nm = /^icon\./.test(path.basename(f)) ? path.basename(path.dirname(f)) + "/" + path.basename(f) : path.basename(f);
      const row = { icon: nm };
      for (const style of STYLES) for (const tone of style === "dark" ? ["dark"] : ["light", "dark"]) {
        try {
          const { report } = await render(base, style, tone, tint);
          row.plate = report.plate;
          row[style + ":" + tone] = report.ratio;
          if (report.ratio < MIN_RATIO) fails.push(`${nm} ${style}:${tone} ${report.ratio}${report.plate ? "" : " (no plate)"}`);
        } catch (e) { row[style + ":" + tone] = "err"; fails.push(`${nm} ${style}:${tone} error`); }
      }
      rows.push(row);
    }
    for (const r of rows) console.log(JSON.stringify(r));
    console.log(`\n${rows.length} icons, ${rows.filter((r) => !r.plate).length} without a clear plate, ${fails.length} below ${MIN_RATIO}:1`);
    for (const x of fails) console.log("FAIL " + x);
  }
}
