// Copies the jobrun CLI and its agent skill into the extension (vscode:prepublish), so the extension works
// without a separate install and can run `jobrun setup` for the terminal and the agents.
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const out = path.join(__dirname, '..', 'bundle');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(path.join(out, 'skills', 'jobrun'), { recursive: true });
fs.copyFileSync(path.join(root, 'jobrun.py'), path.join(out, 'jobrun.py'));
fs.copyFileSync(path.join(root, 'skills', 'jobrun', 'SKILL.md'), path.join(out, 'skills', 'jobrun', 'SKILL.md'));
fs.chmodSync(path.join(out, 'jobrun.py'), 0o755);
// `jobrun` for VS Code's terminals (the extension appends bundle/bin to their PATH)
fs.mkdirSync(path.join(out, 'bin'));
fs.writeFileSync(path.join(out, 'bin', 'jobrun'), '#!/bin/sh\nexec python3 "$(dirname "$0")/../jobrun.py" "$@"\n', { mode: 0o755 });
console.log(`bundled jobrun.py, bin/jobrun and skills/jobrun into ${out}`);

// The extension's details page in VS Code shows README.md of the extension: the repository's README, adapted. The
// page opens only http(s) links, so links to files of the repository point to GitHub; its own header shows the
// name and icon, so the title goes; settings get their full ids, as the Settings editor finds them.
const REPO = 'https://github.com/KreitnerL/jobboard';
const local = link => !/^([a-z]+:|#)/i.test(link);
let readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8')
  .replace(/^# .*\n+/, '')
  .replace(/(src=")([^"]+)(")/g, (m, a, link, b) => local(link) ? `${a}${REPO}/raw/main/${link}${b}` : m)
  .replace(/(\]\()([^)\s]+)(\))/g, (m, a, link, b) => local(link) ? `${a}${REPO}/blob/main/${link}${b}` : m);
// the VS Code settings table: `finishedDays` -> `jobboard.finishedDays`
readme = readme.replace(/(\| Setting \| Default \|[^\n]*\n\|[^\n]*\n)((?:\|[^\n]*\n)+)/, (m, head, rows) =>
  head + rows.replace(/^\| ([^|]+)\|/gm, (row, cell) => `| ${cell.replace(/`(\w+)`/g, '`jobboard.$1`')}|`));
readme = readme.replace(/\n## Install \/ Update\n/, `
> **Installed the extension on its own?** It brings its own \`jobrun\`, ready in VS Code's terminals. Click **Set Up
> Terminal and Agents** in the empty Jobs view (or run **Job Board: Set Up jobrun for Terminal and Agents** from the
> Command Palette) to use \`jobrun\` in every terminal and give your coding agents the skill. **Run Demo Jobs** there
> shows the board in action.

## Install / Update
`);
fs.writeFileSync(path.join(__dirname, '..', 'README.md'),
  '<!-- Generated from ../README.md by scripts/bundle.js when the extension is packaged; edit that file. -->\n' + readme);
console.log('wrote README.md for the extension page');
