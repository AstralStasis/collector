import iconServices from "./icon-service.cjs";

// Build-time mapping only. Collectible images are fetched online by /api/icon.
const GAME_ICON = /^ui\/icon\/(\d{6})\/(\d{6})(?:_hr1)?\.tex$/;
const SHARED_ICON_IDS = Object.freeze({ orchestrions: "025945", frames: "026625" });

export function iconPathFrom(value) {
  if (typeof value !== "string" || !value) return null;
  let gamePath = value;
  try {
    if (/^https?:/.test(value)) {
      const source = new URL(value);
      if (!["v2.xivapi.com", "xivapi-v2.xivcdn.com"].includes(source.hostname)) return null;
      gamePath = source.searchParams.get("path") || "";
    } else if (value.startsWith("/api/icon?")) {
      const source = new URL(value, "http://collector.invalid");
      if ([...source.searchParams.keys()].length !== 1 || !source.searchParams.has("path")) return null;
      gamePath = source.searchParams.get("path");
    }
    const wiki = /^https:\/\/huiji-public\.huijistatic\.com\/ff14\/uploads\/[a-f0-9]\/[a-f0-9]{2}\/(\d{6})\.png$/.exec(gamePath);
    if (wiki) gamePath = "ui/icon/" + wiki[1].slice(0, 3) + "000/" + wiki[1] + ".tex";
  } catch { return null; }
  const match = GAME_ICON.exec(gamePath);
  if (!match || match[1] !== match[2].slice(0, 3) + "000") return null;
  return "ui/icon/" + match[1] + "/" + match[2] + ".tex";
}

export function iconPathFor(item) {
  const data = item.collect && item.collect.data || {};
  // Collect's image field can be larger mount/minion artwork or a card picture.
  // Its icon field is the actual game icon and is preferred.
  const mapped = iconPathFrom(data.icon) || iconPathFrom(item.originalImage) ||
    iconPathFrom(item.image) || iconPathFrom(data.image);
  if (mapped) return mapped;
  const shared = SHARED_ICON_IDS[item.category];
  if (shared) return "ui/icon/" + shared.slice(0, 3) + "000/" + shared + ".tex";
  throw new Error("No verified game icon mapping for " + (item.key || item.category + "-" + item.id));
}

export function imageRouteFor(item) {
  return "/api/icon?path=" + encodeURIComponent(iconPathFor(item));
}

export function mapCatalogImages(catalog) {
  if (!catalog || !Array.isArray(catalog.items)) throw new Error("Catalog must contain an items array");
  return { ...catalog, items: catalog.items.map(item => {
    const image = imageRouteFor(item);
    const result = { ...item, image };
    if (item.previewImage) result.previewImage = image;
    return result;
  }) };
}

export function isOnlineIconRoute(value) {
  if (typeof value !== "string" || !value.startsWith("/api/icon?")) return false;
  try {
    const route = new URL(value, "http://collector.invalid");
    return route.pathname === "/api/icon" && !route.hash && [...route.searchParams.keys()].length === 1 &&
      route.searchParams.has("path") && iconServices.sourcesFor(route.searchParams.get("path")).length > 0;
  } catch { return false; }
}
