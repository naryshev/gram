import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { parseHbarToTinybars } from "../src/lib/hbar.js";
import { useSession } from "../src/state/session.js";
import { composerRuntime } from "./composer-runtime.js";

function renderApp(path: string, runtime = composerRuntime()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <App runtime={runtime} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("PR #9 review blockers", () => {
  beforeEach(() => {
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  it("B2: switching DMs resets payment and draft instead of sending to the new peer", async () => {
    const user = userEvent.setup();
    const sendHbar = vi.fn(async (_peer: string, tinybars: bigint) => ({
      transactionId: "0.0.1@1.0",
      tinybars,
    }));
    useSession.getState().openThread("0.0.5678");
    useSession.getState().openThread("0.0.9999");
    renderApp("/chats/0.0.5678", composerRuntime({ sendHbar }));
    const input = await screen.findByPlaceholderText("Beta — unaudited. Don't use for sensitive information.");
    await user.type(input, "secret for 5678");
    await user.click(screen.getByRole("link", { name: "0.0.9999" }));
    expect(await screen.findByRole("region", { name: "Chat with 0.0.9999" })).toBeInTheDocument();
    expect(screen.getByPlaceholderText("Beta — unaudited. Don't use for sensitive information.")).toHaveValue("");

    await user.click(screen.getByRole("link", { name: "0.0.5678" }));
    await user.click(screen.getByRole("button", { name: /composer actions/i }));
    await user.click(screen.getByRole("menuitem", { name: /send payment/i }));
    await user.click(screen.getByRole("button", { name: /increase amount/i }));
    expect(screen.getByText("2 ℏ")).toBeInTheDocument();
    await user.click(screen.getByRole("link", { name: "0.0.9999" }));
    expect(await screen.findByRole("region", { name: "Chat with 0.0.9999" })).toBeInTheDocument();
    expect(screen.getByPlaceholderText("Beta — unaudited. Don't use for sensitive information.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^send ℏ$/i })).not.toBeInTheDocument();
    expect(sendHbar).not.toHaveBeenCalled();
  });

  it("B2: switching groups or channels resets the draft", async () => {
    const user = userEvent.setup();
    const { unmount } = renderApp("/groups/group-1", composerRuntime({ kind: "group" }));
    const groupInput = await screen.findByPlaceholderText("Beta — unaudited. Don't use for sensitive information.");
    await user.type(groupInput, "secret group draft");
    await user.click(screen.getByRole("link", { name: /Other crew/i }));
    expect(await screen.findByRole("region", { name: "Group Other crew" })).toBeInTheDocument();
    expect(screen.getByPlaceholderText("Beta — unaudited. Don't use for sensitive information.")).toHaveValue("");
    unmount();

    renderApp("/servers/server-1/channel-1", composerRuntime({ kind: "channel" }));
    const channelInput = await screen.findByPlaceholderText("Beta — unaudited. Don't use for sensitive information.");
    await user.type(channelInput, "secret channel draft");
    await user.click(screen.getByRole("link", { name: "#random" }));
    expect(await screen.findByRole("region", { name: "Channel random" })).toBeInTheDocument();
    expect(screen.getByPlaceholderText("Beta — unaudited. Don't use for sensitive information.")).toHaveValue("");
  });

  it("B3: double-clicking Send ℏ submits only one transfer", async () => {
    const user = userEvent.setup();
    let release: (() => void) | undefined;
    const sendHbar = vi.fn(
      (_peer: string, tinybars: bigint) =>
        new Promise<{ transactionId: string; tinybars: bigint }>((resolve) => {
          release = () => resolve({ transactionId: "0.0.1@1.0", tinybars });
        }),
    );
    renderApp("/chats/0.0.5678", composerRuntime({ sendHbar }));
    await screen.findByPlaceholderText("Beta — unaudited. Don't use for sensitive information.");
    await user.click(screen.getByRole("button", { name: /composer actions/i }));
    await user.click(screen.getByRole("menuitem", { name: /send payment/i }));
    const send = screen.getByRole("button", { name: /^send ℏ$/i });
    fireEvent.click(send);
    fireEvent.click(send);
    fireEvent.click(send);
    expect(sendHbar).toHaveBeenCalledTimes(1);
    release?.();
    await waitFor(() => expect(screen.queryByRole("button", { name: /^send ℏ$/i })).not.toBeInTheDocument());
  });

  it("restores attachment upload progress and moves focus into the + menu", async () => {
    const user = userEvent.setup();
    const sendAttachment = vi.fn(async (_target, _file, onProgress?: (ratio: number) => void) => {
      onProgress?.(0.4);
      return { from: "0.0.1234" };
    });
    renderApp("/chats/0.0.5678", composerRuntime({ sendAttachment }));
    await screen.findByPlaceholderText("Beta — unaudited. Don't use for sensitive information.");
    await user.click(screen.getByRole("button", { name: /composer actions/i }));
    expect(screen.getByRole("menuitem", { name: /attach files/i })).toHaveFocus();
    const file = new File([new Uint8Array([1, 2, 3])], "note.txt", { type: "text/plain" });
    await user.upload(screen.getByLabelText("Attach encrypted file"), file);
    expect(await screen.findByLabelText("Attachment upload progress")).toBeInTheDocument();
  });

  it("clarifies invalid HBAR strings and clamps the stepper at the wallet balance", async () => {
    expect(parseHbarToTinybars(".")).toEqual({ ok: false, message: "Enter a valid HBAR amount." });
    expect(parseHbarToTinybars("0.")).toEqual({ ok: false, message: "Enter a valid HBAR amount." });
    expect(parseHbarToTinybars(".5")).toEqual({ ok: false, message: "Enter a valid HBAR amount." });
    expect(parseHbarToTinybars("1.000000001")).toMatchObject({
      ok: false,
      message: "Enter an HBAR amount with at most 8 decimal places.",
    });

    const user = userEvent.setup();
    renderApp("/chats/0.0.5678", composerRuntime({ tinybars: 250_000_000n }));
    await screen.findByPlaceholderText("Beta — unaudited. Don't use for sensitive information.");
    await user.click(screen.getByRole("button", { name: /composer actions/i }));
    await user.click(screen.getByRole("menuitem", { name: /send payment/i }));
    await user.click(screen.getByRole("button", { name: /increase amount/i }));
    await user.click(screen.getByRole("button", { name: /increase amount/i }));
    expect(screen.getByText("2.5 ℏ", { selector: ".pay-amt" })).toBeInTheDocument();
  });
});
