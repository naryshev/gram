import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";
import { useShell } from "../src/state/shell.js";

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  document.documentElement.removeAttribute("data-theme");
  useShell.setState({
    search: "",
    inspectorOpen: false,
    threadQuery: "",
    listFilter: "all",
    profileAccountId: null,
    paymentPeer: null,
  });
});
