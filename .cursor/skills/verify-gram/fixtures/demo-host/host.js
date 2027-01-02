/* Third-party host loader. No wallet keys. Records postMessage payloads for the plaintext probe. */
(function () {
  const cfg = window.__GRAM_VERIFY_HOST__ || {};
  const gramOrigin = String(cfg.gramOrigin || "").replace(/\/$/, "");
  const status = document.getElementById("embed-status");
  const root = document.getElementById("gram-embed-root");
  const originEl = document.getElementById("host-origin");
  if (originEl) originEl.textContent = location.origin;

  window.__gramHostMessages = [];
  window.addEventListener("message", function (event) {
    window.__gramHostMessages.push({
      origin: event.origin,
      data: event.data,
      at: Date.now(),
    });
  });

  function setStatus(text) {
    if (status) status.textContent = text;
  }

  function mountIframe(src) {
    const iframe = document.createElement("iframe");
    iframe.setAttribute("data-gram-embed", "1");
    iframe.setAttribute("title", "Gram chat");
    iframe.setAttribute("referrerpolicy", "strict-origin-when-cross-origin");
    iframe.src = src;
    root.replaceChildren(iframe);
    setStatus("Embedded " + src);
    return iframe;
  }

  function embedUrl() {
    const url = new URL("/embed", gramOrigin);
    url.searchParams.set("peer", cfg.peerAccount || "");
    url.searchParams.set("listingId", cfg.listingId || "");
    url.searchParams.set("listingTitle", cfg.listingTitle || "");
    url.searchParams.set("theme", cfg.theme || "light");
    return url.toString();
  }

  async function tryLoader() {
    const loaderUrl = gramOrigin + "/embed/loader.js";
    try {
      const response = await fetch(loaderUrl, { method: "GET", mode: "cors" });
      const type = response.headers.get("content-type") || "";
      if (!response.ok || !/javascript|ecmascript/i.test(type)) return false;
      await new Promise(function (resolve, reject) {
        const script = document.createElement("script");
        script.src = loaderUrl;
        script.onload = resolve;
        script.onerror = reject;
        document.head.appendChild(script);
      });
      const embed = window.GramEmbed || window.gramEmbed;
      if (embed && typeof embed.mount === "function") {
        embed.mount(root, {
          peer: cfg.peerAccount,
          context: { listingId: cfg.listingId, listingTitle: cfg.listingTitle },
          theme: cfg.theme,
        });
        setStatus("Mounted @gram/embed loader");
        return true;
      }
    } catch {
      return false;
    }
    return false;
  }

  async function boot() {
    if (!gramOrigin || gramOrigin.indexOf("__GRAM_ORIGIN__") !== -1) {
      setStatus("Demo host is missing the Gram origin.");
      return;
    }
    const usedLoader = await tryLoader();
    if (usedLoader) return;
    mountIframe(embedUrl());
  }

  boot();
})();
