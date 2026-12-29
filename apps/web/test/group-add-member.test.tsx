import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppRuntime } from "../src/adapters/runtime.js";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { GroupInvitePanel } from "../src/components/GroupInvitePanel.js";
import { RuntimeProvider } from "../src/components/RuntimeProvider.js";
import { EVM_ACCOUNT_MESSAGE, INVALID_ACCOUNT_MESSAGE } from "../src/lib/account.js";
import { bookmarkFriend, EMPTY_FRIEND_REQUESTS } from "../src/lib/friends.js";
import type { GroupRecord } from "../src/lib/groups.js";
import { useSession } from "../src/state/session.js";

const group: GroupRecord = {
  id: "founders",
  name: "Founders chat",
  topicId: "0.0.8002",
  owner: "0.0.9690555",
  members: ["0.0.9690555"],
  kind: "group",
};

function setup(apiUrl: string | null = null) {
  const addGroupMembers = vi.fn(async () => group);
  const pending: string[] = [];
  const listPendingGroupMembers = vi.fn(() => [...pending]);
  const invite = {
    code: "abcdefghijklmnopqrstuv",
    serverId: "",
    conversationId: group.id,
    createdBy: group.owner,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 86400000).toISOString(),
  };
  const createGroupInvite = vi.fn(async () => ({
    invite,
    url: "https://app.usegram.app/i/abcdefghijklmnopqrstuv",
  }));
  const runtime = {
    apiUrl,
    profileProviders: [],
    chat: { addGroupMembers, createGroupInvite, listPendingGroupMembers },
  } as unknown as AppRuntime;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <RuntimeProvider runtime={runtime}>
          <GroupInvitePanel group={group} accountId={group.owner} />
        </RuntimeProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  const input = screen.getByLabelText("Add group member account ID") as HTMLInputElement;
  const add = screen.getByRole("button", { name: "Add member" });
  const link = screen.getByRole("button", { name: "Create invite link" });
  return { ...view, input, add, link, addGroupMembers, createGroupInvite, pending };
}

beforeEach(() => {
  localStorage.clear();
  useSession.getState().reset();
  useSession.getState().setSession(createMemorySession({ accountId: group.owner }));
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("null", { status: 404 })),
  );
});

const PEER = "0.0.10857167";

