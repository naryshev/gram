import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";
import { useShell } from "../src/state/shell.js";
import { setSplashShownForTests } from "../src/components/SplashGate.js";
import { beforeEach } from "vitest";

if (typeof HTMLDialogElement !== "undefined") {
  if (typeof HTMLDialogElement.prototype.showModal !== "function") {
    HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
      this.setAttribute("open", "");
    };
  }
  if (typeof HTMLDialogElement.prototype.close !== "function") {
    HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
      this.removeAttribute("open");
      this.dispatchEvent(new Event("close"));
    };
  }
}

function installTestLocks(): void {
  const tails = new Map<string, Promise<void>>();
  const locks = {
    request<T>(
      name: string,
      optionsOrCallback: { mode?: string; signal?: AbortSignal } | (() => Promise<T> | T),
      maybeCallback?: () => Promise<T> | T,
    ): Promise<T> {
      const callback = typeof optionsOrCallback === "function" ? optionsOrCallback : maybeCallback;
      const signal = typeof optionsOrCallback === "object" ? optionsOrCallback.signal : undefined;
      if (!callback) return Promise.reject(new Error("Lock callback is required."));
      if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      const previous = tails.get(name) ?? Promise.resolve();
      let release: () => void = () => undefined;
      const current = new Promise<void>((resolve) => {
        release = resolve;
      });
      tails.set(
        name,
        previous.then(() => current),
      );
      return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
        signal?.addEventListener("abort", onAbort, { once: true });
        previous.then(() => {
          signal?.removeEventListener("abort", onAbort);
          if (signal?.aborted) {
            release();
            reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
            return;
          }
          Promise.resolve(callback()).then(resolve, reject).finally(() => release());
        }, reject);
      });
    },
  };
  Object.defineProperty(navigator, "locks", { configurable: true, value: locks });
}

// Existing tests exercise the app shell directly; splash tests opt back in.
beforeEach(() => {
  setSplashShownForTests(true);
  installTestLocks();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  document.documentElement.removeAttribute("data-theme");
  const colorSchemeMeta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
  if (colorSchemeMeta) colorSchemeMeta.content = "light dark";
  useShell.setState({
    search: "",
    inspectorOpen: false,
    threadQuery: "",
    listFilter: "all",
    profileAccountId: null,
    paymentPeer: null,
  });
});
