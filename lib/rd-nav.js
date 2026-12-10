#!/usr/bin/env node
// Renders the reaction-diffusion nav art (make nav-art): every nav word,
// plus the site name in the bold "nameFont" for the home link, through
// lib/reaction-diffusion.js with the settings in _data/rdNav.json, copying
// what the header uses into assets/rd/:
//   assets/rd/<word>.gif   the animation
//   assets/rd/<word>.svg   the plain text, in the animation's viewBox
//   assets/rd/<word>.json  its size and padding (read by _data/rdArt.js)
// The full frame sets stay in rd/nav/ (not tracked).
//
// "size" is the font size in simulation cells. The pattern's features are a
// fixed number of cells wide, so at nav size (about 22px) a smaller size
// makes them bigger: 90 keeps them visible, under about 60 they eat the word.
const { execFileSync } = require("node:child_process");
const { copyFileSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const { size, args, nameFont } = require("../_data/rdNav.json");
const nav = require("../_data/nav.json");
const site = require("../_data/site.json");
const slug = (s) => s.replace(/[^\w-]+/g, "-");

const words = [...nav.map(({ name }) => ({ name })), { name: site.name, font: nameFont }];

mkdirSync(path.join(root, "assets/rd"), { recursive: true });
for (const { name, font } of words) {
  const out = path.join(root, "rd/nav", slug(name));
  execFileSync(process.execPath, [
    path.join(__dirname, "reaction-diffusion.js"),
    "--text", name, "--size", String(size), "--gif", "--out", out,
    ...(font ? ["--font", font] : []), ...args.split(/\s+/),
  ], { stdio: "inherit", cwd: root });
  const dest = path.join(root, "assets/rd", slug(name));
  copyFileSync(path.join(out, "preview.gif"), `${dest}.gif`);
  copyFileSync(path.join(out, "text.svg"), `${dest}.svg`);
  const { width, height, size: cells, pad } = JSON.parse(readFileSync(path.join(out, "frames.json"), "utf8"));
  writeFileSync(`${dest}.json`, JSON.stringify({ width, height, size: cells, pad }) + "\n");
}
