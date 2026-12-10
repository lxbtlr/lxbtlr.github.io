// Reaction-diffusion nav art (made by lib/rd-candidates.js). For each nav
// word with files in assets/rd/, returns the plain-text SVG plus the box
// sizes the header needs, all in em of the link's font size:
//   w, h  the letters' box (what the link takes up in the layout)
//   pad   how far the animation's frame reaches past it on every side
// Words without files are left out, and the header keeps their bouffont art.
const { existsSync, readFileSync } = require("node:fs");
const nav = require("./nav.json");

module.exports = function () {
  const art = {};
  for (const { name } of nav) {
    const base = `assets/rd/${name.replace(/[^\w-]+/g, "-")}`;
    if (!existsSync(`${base}.svg`) || !existsSync(`${base}.json`)) continue;
    const { width, height, size, pad } = JSON.parse(readFileSync(`${base}.json`, "utf8"));
    const svg = readFileSync(`${base}.svg`, "utf8").trim()
      .replace(/ width="[^"]*" height="[^"]*"/, ' aria-hidden="true" focusable="false"');
    art[name] = {
      slug: base.slice("assets/rd/".length),
      svg,
      w: ((width - 2 * pad) / size).toFixed(4),
      h: ((height - 2 * pad) / size).toFixed(4),
      pad: (pad / size).toFixed(4),
    };
  }
  return art;
};
