/* DSH supplies React through its browser module table. No second React root. */
window.__ModuleLoader__.load({
  id: "@tack/ui",
  factory: (require) => {
    const { createElement: h } = require("react");
    const brand = {};
    function TackMark({ size = 28, className }) {
      return h("img", { src: brand.symbol, width: size, height: size, className: `tack-brand ${className ?? ""}`, alt: "" });
    }
    function TackName() {
      return h("span", { style: { fontSize: 20, fontWeight: 650, letterSpacing: "-0.03em" } }, "Tack");
    }
    function TackHero({ size = 40, className }) {
      const height = Math.min(size, 52);
      return h("img", { src: brand.wordmark, width: Math.round(height * 408 / 197), height,
        className: `tack-brand ${className ?? ""}`, alt: "Tack" });
    }
    return {
      inject: ["slots"],
      apply(ctx) {
        ctx.slots.inject("sidebar.brand.mark", () => ctx.slots.register({ name: "sidebar.brand.mark" }, TackMark));
        ctx.slots.inject("sidebar.brand.name", () => ctx.slots.register({ name: "sidebar.brand.name" }, TackName));
        ctx.slots.inject("conversation.hero.brand.mark", () => ctx.slots.register({ name: "conversation.hero.brand.mark" }, TackHero));
        ctx.effect(() => {
          const brandStyle = document.createElement("style");
          brandStyle.textContent = "body[data-ds-dark-theme] .tack-brand { filter: brightness(1.7); }";
          const icon = document.createElement("link");
          icon.rel = "icon";
          icon.type = "image/svg+xml";
          icon.href = brand.symbol;
          document.head.append(brandStyle, icon);
          const original = document.title;
          const update = () => {
            const title = document.title.replace(/DeepSeek Harness|DeepSeek Local|DSH Local Build|Local Build/gi, "Tack");
            if (title !== document.title) document.title = title;
          };
          const observer = new MutationObserver(update);
          observer.observe(document.head, { subtree: true, childList: true, characterData: true });
          update();
          return () => { observer.disconnect(); brandStyle.remove(); icon.remove(); document.title = original; };
        });
      },
    };
  },
});
