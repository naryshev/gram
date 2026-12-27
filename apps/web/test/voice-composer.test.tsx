import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { MISSING_BLOB_STORE_NOTICE } from "../src/lib/config.js";
import { useSession } from "../src/state/session.js";
import { composerRuntime } from "./composer-runtime.js";

class FakeMediaRecorder {
  static isTypeSupported(type: string) {
    return type === "audio/webm" || type === "audio/mp4";
  }
  state: "inactive" | "recording" = "inactive";
  mimeType: string;
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  stream: MediaStream;
  constructor(stream: MediaStream, options?: { mimeType?: string }) {
    this.stream = stream;
    this.mimeType = options?.mimeType ?? "audio/webm";
  }
  start() {
    this.state = "recording";
  }
  stop() {
    this.state = "inactive";
    this.ondataavailable?.({ data: new Blob([new Uint8Array(32)], { type: this.mimeType }) });
    this.onstop?.();
  }
}

function renderApp(runtime = composerRuntime()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/chats/0.0.5678"]}>
        <App runtime={runtime} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("voice message recording", () => {
  const tracks = [{ stop: vi.fn() }];

  beforeEach(() => {
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
    vi.stubGlobal("navigator", {
      ...navigator,
      mediaDevices: {
        getUserMedia: vi.fn(async () => ({ getTracks: () => tracks })),
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("records with a live timer, can cancel, and can stop-and-send", async () => {
    const user = userEvent.setup();
    const sendAttachment = vi.fn(async (_target, file: File) => ({
      from: "0.0.1234",
      attachment: {
        v: 1 as const,
        t: "attach" as const,
        id: "voice-1",
        blob: "abcdefghijklmnopqrstuv",
        key: "aa",
        nonce: "bb",
        ct_sha256: "cc",
        size: file.size,
        mime: file.type,
        name: file.name,
      },
    }));
    renderApp(composerRuntime({ sendAttachment }));
    await screen.findByPlaceholderText("Message 0.0.5678");
    await user.click(screen.getByRole("button", { name: /record voice message/i }));
    expect(await screen.findByText("0:00")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^cancel$/i })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /^cancel$/i }));
    expect(screen.getByPlaceholderText("Message 0.0.5678")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /record voice message/i }));
    await user.click(screen.getByRole("button", { name: /stop & send/i }));
    await waitFor(() => expect(sendAttachment).toHaveBeenCalled());
    const file = sendAttachment.mock.calls[0]?.[1] as File;
    expect(file.type).toMatch(/^audio\//);
    expect(await screen.findByText(/voice/i)).toBeInTheDocument();
  });

  it("starts recording from the + menu", async () => {
    const user = userEvent.setup();
    renderApp();
    await screen.findByPlaceholderText("Message 0.0.5678");
    await user.click(screen.getByRole("button", { name: /composer actions/i }));
    await user.click(screen.getByRole("menuitem", { name: /record voice message/i }));
    expect(await screen.findByText("0:00")).toBeInTheDocument();
  });

  it("shows an honest error when the microphone is denied", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("navigator", {
      ...navigator,
      mediaDevices: {
        getUserMedia: vi.fn(async () => {
          throw new DOMException("Permission denied", "NotAllowedError");
        }),
      },
    });
    renderApp();
    await screen.findByPlaceholderText("Message 0.0.5678");
    await user.click(screen.getByRole("button", { name: /record voice message/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/microphone permission was denied/i);
  });

  it("shows an honest error when MediaRecorder is unsupported", async () => {
    const user = userEvent.setup();
    vi.stubGlobal("MediaRecorder", undefined);
    renderApp();
    await screen.findByPlaceholderText("Message 0.0.5678");
    await user.click(screen.getByRole("button", { name: /record voice message/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/not supported/i);
  });

  it("shows the blob-store notice when live VITE_GRAM_BLOB_ENDPOINT is unset", async () => {
    const user = userEvent.setup();
    renderApp(composerRuntime({ blobConfigured: false }));
    await screen.findByPlaceholderText("Message 0.0.5678");
    await user.click(screen.getByRole("button", { name: /record voice message/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(MISSING_BLOB_STORE_NOTICE);
  });

  it("renders audio attachments with inline controls and a download option", async () => {
    const user = userEvent.setup();
    useSession.getState().appendMessage("0.0.5678", {
      from: "0.0.5678",
      attachment: {
        v: 1,
        t: "attach",
        id: "voice-2",
        blob: "abcdefghijklmnopqrstuv",
        key: "aa",
        nonce: "bb",
        ct_sha256: "cc",
        size: 32,
        mime: "audio/webm",
        name: "voice-message.webm",
      },
    });
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:voice");
    const { unmount } = renderApp();
    expect(await screen.findByText("voice-message.webm")).toBeInTheDocument();
    await waitFor(() => {
      expect(document.querySelector("audio[controls]")).not.toBeNull();
    });
    expect(screen.getByRole("button", { name: /download/i })).toBeInTheDocument();
    unmount();
    expect(create).toHaveBeenCalled();
    expect(revoke).toHaveBeenCalledWith("blob:voice");
    void user;
  });
});
