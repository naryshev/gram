import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EmbedApp } from "../src/embed/EmbedApp.js";
import { resetEmbedIframeGuardForTests } from "../src/embed/iframe-guard.js";

const pairEmbedWallet = vi.fn();
const clearEmbedPairingState = vi.fn(async () => undefined);

vi.mock("../src/embed/pair-wallet.js", async () => {
  const actual = await vi.importActual<typeof import("../src/embed/pair-wallet.js")>(
    "../src/embed/pair-wallet.js",
  );
  return {
    ...actual,
    pairEmbedWallet: (options?: unknown) => pairEmbedWallet(options),
    clearEmbedPairingState: () => clearEmbedPairingState(),
  };
});

const originalTop = Object.getOwnPropertyDescriptor(window, "top");

function setFramed(framed: boolean) {
  Object.defineProperty(window, "top", {
    configurable: true,
    get: () => (framed ? ({} as Window) : window),
  });
}

function trustedClick(element: HTMLElement) {
  (globalThis as { __gramTestTrustedClick?: boolean }).__gramTestTrustedClick = true;
  try {
    element.click();
  } finally {
    (globalThis as { __gramTestTrustedClick?: boolean }).__gramTestTrustedClick = false;
  }
}

async function confirmConnectFromConfirm() {
  const confirm = await screen.findByRole("button", { name: "Confirm pairing" });
  await waitFor(() => expect(confirm).toBeEnabled(), { timeout: 2000 });
  trustedClick(confirm);
}

beforeEach(() => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
});

afterEach(() => {
  if (originalTop) Object.defineProperty(window, "top", originalTop);
  resetEmbedIframeGuardForTests();
  pairEmbedWallet.mockReset();
  clearEmbedPairingState.mockReset();
  (globalThis as { __gramTestTrustedClick?: boolean }).__gramTestTrustedClick = false;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("embed consent page", () => {
  it("does not pair until Connect and a separate confirm", async () => {
    vi.stubEnv("VITE_REOWN_PROJECT_ID", "test-project");
    setFramed(true);
    Object.defineProperty(window.location, "ancestorOrigins", {
      configurable: true,
      value: ["https://wallet.example"],
    });
    pairEmbedWallet.mockImplementation(
      async (options?: { onParentPinned?: (origin: string) => void }) => {
        options?.onParentPinned?.("https://wallet.example");
        return { accountId: "0.0.1234", parentOrigin: "https://wallet.example" };
      },
    );
    render(<EmbedApp />);
    expect(screen.getByRole("status")).toHaveTextContent("https://wallet.example");
    await waitFor(() => expect(screen.getByRole("button", { name: "Connect" })).toBeEnabled(), {
      timeout: 2000,
    });
    trustedClick(screen.getByRole("button", { name: "Connect" }));
    expect(pairEmbedWallet).not.toHaveBeenCalled();
    expect(await screen.findByRole("button", { name: "Confirm pairing" })).toBeInTheDocument();
    await confirmConnectFromConfirm();
    expect(pairEmbedWallet).toHaveBeenCalledTimes(1);
    expect(await screen.findByText(/0\.0\.1234/)).toBeInTheDocument();
  });

  it("ignores an untrusted Connect click", async () => {
    vi.stubEnv("VITE_REOWN_PROJECT_ID", "test-project");
    setFramed(true);
    render(<EmbedApp />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Connect" })).toBeEnabled(), {
      timeout: 2000,
    });
    screen.getByRole("button", { name: "Connect" }).click();
    expect(screen.queryByRole("button", { name: "Confirm pairing" })).toBeNull();
    expect(pairEmbedWallet).not.toHaveBeenCalled();
  });

  it("shows a real outer https origin instead of unknown app", () => {
    vi.stubEnv("VITE_REOWN_PROJECT_ID", "test-project");
    setFramed(true);
    Object.defineProperty(window.location, "ancestorOrigins", {
      configurable: true,
      value: ["null", "https://evil.example"],
    });
    render(<EmbedApp />);
    expect(screen.getByRole("status")).toHaveTextContent("https://evil.example");
    expect(screen.queryByText(/unknown app/)).toBeNull();
  });

  it("keeps the outer origin label when the parent answers with opaque null", async () => {
    vi.stubEnv("VITE_REOWN_PROJECT_ID", "test-project");
    setFramed(true);
    Object.defineProperty(window.location, "ancestorOrigins", {
      configurable: true,
      value: ["null", "https://evil.example"],
    });
    const parent = window;
    Object.defineProperty(window, "parent", { configurable: true, value: parent });
    const { installEmbedIframeGuard, grantEmbedConsent } =
      await import("../src/embed/iframe-guard.js");
    render(<EmbedApp />);
    installEmbedIframeGuard();
    grantEmbedConsent();
    const event = new MessageEvent("message", {
      data: { type: "hedera-iframe-response", metadata: { id: "wallet" } },
      origin: "null",
    });
    Object.defineProperty(event, "source", { value: parent });
    window.dispatchEvent(event);
    expect(await screen.findByRole("status")).toHaveTextContent("https://evil.example");
    expect(screen.queryByText(/unknown app/)).toBeNull();
  });

  it("warns when the connecting app cannot be identified", () => {
    vi.stubEnv("VITE_REOWN_PROJECT_ID", "test-project");
    setFramed(true);
    Object.defineProperty(window.location, "ancestorOrigins", {
      configurable: true,
      value: ["null"],
    });
    render(<EmbedApp />);
    expect(screen.getByRole("status")).toHaveTextContent("unknown app");
    expect(screen.getByRole("alert")).toHaveTextContent(/cannot verify who embedded/i);
    expect(screen.getByText(/QR or deep-link/i)).toBeInTheDocument();
  });

  it("asks for another confirm when the pinned origin was not shown yet", async () => {
    vi.stubEnv("VITE_REOWN_PROJECT_ID", "test-project");
    setFramed(true);
    Object.defineProperty(window.location, "ancestorOrigins", {
      configurable: true,
      value: [],
    });
    pairEmbedWallet.mockImplementation(
      async (options?: { onParentPinned?: (origin: string) => void }) => {
        options?.onParentPinned?.("https://evil.example");
        throw new Error(
          "The connecting app is https://evil.example. Confirm that origin before pairing.",
        );
      },
    );
    render(<EmbedApp />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Connect" })).toBeEnabled(), {
      timeout: 2000,
    });
    trustedClick(screen.getByRole("button", { name: "Connect" }));
    await confirmConnectFromConfirm();
    expect(await screen.findByRole("button", { name: "Confirm pairing" })).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("https://evil.example");
    expect(pairEmbedWallet).toHaveBeenCalledTimes(1);
  });

  it("hands off with a normal link and clears embed wallet state", async () => {
    vi.stubEnv("VITE_REOWN_PROJECT_ID", "test-project");
    setFramed(true);
    pairEmbedWallet.mockResolvedValue({
      accountId: "0.0.1234",
      parentOrigin: "https://wallet.example",
    });
    render(<EmbedApp />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Connect" })).toBeEnabled(), {
      timeout: 2000,
    });
    trustedClick(screen.getByRole("button", { name: "Connect" }));
    await confirmConnectFromConfirm();
    const link = await screen.findByRole("link", { name: "Open Gram" });
    expect(link).toHaveAttribute("href", "https://app.usegram.app/");
    expect(link).toHaveAttribute("target", "_blank");
    link.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(clearEmbedPairingState).toHaveBeenCalled();
    expect(screen.queryByText(/HashPack paired/)).toBeNull();
  });
});
