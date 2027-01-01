(function () {
  "use strict";

  var host = window.location.hostname;
  if (
    (host !== "app.usegram.app" && host !== "www.app.usegram.app") ||
    window.location.pathname !== "/frame-diag.html"
  ) {
    return;
  }

  if (Date.now() >= Date.parse("2027-01-31T00:00:00Z")) {
    document.getElementById("status").textContent = "Diagnostic expired";
    return;
  }

  function originOnly(value) {
    if (typeof value !== "string" || !value) return "";
    try {
      var url = new URL(value);
      if (url.origin !== "null") return url.origin.slice(0, 512);
      if (url.host && value.toLowerCase().indexOf(url.protocol + "//") === 0) {
        return (url.protocol + "//" + url.host).slice(0, 512);
      }
      return url.protocol.slice(0, 512);
    } catch {
      return "";
    }
  }

  function show(id, value) {
    document.getElementById(id).textContent = value;
  }

  var framed;
  try {
    framed = window.top !== window.self;
  } catch {
    framed = true;
  }

  var parentDiffers;
  try {
    parentDiffers = window.parent !== window;
  } catch {
    parentDiffers = true;
  }

  var ancestors = [];
  try {
    if (window.location.ancestorOrigins) {
      ancestors = Array.from(window.location.ancestorOrigins).slice(0, 16).map(originOnly);
    }
  } catch {
    ancestors = [];
  }

  var referrerOrigin = "";
  try {
    referrerOrigin = originOnly(document.referrer);
  } catch {
    referrerOrigin = "";
  }

  var list = document.getElementById("ancestors");
  (ancestors.length ? ancestors : ["(none reported)"]).forEach(function (origin) {
    var item = document.createElement("li");
    item.textContent = origin;
    list.appendChild(item);
  });
  show("framed", String(framed));
  show("parent-differs", String(parentDiffers));
  show("referrer", referrerOrigin || "(none)");
  show("user-agent", String(window.navigator.userAgent || "").slice(0, 512));
  show("response", "Waiting…");

  var sent = false;
  var responded = false;
  var responseOrigin = "";
  var timer;

  function finish() {
    if (sent) return;
    sent = true;
    window.clearTimeout(timer);
    window.removeEventListener("message", onMessage);
    show(
      "response",
      responded ? responseOrigin || "null (opaque origin)" : "(no response within 1 second)",
    );

    var payload = {
      diagnosticPage: true,
      framed: framed,
      parentDiffers: parentDiffers,
      ancestorOrigins: ancestors,
      referrerOrigin: referrerOrigin,
      userAgent: String(window.navigator.userAgent || "").slice(0, 512),
      hederaIframeResponse: responded,
      hederaIframeResponseOrigin: responseOrigin,
      origin: window.location.origin,
      timestamp: new Date().toISOString(),
    };

    window
      .fetch("https://gram-api-production.up.railway.app/v1/frame-diag", {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: JSON.stringify(payload),
        credentials: "omit",
        referrerPolicy: "no-referrer",
        keepalive: true,
      })
      .then(function (response) {
        if (!response.ok) throw new Error("Diagnostic request failed");
        show("status", "Diagnostic sent, you can close this");
      })
      .catch(function () {
        show("status", "Diagnostic could not be sent. Screenshot the captured origins below.");
      });
  }

  function onMessage(event) {
    if (sent || responded || event.source !== window.parent) return;
    var data = event.data;
    if (!data || typeof data !== "object" || data.type !== "hedera-iframe-response") return;
    responded = true;
    responseOrigin = originOnly(event.origin);
    finish();
  }

  timer = window.setTimeout(finish, 1000);
  var parentWindow;
  try {
    parentWindow = window.parent;
  } catch {
    parentWindow = null;
  }
  if (parentWindow && (framed || parentDiffers)) {
    window.addEventListener("message", onMessage);
    try {
      // This discovery message contains no wallet or user data.
      parentWindow.postMessage({ type: "hedera-iframe-query" }, "*");
    } catch {
      // The timeout still sends the diagnostic.
    }
  } else {
    finish();
  }
})();
