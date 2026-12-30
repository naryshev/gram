(function () {
  var root = document.documentElement;
  var stored = null;
  try {
    stored = localStorage.getItem("gram-theme");
  } catch (e) {}
  var theme = stored === "dark" || stored === "system" ? stored : "light";
  if (theme === "system") {
    root.removeAttribute("data-theme");
    root.setAttribute("data-theme-system", "");
  } else {
    root.setAttribute("data-theme", theme);
    root.removeAttribute("data-theme-system");
  }
  var meta = document.querySelector('meta[name="color-scheme"]');
  if (meta) meta.setAttribute("content", theme === "system" ? "light dark" : theme);
  var dark =
    theme === "dark" ||
    (theme === "system" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches);
  var color = dark ? "#190820" : "#fff4cc";
  root.style.backgroundColor = color;
  var themeColor = document.querySelector('meta[name="theme-color"]');
  if (themeColor) themeColor.setAttribute("content", color);
})();
