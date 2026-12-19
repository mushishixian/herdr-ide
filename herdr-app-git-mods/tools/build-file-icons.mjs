#!/usr/bin/env node
// Build the file-icon theme under assets/file-icons/material/ from an extracted
// material-icon-theme npm package (MIT). Usage:
//   node tools/build-file-icons.mjs <extracted-package-dir>
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const VERSION_FALLBACK = '5.41.0';

const pkgDir = process.argv[2];
if (!pkgDir) {
  console.error('usage: node tools/build-file-icons.mjs <extracted-package-dir>');
  process.exit(1);
}

const src = path.resolve(pkgDir);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(repoRoot, 'assets', 'file-icons', 'material');
const outIcons = path.join(outDir, 'icons');

const manifestSrc = path.join(src, 'dist', 'material-icons.json');
const srcIcons = path.join(src, 'icons');
const data = JSON.parse(fs.readFileSync(manifestSrc, 'utf8'));
let version = VERSION_FALLBACK;
try {
  const pj = JSON.parse(fs.readFileSync(path.join(src, 'package.json'), 'utf8'));
  if (pj.version) version = pj.version;
} catch {
  // keep fallback
}

const lower = (o) => {
  const out = {};
  for (const [k, v] of Object.entries(o || {})) out[k.toLowerCase()] = v;
  return out;
};

// Step 2: extension -> VS Code languageId, mapped to icon names via languageIds.
const langExtList = [
  ['js mjs cjs', 'javascript'],
  ['jsx', 'javascriptreact'],
  ['ts mts cts', 'typescript'],
  ['tsx', 'typescriptreact'],
  ['py pyi pyw', 'python'],
  ['go', 'go'],
  ['rs', 'rust'],
  ['java', 'java'],
  ['c h', 'c'],
  ['cc cpp cxx hpp hh hxx', 'cpp'],
  ['cs', 'csharp'],
  ['php', 'php'],
  ['rb', 'ruby'],
  ['swift', 'swift'],
  ['kt kts', 'kotlin'],
  ['scala', 'scala'],
  ['lua', 'lua'],
  ['pl pm', 'perl'],
  ['r', 'r'],
  ['dart', 'dart'],
  ['html htm', 'html'],
  ['css', 'css'],
  ['scss', 'scss'],
  ['sass', 'sass'],
  ['less', 'less'],
  ['json', 'json'],
  ['jsonc', 'jsonc'],
  ['md markdown mdx', 'markdown'],
  ['yaml yml', 'yaml'],
  ['toml', 'toml'],
  ['xml xsd xsl', 'xml'],
  ['sh bash zsh', 'shellscript'],
  ['ps1 psm1 psd1', 'powershell'],
  ['bat cmd', 'bat'],
  ['sql', 'sql'],
  ['vue', 'vue'],
  ['svelte', 'svelte'],
  ['ini cfg conf', 'ini'],
  ['tex', 'latex'],
  ['txt', 'plaintext'],
  ['csv', 'csv'],
];

const languageIds = data.languageIds || {};
const skipped = [];
const ext = {};
for (const [exts, langId] of langExtList) {
  for (const e of exts.split(' ')) {
    if (languageIds[langId]) {
      ext[e.toLowerCase()] = languageIds[langId];
    } else {
      skipped.push(`${e} (languageId ${langId} not in manifest)`);
      console.log(`skipped: ${e} (languageId ${langId} not in manifest)`);
    }
  }
}

// Step 3: fileExtensions from the manifest wins.
for (const [k, v] of Object.entries(data.fileExtensions || {})) {
  ext[k.toLowerCase()] = v;
}

// Step 4: whole-name maps.
const names = lower(data.fileNames);
// dockerfile / makefile are whole-name matches; only add if not already present.
for (const n of ['dockerfile', 'makefile']) {
  if (!(n in names) && languageIds[n]) names[n] = languageIds[n];
}
const folders = lower(data.folderNames);
const foldersOpen = lower(data.folderNamesExpanded);

// Step 5: drop mappings whose icon is undefined or whose svg is missing.
const iconDefs = data.iconDefinitions || {};
const iconOk = (name) =>
  typeof name === 'string' &&
  Object.prototype.hasOwnProperty.call(iconDefs, name) &&
  fs.existsSync(path.join(srcIcons, `${name}.svg`));

let dropped = 0;
const filterMap = (m) => {
  const out = {};
  for (const [k, v] of Object.entries(m)) {
    if (iconOk(v)) out[k] = v;
    else dropped++;
  }
  return out;
};
const extF = filterMap(ext);
const namesF = filterMap(names);
const foldersF = filterMap(folders);
const foldersOpenF = filterMap(foldersOpen);
console.log(`dropped mappings (missing icon/svg): ${dropped}`);

// Step 6: default icons.
const fileIcon = data.file || 'file';
const folderIcon = data.folder || 'folder';
const folderOpenIcon = data.folderExpanded || 'folder-open';

// Step 7: -open variants of folder icons referenced by folders, plus foldersOpen values.
const referenced = new Set([
  ...Object.values(extF),
  ...Object.values(namesF),
  ...Object.values(foldersF),
  ...Object.values(foldersOpenF),
  fileIcon,
  folderIcon,
  folderOpenIcon,
]);
for (const v of Object.values(foldersF)) {
  const openName = `${v}-open`;
  if (fs.existsSync(path.join(srcIcons, `${openName}.svg`))) referenced.add(openName);
}

// Step 8: reset output and copy icons.
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outIcons, { recursive: true });
const copied = [];
const missing = [];
for (const name of [...referenced].sort()) {
  const from = path.join(srcIcons, `${name}.svg`);
  if (!fs.existsSync(from)) {
    missing.push(name);
    continue;
  }
  fs.copyFileSync(from, path.join(outIcons, `${name}.svg`));
  copied.push(name);
}
if (missing.length) {
  console.error(`error: referenced icons missing from source: ${missing.join(', ')}`);
  process.exit(1);
}

// Step 9-10: license and README.
fs.copyFileSync(path.join(src, 'LICENSE'), path.join(outDir, 'LICENSE'));
fs.writeFileSync(
  path.join(outDir, 'README.md'),
  `Icons from material-icon-theme ${version} (MIT, see LICENSE). Regenerate: node tools/build-file-icons.mjs <extracted npm package dir>\n`,
);

// Step 11: compact manifest with sorted keys.
const sortObj = (o) => {
  const out = {};
  for (const k of Object.keys(o).sort()) out[k] = o[k];
  return out;
};
const manifest = {
  version,
  file: fileIcon,
  folder: folderIcon,
  folderOpen: folderOpenIcon,
  ext: sortObj(extF),
  names: sortObj(namesF),
  folders: sortObj(foldersF),
  foldersOpen: sortObj(foldersOpenF),
  icons: copied,
};
fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest));

// Step 12: summary.
console.log(`ext: ${Object.keys(extF).length}`);
console.log(`names: ${Object.keys(namesF).length}`);
console.log(`folders: ${Object.keys(foldersF).length}`);
console.log(`foldersOpen: ${Object.keys(foldersOpenF).length}`);
console.log(`icons copied: ${copied.length}`);
console.log(`skipped languageIds: ${skipped.length} ; dropped mappings: ${dropped}`);
console.log(`output: ${outDir}`);