function walletResponse(account = PEER, handle = "alice.hbar") {
  return new Response(JSON.stringify({ wallet: { account, onGram: true, handle } }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function addFriend(id = PEER, nickname = "Alice") {
  bookmarkFriend(group.owner, id, { nickname });
}

describe("group Add member", () => {
  it("adds the visible account and clears the input only after success", async () => {
    const t = setup();
    const user = userEvent.setup();
    let finish!: () => void;
    t.addGroupMembers.mockImplementationOnce(
      () =>
        new Promise<GroupRecord>((resolve) => {
          finish = () => resolve(group);
        }),
    );
    await user.type(t.input, PEER);
    expect(t.input).toHaveValue(PEER);
    await user.click(t.add);
    expect(t.addGroupMembers).toHaveBeenCalledWith(group.id, [PEER], { allowPending: true });
    expect(t.input).toHaveValue(PEER);
    await act(async () => finish());
    expect(t.input).toHaveValue("");
    expect(screen.getByRole("status")).toHaveTextContent("Added " + PEER + ".");
  });

  it("submits the value visible in the input when mobile input missed the change event", async () => {
    const t = setup();
    fireEvent.compositionStart(t.input);
    t.input.value = PEER;
    fireEvent.submit(t.input.form!);
    await waitFor(() => expect(t.addGroupMembers).toHaveBeenCalledWith(group.id, [PEER], { allowPending: true }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("does not show a validation error when Add member is tapped again after success", async () => {
    const t = setup();
    const user = userEvent.setup();
    await user.type(t.input, PEER);
    await user.click(t.add);
    await user.click(t.add);
    expect(t.addGroupMembers).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(INVALID_ACCOUNT_MESSAGE)).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Added " + PEER + ".");
  });

  it.each([
    ["surrounding whitespace", "\u00a0 0.0.10857167 \n"],
    ["zero-width characters", "\u200b0.0.\u200d1085\ufeff7167\u2060"],
    ["directional marks", "\u200e0.0.10857167\u200f"],
    ["full-width characters", "０．０．１０８５７１６７"],
    ["Unicode dots", "0。0。10857167"],
    ["Arabic-Indic digits", "٠.٠.١٠٨٥٧١٦٧"],
    ["a duplicated prefix", "0.0.0.0.10857167"],
    ["duplicated prefixes with whitespace", "0.0. 0.0. 10857167"],
    ["bare account number", "10857167"],
  ])("normalizes %s", async (_name, value) => {
    const t = setup();
    fireEvent.change(t.input, { target: { value } });
    fireEvent.submit(t.input.form!);
    await waitFor(() => expect(t.addGroupMembers).toHaveBeenCalledWith(group.id, [PEER], { allowPending: true }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("reuses the smart prefix and mobile keyboard attributes", async () => {
    const t = setup();
    const user = userEvent.setup();
    expect(t.input).toHaveAttribute("inputmode", "decimal");
    expect(t.input).toHaveAttribute("autocapitalize", "off");
    expect(t.input).toHaveAttribute("autocorrect", "off");
    expect(t.input).toHaveAttribute("spellcheck", "false");
    await user.click(t.input);
    expect(t.input).toHaveValue("0.0.");
    await user.paste(PEER);
    expect(t.input).toHaveValue(PEER);
    await user.tab();
    await user.clear(t.input);
    await user.tab();
    expect(t.input).toHaveValue("");
  });

  it.each([
    "0x52908400098527886E0F7030069857D2E4169EE7",
    "0.0.0.0.0x52908400098527886E0F7030069857D2E4169EE7",
    "０ｘ５２９０８４０００９８５２７８８６Ｅ０Ｆ７０３００６９８５７Ｄ２Ｅ４１６９ＥＥ７",
  ])("rejects EVM address %s", async (value) => {
    const t = setup("https://gram.test");
    fireEvent.change(t.input, { target: { value } });
    await userEvent.setup().click(t.add);
    expect(screen.getByRole("alert")).toHaveTextContent(EVM_ACCOUNT_MESSAGE);
    expect(t.addGroupMembers).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(t.input.value).not.toBe("");
  });

  it("resolves name.hbar through the existing wallet directory", async () => {
    const fetchMock = vi.fn(async () => walletResponse());
    vi.stubGlobal("fetch", fetchMock);
    const t = setup("https://gram.test");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Use letter keyboard for names" }));
    expect(t.input).toHaveAttribute("inputmode", "text");
    expect(t.input).toHaveValue("");
    await user.type(t.input, "Alice.hbar");
    await user.click(t.add);
    await waitFor(() => expect(t.addGroupMembers).toHaveBeenCalledWith(group.id, [PEER], { allowPending: true }));
    expect(fetchMock).toHaveBeenCalledWith(
      "https://gram.test/v1/explore/wallets/alice.hbar",
      expect.anything(),
    );
  });

  it("keeps an unknown name and reports that it could not be found", async () => {
    const t = setup("https://gram.test");
    fireEvent.change(t.input, { target: { value: "unknown.hbar" } });
    await userEvent.setup().click(t.add);
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not find unknown.hbar");
    expect(t.input).toHaveValue("unknown.hbar");
    expect(t.addGroupMembers).not.toHaveBeenCalled();
  });

  it("does not add a directory result that is an EVM address", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => walletResponse("0x52908400098527886E0F7030069857D2E4169EE7")),
    );
    const t = setup("https://gram.test");
    fireEvent.change(t.input, { target: { value: "alice.hbar" } });
    fireEvent.submit(t.input.form!);
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(t.addGroupMembers).not.toHaveBeenCalled();
  });

  it("aborts name resolution when the signed-in account changes", async () => {
    let finish!: (response: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            finish = resolve;
          }),
      ),
    );
    const t = setup("https://gram.test");
    fireEvent.change(t.input, { target: { value: "alice.hbar" } });
    fireEvent.submit(t.input.form!);
    await waitFor(() => expect(finish).toBeTypeOf("function"));
    act(() => {
      useSession.getState().setSession(createMemorySession({ accountId: "0.0.3000" }));
    });
    await act(async () => finish(walletResponse()));
    expect(t.addGroupMembers).not.toHaveBeenCalled();
  });

  it("adds a friend by nickname", async () => {
    addFriend();
    const t = setup();
    fireEvent.change(t.input, { target: { value: "alice" } });
    await userEvent.setup().click(t.add);
    await waitFor(() => expect(t.addGroupMembers).toHaveBeenCalledWith(group.id, [PEER], { allowPending: true }));
  });

  it("shows matching friend suggestions and fills the input when selected", async () => {
    addFriend();
    addFriend("0.0.2222", "Bob");
    bookmarkFriend("0.0.3000", "0.0.9999", { nickname: "Alice private" });
    const t = setup();
    const user = userEvent.setup();
    await user.click(t.input);
    await user.paste("ali");
    const list = screen.getByRole("listbox", { name: "Friend suggestions" });
    expect(within(list).getAllByRole("option")).toHaveLength(1);
    expect(list).toHaveTextContent("Alice");
    expect(list).not.toHaveTextContent("Bob");
    expect(screen.queryByText("Alice private")).not.toBeInTheDocument();
    await user.click(within(list).getByRole("option"));
    expect(t.input).toHaveValue(PEER);
    expect(t.addGroupMembers).not.toHaveBeenCalled();
    await user.click(t.add);
    expect(t.addGroupMembers).toHaveBeenCalledWith(group.id, [PEER], { allowPending: true });
  });

  it("suggests server friends by account number and supports keyboard selection", async () => {
    useSession.getState().setFriendRequests({
      ...EMPTY_FRIEND_REQUESTS,
      friends: [
        {
          fromAccount: group.owner,
          toAccount: PEER,
          createdAt: "",
          updatedAt: "",
        } as (typeof EMPTY_FRIEND_REQUESTS.friends)[number],
      ],
    });
    const t = setup();
    const user = userEvent.setup();
    await user.type(t.input, "1085");
    expect(screen.getByRole("option")).toHaveTextContent(PEER);
    await user.keyboard("{ArrowDown}{Enter}");
    expect(t.input).toHaveValue(PEER);
    expect(t.addGroupMembers).not.toHaveBeenCalled();
  });

  it("shows validation only after submit and clears it when the user edits", async () => {
    const t = setup();
    const user = userEvent.setup();
    await user.type(t.input, "!!!");
    await user.tab();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await user.click(t.add);
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(t.input).toHaveValue("!!!");
    await user.type(t.input, "a");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(t.addGroupMembers).not.toHaveBeenCalled();
  });

  it("keeps the input when adding the member fails", async () => {
    const t = setup();
    t.addGroupMembers.mockRejectedValueOnce(new Error("That account has no verified binding."));
    fireEvent.change(t.input, { target: { value: PEER } });
    await userEvent.setup().click(t.add);
    expect(await screen.findByRole("alert")).toHaveTextContent("no verified binding");
    expect(t.input).toHaveValue(PEER);
  });

  it.each(["", "!!!"])(
    "creates an invite link without validating the member input (%j)",
    async (value) => {
      const t = setup();
      const user = userEvent.setup();
      fireEvent.change(t.input, { target: { value } });
      await user.click(t.link);
      expect(await screen.findByText(/abcdefghijklmnopqrstuv/)).toBeInTheDocument();
      expect(t.createGroupInvite).toHaveBeenCalledWith(group.id);
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(t.addGroupMembers).not.toHaveBeenCalled();
      expect(t.input.value).toBe(value);
    },
  );

  it("clears a previous member error when creating an invite link", async () => {
    const t = setup();
    const user = userEvent.setup();
    await user.click(t.add);
    expect(screen.getByRole("alert")).toHaveTextContent(INVALID_ACCOUNT_MESSAGE);
    t.createGroupInvite.mockRejectedValueOnce(new Error(INVALID_ACCOUNT_MESSAGE));
    await user.click(t.link);
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not create an invite link.");
    expect(screen.queryByText(INVALID_ACCOUNT_MESSAGE)).not.toBeInTheDocument();
    await user.click(t.link);
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  });

  it("shows a friendly pending status when the member has no KeyPackage yet", async () => {
    const t = setup();
    t.addGroupMembers.mockImplementation(async () => {
      t.pending.push(PEER);
      return group;
    });
    fireEvent.change(t.input, { target: { value: PEER } });
    await userEvent.setup().click(t.add);
    expect(
      await screen.findByText(PEER + ": Invited — joins when they next open Gram"),
    ).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("list", { name: "Pending invites" })).toHaveTextContent(PEER);
  });

  it("folds the name/friend keyboard switch into the input", () => {
    setup();
    expect(screen.queryByRole("button", { name: "Enter name or friend" })).toBeNull();
    const toggle = screen.getByRole("button", { name: "Use letter keyboard for names" });
    expect(toggle).toHaveTextContent("ABC");
    fireEvent.click(toggle);
    expect(screen.getByRole("button", { name: "Use number keyboard" })).toHaveTextContent("123");
    expect(screen.getByLabelText("Add group member account ID")).toHaveAttribute("inputmode", "text");
  });
});
