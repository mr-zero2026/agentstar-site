import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const root = path.resolve(__dirname, '..');

// 1. 단일 파일 그림 포함 사용설명서 (이미지 5장 전부 Base64 내장)
let manualHtml = fs.readFileSync(path.join(root, 'docs', 'USER_MANUAL.html'), 'utf8');
manualHtml = manualHtml.replace(/src="\.\/images\/([^"]+)"/g, (_, fname) => {
  const b64 = fs.readFileSync(path.join(root, 'docs', 'images', fname)).toString('base64');
  return `src="data:image/png;base64,${b64}"`;
});
const manualOut = path.join(root, 'docs', 'USER_MANUAL_single.html');
fs.writeFileSync(manualOut, manualHtml, 'utf8');

// 2. 단일 파일 포털 HTML (CSS + 모든 JS 인라인 합본)
let portalHtml = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(root, 'css', 'vault.css'), 'utf8');
portalHtml = portalHtml.replace(
  '<link rel="stylesheet" href="css/vault.css" />',
  `<style>\n${css}\n</style>`
);
for (const jsFile of [
  'js/crypto-gate.js',
  'js/vault-config.js',
  'js/blockchain.js',
  'js/delegation.js',
  'js/app.js',
]) {
  const code = fs.readFileSync(path.join(root, jsFile), 'utf8').replace(/<\/script>/gi, '<\\/script>');
  portalHtml = portalHtml.replace(
    `<script src="${jsFile}"></script>`,
    `<script>\n${code}\n</script>`
  );
}
const portalOut = path.join(root, 'docs', 'agentstar_portal_single.html');
fs.writeFileSync(portalOut, portalHtml, 'utf8');

console.log('USER_MANUAL_single.html:', (fs.statSync(manualOut).size / 1024 / 1024).toFixed(2), 'MB');
console.log('agentstar_portal_single.html:', (fs.statSync(portalOut).size / 1024).toFixed(1), 'KB');
