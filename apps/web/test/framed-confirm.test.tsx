import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FramedConfirmHost, confirmIfFramed, isEmbeddedWindow } from "../src/components/FramedConfirm.js";

const originalTop = Object.getOwnPropertyDescriptor(window, "top");

function setFramed(framed: boolean) {
  Object.defineProperty(window, "top", {
    configurable: true,
    get: () => (framed ? ({} as Window) : window),
  });
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  if (originalTop) Object.defineProperty(window, "top", originalTop);
  else delete (window as { top?: unknown }).top;
});

function open(message: string) {
  let decision!: Promise<boolean>;
  act(() => {
    decision = confirmIfFramed(message);
  });
  return decision;
}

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
    const decision = open("Remove 0.0.2 from this group?");
    expect(screen.getByRole("dialog").textContent).toContain("Remove 0.0.2 from this group?");
    act(() => {
      vi.advanceTimersByTime(600);
    });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await expect(decision).resolves.toBe(true);
  });

  it("enables Continue only after 600ms and restarts the delay for a new dialog", async () => {
    setFramed(true);
    render(<FramedConfirmHost />);
    const settled = vi.fn();
    const first = open("Remove 0.0.2 from this group?");
    void first.then(settled);
    const button = screen.getByRole("button", { name: "Continue" });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    act(() => {
      vi.advanceTimersByTime(599);
    });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    await act(async () => {
      await Promise.resolve();
    });
    expect(settled).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(button).toBeEnabled();
    fireEvent.click(button);
    await expect(first).resolves.toBe(true);

    const second = open("Delete this chat?");
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await expect(second).resolves.toBe(false);
  });

  it("cancels the framed action from the dialog", async () => {
    setFramed(true);
    render(<FramedConfirmHost />);
    const decision = open("Sign out?");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await expect(decision).resolves.toBe(false);
  });
});

describe("framed confirm is independent of the parent origin", () => {
  function setParentOrigin(origin: string | null) {
    Object.defineProperty(window, "top", {
      configurable: true,
      get: () => ({}) as Window,
    });
    Object.defineProperty(window.location, "ancestorOrigins", {
      configurable: true,
      value: origin === null ? ["null"] : [origin],
    });
  }

  it("asks when the parent is an arbitrary https origin", async () => {
    setParentOrigin("https://dapp.example");
    expect(isEmbeddedWindow()).toBe(true);
    render(<FramedConfirmHost />);
    const decision = open("Delete this chat?");
    expect(screen.getByRole("dialog")).toBeTruthy();
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await expect(decision).resolves.toBe(true);
  });

  it("asks when the parent origin is opaque or null", async () => {
    setParentOrigin(null);
    expect(isEmbeddedWindow()).toBe(true);
    render(<FramedConfirmHost />);
    open("Delete this chat?");
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("treats a thrown top access as framed", () => {
    Object.defineProperty(window, "top", {
      configurable: true,
      get: () => {
        throw new DOMException("blocked", "SecurityError");
      },
    });
    expect(isEmbeddedWindow()).toBe(true);
  });
});
