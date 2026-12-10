import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const projectRoot = fileURLToPath(new URL("../", import.meta.url));
export function isLocalImagePath(value) {
  return typeof value === "string" && /^assets\/[a-zA-Z0-9_-]+\.(?:webp|png|jpg|svg)$/.test(value);
}

export function imageRouteFor(item, root = projectRoot) {
  const key = item.key || item.category + "-" + item.id;
  if (!/^[a-zA-Z0-9_-]+$/.test(key)) throw new Error("Invalid collectible key: " + key);
  const candidates = [item.image, "assets/collect-" + key + ".webp", "assets/" + key + ".webp", "assets/" + key + "-roll.webp"];
  if (item.category === "frames") candidates.push("assets/collect-frames.webp");
  if (item.category === "orchestrions") candidates.push("assets/orchestrions-1.webp");
  return candidates.find(image => isLocalImagePath(image) && existsSync(path.join(root, image))) || "assets/collect-" + key + ".webp";
}

export function mapCatalogImages(catalog, root = projectRoot) {
  if (!catalog || !Array.isArray(catalog.items)) throw new Error("Catalog must contain an items array");
  return { ...catalog, items: catalog.items.map(item => {
    const image = imageRouteFor(item, root);
    const result = { ...item, image };
    if (item.previewImage) result.previewImage = image;
    return result;
  }) };
}
