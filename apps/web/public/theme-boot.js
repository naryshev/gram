(function () {
  try {
    var stored = localStorage.getItem("gram-theme");
    var meta = document.querySelector('meta[name="color-scheme"]');
    if (stored === "light" || stored === "dark") {
      document.documentElement.setAttribute("data-theme", stored);
      if (meta) meta.setAttribute("content", stored);
    } else if (meta) {
      meta.setAttribute("content", "light dark");
    }
  } catch (e) {}
})();
