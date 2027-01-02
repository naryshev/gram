/* Third-party host. Uses @gram/embed/dev when present. No wallet keys. */
(function () {
  const cfg = window.__GRAM_VERIFY_HOST__ || {};
  const gramOrigin = String(cfg.gramOrigin || "").replace(/\/$/, "");
  const appId = String(cfg.appId || "dapp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  const status = document.getElementById("embed-status");
  const root = document.getElementById("gram-embed-root");
  const originEl = document.getElementById("host-origin");
  if (originEl) originEl.textContent = location.origin;

  window.__gramHostMessages = [];
  window.__gramEmbed = null;
  window.addEventListener("message", function (event) {
    const iframe = document.querySelector("iframe[data-gram-embed], iframe");
    window.__gramHostMessages.push({
      origin: event.origin,
      sourceIsIframe: Boolean(iframe && event.source === iframe.contentWindow),
      data: event.data,
      at: Date.now(),
    });
  });

  function setStatus(text) {
    if (status) status.textContent = text;
  }

  function chatUrl() {
    const url = new URL("/embed/chat", gramOrigin);
    url.searchParams.set("app", appId);
    url.searchParams.set("v", "1");
    return url.toString();
  }

  function mountContractIframe() {
    const iframe = document.createElement("iframe");
    iframe.setAttribute("data-gram-embed", "1");
    iframe.setAttribute("title", "Gram chat");
    iframe.setAttribute("referrerpolicy", "strict-origin");
    iframe.setAttribute(
      "sandbox",
      "allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-forms",
    );
    iframe.setAttribute("allow", "clipboard-write");
    iframe.src = chatUrl();
    root.replaceChildren(iframe);
    setStatus("Embedded " + iframe.src);
    return iframe;
  }

  function loaderGlobal() {
    return window.GramEmbedDev || window.GramEmbed || window.gramEmbed || null;
  }

  async function tryLoader() {
    globalThis.GRAM_EMBED_ORIGIN = gramOrigin;
    if (!loaderGlobal()) {
      try {
        const mod = await import("/gram-embed-dev.js");
        window.GramEmbedDev = mod;
      } catch {
        return false;
      }
    }
    const embed = loaderGlobal();
    if (!embed || typeof embed.mount !== "function") return false;
    const widget = embed.mount(root, {
      app: appId,
      theme: cfg.theme || "light",
      gramOrigin: gramOrigin,
    });
    window.__gramEmbed = widget;
    if (widget && typeof widget.on === "function") {
      widget.on("ready", function () {
        widget.open({
          peer: cfg.peerAccount,
          context: { kind: "listing", id: cfg.listingId, title: cfg.listingTitle },
        });
      });
    }
    setStatus("Mounted @gram/embed/dev");
    return true;
  }

  async function boot() {
    if (!gramOrigin || gramOrigin.indexOf("__GRAM_ORIGIN__") !== -1) {
      setStatus("Demo host is missing the Gram origin.");
      return;
    }
    const usedLoader = await tryLoader();
    if (usedLoader) return;
    mountContractIframe();
  }

  boot();
})();
