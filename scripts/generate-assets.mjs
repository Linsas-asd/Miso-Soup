import { mkdir, writeFile } from "node:fs/promises";
import { deflateSync } from "node:zlib";

const root = new URL("../apps/web/public/", import.meta.url);
await mkdir(new URL("audio/", root), { recursive: true });
await mkdir(new URL("assets/", root), { recursive: true });
const rate = 22050;

function wav(samples) {
  const buffer = Buffer.alloc(44 + samples.length * 2);
  buffer.write("RIFF", 0); buffer.writeUInt32LE(36 + samples.length * 2, 4); buffer.write("WAVE", 8);
  buffer.write("fmt ", 12); buffer.writeUInt32LE(16, 16); buffer.writeUInt16LE(1, 20); buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(rate, 24); buffer.writeUInt32LE(rate * 2, 28); buffer.writeUInt16LE(2, 32); buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36); buffer.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++) buffer.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32767))), 44 + i * 2);
  return buffer;
}

let seed = 20261130;
const random = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
const ambient = new Float32Array(rate * 10);
let smooth = 0;
for (let i = 0; i < ambient.length; i++) {
  smooth = smooth * 0.92 + (random() * 2 - 1) * 0.08;
  const fade = Math.min(1, i / (rate * 0.8), (ambient.length - i) / (rate * 0.8));
  ambient[i] = (smooth * 0.5 + Math.sin(i / rate * Math.PI * 2 * 110) * 0.018) * fade;
}
await writeFile(new URL("audio/ambient-rain.wav", root), wav(ambient));

const click = new Float32Array(Math.floor(rate * 0.16));
for (let i = 0; i < click.length; i++) click[i] = Math.sin(i / rate * Math.PI * 2 * 660) * Math.exp(-i / rate * 28) * 0.35;
await writeFile(new URL("audio/ui-click.wav", root), wav(click));

const answer = new Float32Array(Math.floor(rate * 0.5));
for (let i = 0; i < answer.length; i++) {
  const t = i / rate;
  answer[i] = (Math.sin(t * Math.PI * 2 * 523.25) + Math.sin(t * Math.PI * 2 * 783.99) * 0.45) * Math.exp(-t * 7) * 0.22;
}
await writeFile(new URL("audio/answer-chime.wav", root), wav(answer));

const notes = [261.63, 329.63, 392, 523.25, 392, 329.63, 293.66, 261.63];
const reveal = new Float32Array(rate * 8);
notes.forEach((frequency, index) => {
  const start = Math.floor(index * rate * 0.85);
  for (let i = 0; i < rate * 1.5 && start + i < reveal.length; i++) {
    const t = i / rate;
    reveal[start + i] += (Math.sin(t * Math.PI * 2 * frequency) * 0.7 + Math.sin(t * Math.PI * 4 * frequency) * 0.15) * Math.exp(-t * 2.4) * Math.min(1, t * 30) * 0.17;
  }
});
await writeFile(new URL("audio/reveal-theme.wav", root), wav(reveal));

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) { crc ^= byte; for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1)); }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0); out.write(type, 4); data.copy(out, 8); out.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type), data])), 8 + data.length);
  return out;
}
function png(size) {
  const raw = Buffer.alloc((size * 3 + 1) * size);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const offset = y * (size * 3 + 1) + 1 + x * 3;
    const dx = x - size / 2, dy = y - size / 2;
    const bowl = dy > size * 0.04 && (dx * dx) / (size * size * 0.16) + ((dy - size * 0.04) ** 2) / (size * size * 0.2) < 1;
    const rim = Math.abs(dy - size * 0.02) < size * 0.025 && Math.abs(dx) < size * 0.32;
    const steam = Math.abs(dx - Math.sin((y + size * 0.1) / size * Math.PI * 2) * size * 0.045) < size * 0.018 && dy < -size * 0.06 && dy > -size * 0.35;
    let color = [12, 15, 21];
    if (bowl) color = [200, 169, 107];
    if (rim) color = [229, 201, 143];
    if (steam) color = [139, 185, 160];
    raw[offset] = color[0]; raw[offset + 1] = color[1]; raw[offset + 2] = color[2];
  }
  const header = Buffer.alloc(13); header.writeUInt32BE(size, 0); header.writeUInt32BE(size, 4); header[8] = 8; header[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
const icon = png(256);
await writeFile(new URL("assets/icon.png", root), icon);
const icoHeader = Buffer.alloc(22);
icoHeader.writeUInt16LE(1, 2); icoHeader.writeUInt16LE(1, 4); icoHeader[6] = 0; icoHeader[7] = 256;
icoHeader.writeUInt16LE(1, 10); icoHeader.writeUInt16LE(32, 12); icoHeader.writeUInt32LE(icon.length, 14); icoHeader.writeUInt32LE(22, 18);
await writeFile(new URL("assets/icon.ico", root), Buffer.concat([icoHeader, icon]));
await writeFile(new URL("assets/LICENSE.txt", root), "谜汤内置音频与图标由项目脚本 scripts/generate-assets.mjs 原创合成，可随本软件自由使用；未使用第三方采样。\nstudy-panorama.png 为项目通过图像生成工具创作的暗色书房背景，并已裁切为项目自有构建资源，未包含第三方图片或商标。\n");
console.log("Generated offline WAV audio, PNG/ICO icon and license.");
