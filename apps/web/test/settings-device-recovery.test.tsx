import { afterEach, expect, it, vi } from "vitest";
import { waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService, type ChatService } from "../src/lib/chat-service.js";
import { isDeviceLoadFailed, setDeviceLoadFailed } from "../src/lib/device-load-status.js";
import { useSession } from "../src/state/session.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

let chat: ChatService | null = null;
afterEach(() => {
  chat?.disconnect();
  chat = null;
  vi.restoreAllMocks();
  useSession.getState().reset();
  setDeviceLoadFailed("0.0.100", false);
});

it("clears the previous account when Settings logs in to an account whose device can't load", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  useSession.getState().reset();
  localStorage.clear();
  const runtime = composerRuntime();
  const stores = new Map<string, KeyStore>();
  const store = (name: string) => {
    let value = stores.get(name);
    if (!value) {
      value = memoryKeyStore();
      stores.set(name, value);
    }
    return value;
  };
  chat = createChatService(runtime.mirror, "0.0.77", store, undefined, { apiUrl: null });
  await chat.ensureReady(createMemorySession({ accountId: "0.0.200" }));
  expect(chat.currentDeviceId()).not.toBeNull();
  const corrupt = new Uint8Array([1, 2, 3]);
  await store("0.0.100:device").put("device-secret", corrupt);

  runtime.chat = chat;
  runtime.connector.connect = vi.fn(async () => createMemorySession({ accountId: "0.0.100" }));
  const detach = vi.spyOn(chat, "detachAccount");
  const ensure = vi.spyOn(chat, "ensureReady");
  renderApp("/settings", runtime);
  const page = document.querySelector<HTMLElement>(".settings-page")!;
  // The chat service can still hold an earlier account while this login view has no session.
  expect(useSession.getState().session).toBeNull();
  await userEvent.setup().click(within(page).getByRole("button", { name: "Log in" }));

  await waitFor(() => expect(ensure).toHaveBeenCalled());
  await waitFor(() => expect(isDeviceLoadFailed("0.0.100")).toBe(true));
  await expect(ensure.mock.results[ensure.mock.results.length - 1]!.value).rejects.toThrow(
    "Couldn't unlock this device's keys. Try again.",
  );
  expect(detach).toHaveBeenCalled();
  expect(detach.mock.invocationCallOrder[0]!).toBeLessThan(ensure.mock.invocationCallOrder[0]!);
  expect(chat.currentDeviceId()).toBeNull();
  expect(await store("0.0.100:device").get("device-secret")).toEqual(corrupt);
});
