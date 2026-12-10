#!/usr/bin/env node
// Renders every reaction-diffusion candidate in _data/rdCandidates.json for
// every nav word, and copies what the header uses into assets/rd/:
//   assets/rd/<word>.svg        the plain text, in the animation's viewBox
//   assets/rd/<word>.json       its size and padding (read by _data/rdArt.js)
//   assets/rd/<id>/<word>.gif   the animation, one per candidate
// The full frame sets stay in rd/candidates/ (not tracked).
//
//   node lib/rd-candidates.js [SIZE]     (default SIZE 90)
// SIZE is the font size in simulation cells. The pattern's features are a
// fixed number of cells wide, so at nav size (about 22px) a smaller SIZE
// makes them bigger: 90 keeps them visible, under about 60 they eat the word.
const { execFileSync } = require("node:child_process");
const { copyFileSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const candidates = require("../_data/rdCandidates.json");
const nav = require("../_data/nav.json");
const size = process.argv[2] ?? "90";
const slug = (s) => s.replace(/[^\w-]+/g, "-");

for (const c of candidates) {
  mkdirSync(path.join(root, "assets/rd", c.id), { recursive: true });
  for (const { name } of nav) {
    const out = path.join(root, "rd/candidates", c.id, slug(name));
    execFileSync(process.execPath, [
      path.join(__dirname, "reaction-diffusion.js"),
      "--text", name, "--size", size, "--gif", "--out", out, ...c.args.split(/\s+/),
    ], { stdio: "inherit", cwd: root });
    copyFileSync(path.join(out, "preview.gif"), path.join(root, "assets/rd", c.id, `${slug(name)}.gif`));
    // The text and its metrics depend only on the word and SIZE, so the
    // last candidate's copy is as good as any.
    copyFileSync(path.join(out, "text.svg"), path.join(root, "assets/rd", `${slug(name)}.svg`));
    const { width, height, size: cells, pad } = JSON.parse(readFileSync(path.join(out, "frames.json"), "utf8"));
    writeFileSync(path.join(root, "assets/rd", `${slug(name)}.json`), JSON.stringify({ width, height, size: cells, pad }) + "\n");
  }
}
