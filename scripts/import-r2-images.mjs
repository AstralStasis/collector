import { readFileSync, writeFileSync, statSync, existsSync } from "fs";

// Store only public WebP object keys. Never publish the image host's metadata.
const backup = process.argv[2];
if (!backup) throw new Error("Usage: node scripts/import-r2-images.mjs <imgbed_backup.json>");
const { files } = JSON.parse(readFileSync(backup, "utf8")).data;
const objects = {};
for (const key of Object.keys(files).sort()) {
  const match = /^\d{13}_([a-zA-Z0-9_-]+\.webp)$/.exec(key);
  if (!match) continue;
  const name = match[1], meta = files[key].metadata;
  if (meta.Channel !== "CloudflareR2" || meta.FileType !== "image/webp" || meta.FileName !== name) continue;
  const image = `assets/${name}`, file = new URL(`../${image}`, import.meta.url);
  if (!existsSync(file) || statSync(file).size !== Number(meta.FileSizeBytes)) continue;
  // Keep the earliest matching upload so duplicate uploads do not change URLs.
  if (!objects[image]) objects[image] = key;
}
const images = Object.keys(objects).sort();
if (!images.length) throw new Error("No matching R2 WebP images found");
writeFileSync(new URL("../server/r2-images.json", import.meta.url), JSON.stringify(objects, images, 2) + "\n");
console.log(`Mapped ${images.length} local WebP files to R2`);
