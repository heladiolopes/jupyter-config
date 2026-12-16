export function theme(manager) {
  return {
    name: "Material Deep Ocean",
    isLight: false,
    themeScrollbars: true,
    async load() {
      await manager.loadCSS("@jupyterlab/theme-dark-extension/index.css");
      await manager.loadCSS("jlab-theme-deep-ocean/index.css");
    },
    // The manager removes both stylesheet links when switching themes.
    unload: () => Promise.resolve(),
  };
}
