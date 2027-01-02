const NOTIFICATION_TITLE = "New message in Gram";
const NOTIFICATION_TAG = "gram-wake";
const WAKE_MESSAGE = "gram-push-wake";
const MAX_PAYLOAD_CHARS = 256;

function isWakePayload(text) {
  if (typeof text !== "string" || text.length === 0 || text.length > MAX_PAYLOAD_CHARS) return false;
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return false;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 2 || !keys.includes("v") || !keys.includes("type")) return false;
  return value.v === 1 && value.type === "wake";
}

function isEmbedUrl(url) {
  try {
    const path = new URL(url).pathname;
    return path === "/embed" || path.startsWith("/embed/") || path === "/embed.html" || path.startsWith("/embed.html/") || path === "/embed-chat.html" || path === "/embed-chat.html/";
  } catch {
    return true;
  }
}

async function windowClients() {
  const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  return clients.filter((client) => !isEmbedUrl(client.url));
}

async function onPush(event) {
  let text = "";
  try {
    text = event.data ? event.data.text() : "";
  } catch {
    text = "";
  }
  const wake = isWakePayload(text);
  await self.registration.showNotification(NOTIFICATION_TITLE, {
    tag: NOTIFICATION_TAG,
    icon: "/icon-192-v2.png",
    badge: "/icon-192-v2.png",
  });
  if (!wake) return;
  for (const client of await windowClients()) {
    client.postMessage({ type: WAKE_MESSAGE });
  }
}

async function onNotificationClick() {
  const windows = await windowClients();
  const target = windows.find((client) => client.focused) ?? windows.find((client) => client.visibilityState === "visible") ?? windows[0];
  if (target) {
    await target.focus();
    target.postMessage({ type: WAKE_MESSAGE });
    return;
  }
  await self.clients.openWindow(new URL("/", self.location.origin).href);
}

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("push", (event) => {
  event.waitUntil(onPush(event));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(onNotificationClick());
});
