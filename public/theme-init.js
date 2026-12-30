(function () {
  var theme = "system";
  try {
    var stored = JSON.parse(localStorage.getItem("skill-atlas-ui") || "{}");
    var validVersion =
      stored && (stored.version === 0 || stored.version === 1 || stored.version === undefined);
    var savedTheme = validVersion && stored.state ? stored.state.theme : null;
    if (savedTheme === "system" || savedTheme === "dark" || savedTheme === "light") {
      theme = savedTheme;
    }
  } catch (error) {
    theme = "system";
  }
  var light =
    theme === "light" ||
    (theme === "system" && window.matchMedia("(prefers-color-scheme: light)").matches);
  document.documentElement.classList.toggle("light", light);
  var meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", light ? "#ffffff" : "#000000");
})();
