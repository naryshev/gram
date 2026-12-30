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

// Existing tests exercise the app shell directly; splash tests opt back in.
beforeEach(() => {
  setSplashShownForTests(true);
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
