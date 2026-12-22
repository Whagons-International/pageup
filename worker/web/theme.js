(() => {
  // Apply explicit choices before the first paint. System follows the OS live.
  try {
    const theme = localStorage.pageupTheme;
    if (theme === "light" || theme === "dark")
      document.documentElement.dataset.theme = theme;
  } catch {}
})();
