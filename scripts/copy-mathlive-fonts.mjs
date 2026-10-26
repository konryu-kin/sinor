// MathLive のフォントを public/ にコピーして、オフラインでも数式が正しく表示されるようにする
import { cpSync, existsSync } from 'node:fs';

const src = 'node_modules/mathlive/fonts';
const dest = 'public/mathlive-fonts';

if (existsSync(src)) {
  cpSync(src, dest, { recursive: true });
  console.log(`copied ${src} -> ${dest}`);
}
