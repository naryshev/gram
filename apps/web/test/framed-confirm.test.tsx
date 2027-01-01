import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { FramedConfirmHost, confirmIfFramed } from "../src/components/FramedConfirm.js";

const originalTop = Object.getOwnPropertyDescriptor(window, "top");

function setFramed(framed: boolean) {
  Object.defineProperty(window, "top", {
    configurable: true,
    get: () => (framed ? ({} as Window) : window),
  });
}

afterEach(() => {
  if (originalTop) Object.defineProperty(window, "top", originalTop);
  else delete (window as { top?: unknown }).top;
});

describe("framed confirm dialog", () => {
  it("does not show a dialog when Gram is not framed", async () => {
    setFramed(false);
    render(<FramedConfirmHost />);
    await expect(confirmIfFramed("Delete this chat?")).resolves.toBe(true);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shows an in-app dialog only when framed and waits for Continue", async () => {
    setFramed(true);
    render(<FramedConfirmHost />);
    const decision = confirmIfFramed("Remove 0.0.2 from this group?");
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Remove 0.0.2 from this group?");
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));
    await expect(decision).resolves.toBe(true);
  });

  it("cancels the framed action from the dialog", async () => {
    setFramed(true);
    render(<FramedConfirmHost />);
    const decision = confirmIfFramed("Sign out?");
    await screen.findByRole("dialog");
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await expect(decision).resolves.toBe(false);
  });
});
