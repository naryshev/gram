import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { BETA_BANNER_COPY } from "../src/components/BetaBanner.js";
import { createInviteRecord, upsertServer } from "../src/lib/servers.js";
import { useSession } from "../src/state/session.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

function signedInRuntime(kind: "dm" | "group" | "channel" = "dm") {
  const runtime = composerRuntime({ kind });
  runtime.profileProviders = [
    {
      id: "hashpack",
      walletName: "HashPack",
      async getProfile(accountId: string) {
        if (accountId === "0.0.1234") {
          return {
            accountId,
            displayName: "wunno.hbar",
            avatarUrl: null,
            bio: null,
            sourceWallet: "HashPack",
          };
        }
        if (accountId === "0.0.5678") {
          return {
            accountId,
            displayName: "maya.hbar",
            avatarUrl: null,
            bio: null,
            sourceWallet: "HashPack",
          };
        }
        return null;
      },
    },
  ];
  return runtime;
}

describe("floating 3-pane shell", () => {
  beforeEach(() => {
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  it("does not render a Gram logo or wordmark in the app shell", async () => {
    renderApp("/chats/0.0.1234", signedInRuntime());
    expect(await screen.findByText(BETA_BANNER_COPY)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /^gram$/i })).not.toBeInTheDocument();
    expect(document.querySelector(".logo")).toBeNull();
    expect(document.querySelector(".topbar")).toBeNull();
    const shell = document.querySelector(".split-shell");
    expect(shell).not.toBeNull();
    expect(shell?.textContent ?? "").not.toMatch(/^\s*Gram\s*$/);
  });

  it("anchors a compact verified profile footer with Settings in the left card", async () => {
    const user = userEvent.setup();
    renderApp("/chats/0.0.1234", signedInRuntime());
    const footer = await screen.findByTestId("profile-footer");
    await user.click(within(footer).getByRole("button", { name: "Your profile" }));
    const dialog = await screen.findByRole("dialog", { name: /profile/i });
    expect(await within(dialog).findByText("wunno.ħ")).toBeInTheDocument();
    expect(within(dialog).getByLabelText("Verified")).toBeInTheDocument();
    expect(dialog).toHaveTextContent("0.0.1234");
    expect(dialog).not.toHaveTextContent("Verified account");
    expect(dialog).not.toHaveTextContent("HashPack profile · display only");
    expect(
      screen.getByRole("navigation", { name: "App" }).querySelector('[aria-label="Settings"]'),
    ).toHaveAttribute("href", "/settings");
  });

  it("shows Home and Connect as a segmented pill with sidebar search", async () => {
    renderApp("/chats/0.0.1234", signedInRuntime());
    const nav = await screen.findByRole("navigation", { name: "App" });
    expect(within(nav).getByRole("link", { name: "Chats" })).toBeInTheDocument();
    expect(within(nav).getByRole("link", { name: "Connect" })).toBeInTheDocument();
    expect(nav).not.toHaveTextContent("Servers");
    expect(screen.getByLabelText("Search chats or 0.0.x")).toBeInTheDocument();
    expect(screen.getAllByText("Saved Notes · You").length).toBeGreaterThan(0);
  });

  it("filters Home threads from the sidebar search", async () => {
    const user = userEvent.setup();
    useSession.getState().openThread("0.0.5678");
    renderApp("/chats/0.0.1234", signedInRuntime("group"));
    expect(await screen.findByRole("link", { name: /maya\.ħ|0\.0\.5678/ })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Crew/ })).toBeInTheDocument();
    await user.type(screen.getByLabelText("Search chats or 0.0.x"), "Crew");
    expect(screen.getByRole("link", { name: /Crew/ })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /maya\.ħ|0\.0\.5678/ })).not.toBeInTheDocument();
  });

  it("opens a 1:1 DM inspector with Media, Files, Payments, Friend bookmark, and notifications", async () => {
    const user = userEvent.setup();
    useSession.getState().openThread("0.0.5678");
    useSession.getState().appendMessage("0.0.5678", {
      from: "0.0.5678",
      attachment: {
        v: 1,
        t: "attach",
        id: "att-1",
        blob: "abcdefghijklmnopqrstuv",
        key: "aa",
        nonce: "bb",
        ct_sha256: "cc",
        size: 12,
        mime: "image/png",
        name: "photo.png",
      },
    });
    useSession.getState().appendMessage("0.0.5678", { from: "0.0.1234", amount: "15" });
    renderApp("/chats/0.0.5678", signedInRuntime());
    await user.click(await screen.findByRole("button", { name: "Conversation details" }));

    const inspector = await screen.findByRole("complementary", { name: "Conversation inspector" });
    expect(within(inspector).getByRole("tab", { name: "Media" })).toBeInTheDocument();
    expect(within(inspector).getByRole("tab", { name: "Files" })).toBeInTheDocument();
    expect(within(inspector).getByRole("tab", { name: "Payments" })).toBeInTheDocument();
    expect(within(inspector).queryByRole("tab", { name: "Members" })).not.toBeInTheDocument();
    expect(
      within(inspector).getByRole("button", { name: /bookmark friend|unbookmark friend/i }),
    ).toBeInTheDocument();
    expect(within(inspector).getByRole("switch", { name: /notifications/i })).toBeInTheDocument();

    await user.click(within(inspector).getByRole("tab", { name: "Files" }));
    expect(within(inspector).getByText("photo.png")).toBeInTheDocument();
    await user.click(within(inspector).getByRole("tab", { name: "Payments" }));
    expect(within(inspector).getByText(/15 ℏ/)).toBeInTheDocument();

    await user.click(within(inspector).getByRole("button", { name: /bookmark friend/i }));
    expect(
      within(inspector).getByRole("button", { name: /unbookmark friend/i }),
    ).toBeInTheDocument();

    const notifications = within(inspector).getByRole("switch", { name: /notifications/i });
    expect(notifications).toHaveAttribute("aria-checked", "true");
    await user.click(notifications);
    expect(notifications).toHaveAttribute("aria-checked", "false");
  });

  it("collapses and reopens the inspector from the header toggle and close button", async () => {
    const user = userEvent.setup();
    renderApp("/chats/0.0.5678", signedInRuntime());
    expect(
      screen.queryByRole("complementary", { name: "Conversation inspector" }),
    ).not.toBeInTheDocument();
    const details = await screen.findByRole("button", { name: "Conversation details" });
    expect(details).toHaveAttribute("aria-expanded", "false");
    await user.click(details);
    expect(
      await screen.findByRole("complementary", { name: "Conversation inspector" }),
    ).toBeInTheDocument();
    expect(details).toHaveAttribute("aria-expanded", "true");
    await user.click(screen.getByRole("button", { name: "Close inspector" }));
    expect(
      screen.queryByRole("complementary", { name: "Conversation inspector" }),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Conversation details" }));
    expect(
      screen.getByRole("complementary", { name: "Conversation inspector" }),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Conversation details" }));
    expect(
      screen.queryByRole("complementary", { name: "Conversation inspector" }),
    ).not.toBeInTheDocument();
  });

  it("opens a group inspector with Members, Media, Files, Links, and the live member list", async () => {
    const user = userEvent.setup();
    renderApp("/groups/group-1", signedInRuntime("group"));
    await user.click(await screen.findByRole("button", { name: "Conversation details" }));
    const inspector = await screen.findByRole("complementary", { name: "Conversation inspector" });
    expect(within(inspector).getByRole("tab", { name: "Members" })).toBeInTheDocument();
    expect(within(inspector).getByRole("tab", { name: "Media" })).toBeInTheDocument();
    expect(within(inspector).getByRole("tab", { name: "Files" })).toBeInTheDocument();
    expect(within(inspector).getByRole("tab", { name: "Links" })).toBeInTheDocument();
    expect(within(inspector).queryByRole("tab", { name: "Payments" })).not.toBeInTheDocument();
    expect(
      within(inspector).queryByRole("button", { name: /bookmark friend/i }),
    ).not.toBeInTheDocument();
    expect(within(inspector).getByRole("switch", { name: /notifications/i })).toBeInTheDocument();
    expect(within(inspector).getByLabelText("Member list")).toHaveTextContent("0.0.1234");
    expect(within(inspector).getByLabelText("Member list")).toHaveTextContent("0.0.5678");
    await user.click(within(inspector).getByRole("tab", { name: "Links" }));
  });

  it("shows a server channel invite link with a copy button when an invite exists", async () => {
    const user = userEvent.setup();
    const runtime = signedInRuntime("channel");
    const server = runtime.chat.listServers()[0]!;
    upsertServer(server);
    const invite = createInviteRecord(server.id, "0.0.1234");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn(async () => undefined) },
    });
    renderApp("/servers/server-1/channel-1", runtime);
    await user.click(await screen.findByRole("button", { name: "Conversation details" }));
    const inspector = await screen.findByRole("complementary", { name: "Conversation inspector" });
    expect(
      within(inspector).getByText(new RegExp(`app\\.usegram\\.app/i/${invite.code}`)),
    ).toBeInTheDocument();
    await user.click(within(inspector).getByRole("button", { name: /copy invite/i }));
    expect(await within(inspector).findByText(/copied/i)).toBeInTheDocument();
  });

  it("renders confirmed HBAR receipts as payment pills", async () => {
    useSession.getState().appendMessage("0.0.5678", { from: "0.0.1234", amount: "15" });
    renderApp("/chats/0.0.5678", signedInRuntime());
    expect(
      await screen.findByText("15 ℏ sent · Confirmed", { selector: ".pay-receipt" }),
    ).toBeInTheDocument();
  });

  it("does not crash the shell on a malformed percent-encoded chat URL", async () => {
    renderApp("/chats/%E0%A4%A", signedInRuntime());
    expect(await screen.findByText(BETA_BANNER_COPY)).toBeInTheDocument();
    expect(screen.getByRole("navigation", { name: "App" })).toBeInTheDocument();
    expect(
      screen.queryByRole("complementary", { name: "Conversation inspector" }),
    ).not.toBeInTheDocument();
    expect(document.body.textContent ?? "").not.toHaveLength(0);
  });

  it("does not treat a 0x chat route as a verified DM inspector peer", async () => {
    renderApp("/chats/0x52908400098527886E0F7030069857D2E4169EE7", signedInRuntime());
    expect(await screen.findByRole("alert")).toHaveTextContent(/0\.0\.x account IDs only/i);
    expect(
      screen.queryByRole("complementary", { name: "Conversation inspector" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /bookmark friend/i })).not.toBeInTheDocument();
    expect(
      screen.queryByText("0x52908400098527886E0F7030069857D2E4169EE7"),
    ).not.toBeInTheDocument();
  });
});
