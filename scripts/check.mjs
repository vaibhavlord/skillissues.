// The site has no bundler, so whatever is in web/ must load in a browser as it is.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";

const web = new URL("../web/", import.meta.url);
const files = (await readdir(web)).filter((name) => /\.(?:js|html|css)$/.test(name));
const offlineWorker = await readFile(new URL("offline-worker.js", web), "utf8");
const problems = [];

for (const name of files) {
  const source = await readFile(new URL(name, web), "utf8");
  if (/^(?:<{7}|={7}|>{7})(?: |$)/m.test(source)) problems.push(`${name}: unresolved merge conflict`);
  if (name !== "offline-worker.js" && !offlineWorker.includes(`"./${name}"`)) {
    problems.push(`${name}: missing from appAssets in offline-worker.js`);
  }
  if (!name.endsWith(".js")) continue;

  const { status, stderr } = spawnSync(process.execPath, ["--input-type=module", "--check", "-"], { input: source, encoding: "utf8" });
  if (status !== 0) problems.push(`${name}: ${stderr.trim().split("\n").slice(0, 5).join("\n  ")}`);

  for (const [, specifier] of source.matchAll(/^(?:import|export)\s+(?:[\w$\s{},*]+\sfrom\s+)?["']([^"']+)["']/gm)) {
    if (!/^\.{0,2}\//.test(specifier)) problems.push(`${name}: a browser cannot resolve "${specifier}" without a bundler`);
    else if (!existsSync(new URL(specifier, web))) problems.push(`${name}: ${specifier} does not exist`);
  }
}

if (problems.length) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(`Checked ${files.length} files in web/.`);
