import { readFileSync } from "fs";

export const r2Origin = "https://pub-e8764ea1aa4149bea4434ab409a5c6a0.r2.dev";
const objects = new Map(Object.entries(JSON.parse(readFileSync(new URL("./r2-images.json", import.meta.url), "utf8"))));

// Only use a known country/territory code. Missing headers and CF's XX / T1 stay local.
const regions = new Set(`AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ
BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ
CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ
EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY
HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ
LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ
NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA
RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ
TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS XK YE YT ZA ZM ZW`.split(/\s+/));

export function preferR2(headers) {
  const code = (headers["cf-ipcountry"] || headers["x-country-code"] || "").trim().toUpperCase();
  return code !== "CN" && regions.has(code);
}

export function withR2Image(item) {
  const key = objects.get(item.image);
  if (!key) return item;
  const image = `${r2Origin}/${key}`;
  return { ...item, localImage: item.image, image, ...(item.previewImage === item.image ? { previewImage: image } : {}) };
}
