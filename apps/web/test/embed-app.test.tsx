import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EmbedApp } from "../src/embed/EmbedApp.js";
import { resetEmbedIframeGuardForTests } from "../src/embed/iframe-guard.js";

const pairEmbedWallet = vi.fn();
const openGramTopLevel = vi.fn(() => true);

vi.mock("../src/embed/pair-wallet.js", async () => {
  const actual = await vi.importActual<typeof import("../src/embed/pair-wallet.js")>(
    "../src/embed/pair-wallet.js",
  );
  return {
    ...actual,
    pairEmbedWallet: () => pairEmbedWallet(),
    openGramTopLevel: () => openGramTopLevel(),
  };
});

const originalTop = Object.getOwnPropertyDescriptor(window, "top");

function setFramed(framed: boolean) {
  Object.defineProperty(window, "top", {
    configurable: true,
    get: () => (framed ? ({} as Window) : window),
  });
}

afterEach(() => {
  if (originalTop) Object.defineProperty(window, "top", originalTop);
  resetEmbedIframeGuardForTests();
  pairEmbedWallet.mockReset();
  openGramTopLevel.mockReset();
  openGramTopLevel.mockReturnValue(true);
  vi.unstubAllEnvs();
});

describe("embed consent page", () => {
  it("does not pair until the user clicks Connect", async () => {
    vi.stubEnv("VITE_REOWN_PROJECT_ID", "test-project");
    setFramed(true);
    Object.defineProperty(window.location, "ancestorOrigins", {
      configurable: true,
      value: ["https://wallet.example"],
    });
    pairEmbedWallet.mockResolvedValue({ accountId: "0.0.1234" });
    render(<EmbedApp />);
    expect(screen.getByRole("status")).toHaveTextContent("https://wallet.example");
    expect(screen.getByText(/https:\/\/wallet.example wants to connect/)).toBeInTheDocument();
    expect(pairEmbedWallet).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(pairEmbedWallet).toHaveBeenCalledTimes(1);
    expect(await screen.findByText(/0\.0\.1234/)).toBeInTheDocument();
  });

  it("labels an opaque parent as an unknown app", () => {
    vi.stubEnv("VITE_REOWN_PROJECT_ID", "test-project");
    setFramed(true);
    Object.defineProperty(window.location, "ancestorOrigins", {
      configurable: true,
      value: [],
    });
    render(<EmbedApp />);
    expect(screen.getByRole("status")).toHaveTextContent("unknown app");
    expect(screen.getByText(/unknown app wants to connect/)).toBeInTheDocument();
  });

  it("hands off to the top-level app after pairing", async () => {
    vi.stubEnv("VITE_REOWN_PROJECT_ID", "test-project");
    setFramed(true);
    pairEmbedWallet.mockResolvedValue({ accountId: "0.0.1234" });
    render(<EmbedApp />);
    await userEvent.click(screen.getByRole("button", { name: "Connect" }));
    await userEvent.click(await screen.findByRole("button", { name: "Open Gram" }));
    expect(openGramTopLevel).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("link", { name: "https://app.usegram.app/" })).toHaveAttribute(
      "href",
      "https://app.usegram.app/",
    );
  });
});
