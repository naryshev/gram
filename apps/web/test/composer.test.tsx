import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { createMemorySession } from "../src/adapters/hedera-session.js";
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

describe("unified message composer", () => {
  beforeEach(() => {
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  it("renders a single pill composer in DMs with payment in the + menu", async () => {
    const user = userEvent.setup();
    renderApp("/chats/0.0.5678");
    expect(await screen.findByPlaceholderText("Beta — unaudited. Don't use for sensitive information.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /attach file/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /send 1 hbar/i })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /composer actions/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /record voice message/i })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /send message/i })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /composer actions/i }));
    expect(screen.getByRole("menuitem", { name: /attach files/i })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /send payment/i })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: /record voice message/i })).not.toBeInTheDocument();
  });

  it("hides Send payment in groups and channels", async () => {
    const user = userEvent.setup();
    const { unmount } = renderApp("/groups/group-1", composerRuntime({ kind: "group" }));
    expect(await screen.findByPlaceholderText("Beta — unaudited. Don't use for sensitive information.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /composer actions/i }));
    expect(screen.getByRole("menuitem", { name: /attach files/i })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: /send payment/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: /record voice message/i })).not.toBeInTheDocument();
    unmount();

    renderApp("/servers/server-1/channel-1", composerRuntime({ kind: "channel" }));
    expect(await screen.findByPlaceholderText("Beta — unaudited. Don't use for sensitive information.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /composer actions/i }));
    expect(screen.queryByRole("menuitem", { name: /send payment/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: /record voice message/i })).not.toBeInTheDocument();
  });

  it("closes the + menu on Escape and click-outside", async () => {
    const user = userEvent.setup();
    renderApp("/chats/0.0.5678");
    await screen.findByPlaceholderText("Beta — unaudited. Don't use for sensitive information.");
    await user.click(screen.getByRole("button", { name: /composer actions/i }));
    expect(screen.getByRole("menu")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /composer actions/i }));
    expect(screen.getByRole("menu")).toBeInTheDocument();
    await user.click(screen.getByRole("log", { name: /messages/i }));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("submits DM text with Enter", async () => {
    const user = userEvent.setup();
    const sendText = vi.fn(async () => undefined);
    const runtime = composerRuntime();
    runtime.chat.sendText = sendText;
    renderApp("/chats/0.0.5678", runtime);
    const input = await screen.findByLabelText("Message");
    await user.type(input, "hello composer{Enter}");
    expect(sendText).toHaveBeenCalledWith("0.0.5678", "hello composer", expect.any(String));
  });
});
