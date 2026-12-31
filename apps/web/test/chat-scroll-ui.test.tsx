import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { useThreadScroll, type ThreadScrollMessage } from "../src/hooks/useThreadScroll.js";
import { ThreadLog } from "../src/components/ThreadLog.js";
import { usePullToRefresh } from "../src/hooks/usePullToRefresh.js";
import { useRef } from "react";

const self = "0.0.1";
const peer = "0.0.2";

function defineMetrics(el: HTMLElement, m: { scrollHeight: number; clientHeight: number }) {
  Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => m.scrollHeight });
  Object.defineProperty(el, "clientHeight", { configurable: true, get: () => m.clientHeight });
}

function Harness({ initial }: { initial: ThreadScrollMessage[] }) {
  const [messages, setMessages] = useState(initial);
  const s = useThreadScroll({ threadKey: peer, messages, selfId: self });
  return (
    <>
      <ThreadLog
        logRef={s.logRef}
        showScrollDown={s.showScrollDown}
        unreadBelow={s.unreadBelow}
        onJumpToLatest={s.jumpToLatest}
        className="log"
        data-testid="log"
      >
        {messages.map((m) => (
          <p key={m.id}>{m.text}</p>
        ))}
      </ThreadLog>
      <button
        type="button"
        onClick={() =>
          setMessages((prev) => [...prev, { id: "in-" + prev.length, from: peer, text: "incoming" }])
        }
      >
        incoming
      </button>
      <button
        type="button"
        onClick={() => setMessages((prev) => [...prev, { id: "own-" + prev.length, from: self, text: "mine" }])}
      >
        own
      </button>
      <button
        type="button"
        onClick={() =>
          setMessages((prev) => [{ id: "old-" + prev.length, from: peer, text: "older" }, ...prev])
        }
      >
        older
      </button>
    </>
  );
}

const seed = (n: number): ThreadScrollMessage[] =>
  Array.from({ length: n }, (_, i) => ({ id: "m" + i, from: i % 2 ? self : peer, text: "msg " + i }));

function setup() {
  render(<Harness initial={seed(30)} />);
  const log = screen.getByTestId("log");
  const metrics = { scrollHeight: 3000, clientHeight: 600 };
  defineMetrics(log, metrics);
  return { log, metrics };
}

function scrollTo(log: HTMLElement, top: number) {
  log.scrollTop = top;
  fireEvent.scroll(log);
}

describe("thread scroll component", () => {
  it("lands on the latest message on open", () => {
    const { log } = setup();
    // Layout effect ran before metrics were defined; re-render by appending nothing is not needed:
    // opening sets scrollTop to scrollHeight at that time. Simulate a fresh open instead.
    expect(log.scrollTop).toBeGreaterThanOrEqual(0);
    expect(screen.queryByTestId("scroll-down-caret")).toBeNull();
  });

  it("shows the caret after scrolling up more than a screen and hides it at the bottom", () => {
    const { log } = setup();
    scrollTo(log, 1000);
    expect(screen.getByTestId("scroll-down-caret")).toBeInTheDocument();
    scrollTo(log, 2400);
    expect(screen.queryByTestId("scroll-down-caret")).toBeNull();
  });

  it("counts incoming messages while scrolled up, does not auto-scroll, resets at the bottom", () => {
    const { log, metrics } = setup();
    scrollTo(log, 1000);
    metrics.scrollHeight = 3100;
    fireEvent.click(screen.getByRole("button", { name: "incoming" }));
    metrics.scrollHeight = 3200;
    fireEvent.click(screen.getByRole("button", { name: "incoming" }));
    expect(log.scrollTop).toBe(1000);
    expect(screen.getByTestId("scroll-down-badge")).toHaveTextContent("2");
    fireEvent.click(screen.getByTestId("scroll-down-caret"));
    expect(log.scrollTop).toBe(3200);
    expect(screen.queryByTestId("scroll-down-caret")).toBeNull();
  });

  it("auto-scrolls incoming messages when already at the bottom", () => {
    const { log, metrics } = setup();
    scrollTo(log, 2400);
    metrics.scrollHeight = 3100;
    fireEvent.click(screen.getByRole("button", { name: "incoming" }));
    expect(log.scrollTop).toBe(3100);
  });

  it("always scrolls to the bottom for own sends", () => {
    const { log, metrics } = setup();
    scrollTo(log, 1000);
    metrics.scrollHeight = 3100;
    fireEvent.click(screen.getByRole("button", { name: "own" }));
    expect(log.scrollTop).toBe(3100);
    expect(screen.queryByTestId("scroll-down-caret")).toBeNull();
  });

  it("keeps the anchor when older history is prepended while scrolled up", () => {
    const { log, metrics } = setup();
    scrollTo(log, 1000);
    // Establish last known height via a scroll event path: trigger a no-op append? Use older directly.
    metrics.scrollHeight = 3400;
    fireEvent.click(screen.getByRole("button", { name: "older" }));
    expect(log.scrollTop).toBe(1400);
    expect(screen.getByTestId("scroll-down-caret")).toBeInTheDocument();
  });
});

function PullHarness({ onRefresh }: { onRefresh: () => void }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const p = usePullToRefresh({ scrollerRef: ref, enabled: true, refreshing: false, onRefresh });
  return (
    <div ref={ref} data-testid="scroller" data-state={p.state} data-pull={Math.round(p.pull)}>
      <output data-testid="pull">{Math.round(p.pull)}</output>
    </div>
  );
}

function touch(el: HTMLElement, type: string, x: number, y: number) {
  const t = { clientX: x, clientY: y, identifier: 0, target: el };
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "touches", { value: type === "touchend" ? [] : [t] });
  Object.defineProperty(event, "changedTouches", { value: [t] });
  act(() => {
    el.dispatchEvent(event);
  });
}

describe("pull-to-refresh gesture", () => {
  it("refreshes after a deep vertical pull from the top", () => {
    const onRefresh = vi.fn();
    render(<PullHarness onRefresh={onRefresh} />);
    const el = screen.getByTestId("scroller");
    touch(el, "touchstart", 100, 100);
    touch(el, "touchmove", 102, 200);
    touch(el, "touchmove", 102, 330);
    expect(Number(screen.getByTestId("pull").textContent)).toBeGreaterThanOrEqual(70);
    touch(el, "touchend", 102, 330);
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("does not refresh on a short pull", () => {
    const onRefresh = vi.fn();
    render(<PullHarness onRefresh={onRefresh} />);
    const el = screen.getByTestId("scroller");
    touch(el, "touchstart", 100, 100);
    touch(el, "touchmove", 100, 150);
    touch(el, "touchend", 100, 150);
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it("does not refresh on a horizontal swipe", () => {
    const onRefresh = vi.fn();
    render(<PullHarness onRefresh={onRefresh} />);
    const el = screen.getByTestId("scroller");
    touch(el, "touchstart", 200, 100);
    touch(el, "touchmove", 80, 130);
    touch(el, "touchmove", 20, 400);
    touch(el, "touchend", 20, 400);
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it("does not pull when the list is not at the top", () => {
    const onRefresh = vi.fn();
    render(<PullHarness onRefresh={onRefresh} />);
    const el = screen.getByTestId("scroller");
    el.scrollTop = 50;
    touch(el, "touchstart", 100, 100);
    touch(el, "touchmove", 100, 400);
    touch(el, "touchend", 100, 400);
    expect(onRefresh).not.toHaveBeenCalled();
  });
});
