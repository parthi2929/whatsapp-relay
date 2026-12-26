// Compare code only. Never traverse account data, local settings or dependencies.
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const source = fileURLToPath(new URL("../plugins/whatsapp-relay/", import.meta.url));
let installed = process.argv[2];
if (!installed) {
  if (!process.env.CODEX_HOME) throw new Error("Specify the installed plugin folder or set CODEX_HOME.");
  const cache = path.join(process.env.CODEX_HOME, "plugins", "cache", "personal", "whatsapp-relay");
  const versions = readdirSync(cache, { withFileTypes: true }).filter(entry => entry.isDirectory());
  if (versions.length !== 1) throw new Error("Specify the installed version folder as the first argument.");
  installed = path.join(cache, versions[0].name);
}

function scripts(root) {
  return readdirSync(path.join(root, "scripts"))
    .filter(name => name.endsWith(".mjs") && !name.endsWith(".test.mjs"))
    .map(name => "scripts/" + name);
}
function content(root, file) {
  try {
    return readFileSync(path.join(root, file), "utf8").replaceAll("\r\n", "\n");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}
const files = new Set([...scripts(source), ...scripts(installed), "skills/whatsapp-relay/SKILL.md"]);
for (const file of files) {
  if (content(source, file) !== content(installed, file)) {
    console.error("Installed copy differs from source in " + file);
    process.exitCode = 1;
  }
}
if (!process.exitCode) console.log(files.size + " relay runtime and skill files match the source.");
