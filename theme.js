/* Apply before styles load: theme stays separate from private collection archives. */
(function (global, document) {
  "use strict";
  var storageKey = "eorzea-archive-theme";
  var media = null;
  var choice = null;
  var current = "night";
  function valid(value) { return value === "day" || value === "night"; }
  try { if (typeof global.matchMedia === "function") media = global.matchMedia("(prefers-color-scheme: dark)"); } catch (_) {}
  try { var stored = global.localStorage.getItem(storageKey); if (valid(stored)) choice = stored; } catch (_) {}
  function systemTheme() { return media ? (media.matches ? "night" : "day") : "night"; }
  function apply(value, notify) {
    var changed = current !== value;
    current = value;
    document.documentElement.setAttribute("data-theme", current);
    if (document.documentElement.style) document.documentElement.style.colorScheme = current === "day" ? "light" : "dark";
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", current === "day" ? "#f4eddf" : "#11101b");
    if (notify && changed && typeof global.CustomEvent === "function") {
      global.dispatchEvent(new global.CustomEvent("archive:theme-change", { detail: { theme: current } }));
    }
    return current;
  }
  global.ArchiveTheme = Object.freeze({
    getTheme: function () { return current; },
    setTheme: function (value) {
      if (!valid(value)) return current;
      choice = value;
      try { global.localStorage.setItem(storageKey, value); } catch (_) {}
      return apply(value, true);
    }
  });
  apply(choice || systemTheme(), false);
  function followSystem() { if (!choice) apply(systemTheme(), true); }
  if (media) {
    if (typeof media.addEventListener === "function") media.addEventListener("change", followSystem);
    else if (typeof media.addListener === "function") media.addListener(followSystem);
  }
  global.addEventListener("storage", function (event) {
    if (event.key !== storageKey && event.key !== null) return;
    if (event.storageArea) {
      try { if (event.storageArea !== global.localStorage) return; } catch (_) { return; }
    }
    choice = event.key === null || !valid(event.newValue) ? null : event.newValue;
    apply(choice || systemTheme(), true);
  });
})(window, document);
