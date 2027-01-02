import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { ChatListFilter } from "../state/shell.js";

const FILTERS: Array<{ id: ChatListFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "friends", label: "Friends" },
  { id: "groups", label: "Groups" },
  { id: "communities", label: "Communities" },
  { id: "requests", label: "Requests" },
];

const FADE_SIZE = 24;

export function ChatFilterPills({
  selected,
  onSelect,
  incomingRequestCount,
}: {
  selected: ChatListFilter;
  onSelect: (filter: ChatListFilter) => void;
  incomingRequestCount: number;
}) {
  const rowRef = useRef<HTMLDivElement>(null);
  const [fades, setFades] = useState({ left: false, right: false });
  const drag = useRef<{ id: number; x: number; left: number; moved: boolean } | null>(null);
  const suppressClick = useRef(false);

  const updateFades = useCallback(() => {
    const row = rowRef.current;
    if (!row) return;
    const left = row.scrollLeft > 1;
    const right = row.scrollWidth - row.clientWidth - row.scrollLeft > 1;
    setFades((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, []);

  const revealSelected = useCallback(() => {
    const row = rowRef.current;
    const pill = row?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (!row || !pill) return;
    const box = row.getBoundingClientRect();
    const item = pill.getBoundingClientRect();
    if (pill === row.firstElementChild) {
      row.scrollLeft = 0;
    } else if (pill === row.lastElementChild) {
      row.scrollLeft = Math.max(0, row.scrollWidth - row.clientWidth);
    } else if (item.left < box.left + FADE_SIZE && row.scrollLeft > 0) {
      row.scrollLeft += item.left - box.left - FADE_SIZE;
    } else if (
      item.right > box.right - FADE_SIZE &&
      row.scrollLeft < row.scrollWidth - row.clientWidth - 1
    ) {
      row.scrollLeft += item.right - box.right + FADE_SIZE;
    }
    updateFades();
  }, [updateFades]);

  useLayoutEffect(() => {
    revealSelected();
  }, [selected, incomingRequestCount, revealSelected]);

  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!row) return;
    function onWheel(event: WheelEvent) {
      if (!row || event.ctrlKey) return;
      const max = row.scrollWidth - row.clientWidth;
      if (max <= 1) return;
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? row.clientWidth : 1;
      const dx = event.deltaX * unit;
      const dy = event.deltaY * unit;
      // Horizontal trackpad gestures use native scrolling.
      if (dx !== 0 && Math.abs(dx) >= Math.abs(dy)) return;
      if (dy === 0) return;
      const next = Math.max(0, Math.min(max, row.scrollLeft + dy));
      if (next === row.scrollLeft) return;
      event.preventDefault();
      row.scrollLeft = next;
      updateFades();
    }
    row.addEventListener("wheel", onWheel, { passive: false });
    row.addEventListener("scroll", updateFades, { passive: true });
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(updateFades) : null;
    observer?.observe(row);
    for (const child of row.children) observer?.observe(child);
    window.addEventListener("resize", updateFades);
    updateFades();
    return () => {
      row.removeEventListener("wheel", onWheel);
      row.removeEventListener("scroll", updateFades);
      observer?.disconnect();
      window.removeEventListener("resize", updateFades);
    };
  }, [updateFades]);

  function endDrag() {
    const row = rowRef.current;
    const current = drag.current;
    drag.current = null;
    row?.classList.remove("is-dragging");
    if (row && current?.moved && row.hasPointerCapture?.(current.id)) {
      row.releasePointerCapture(current.id);
    }
  }

  return (
    <div
      ref={rowRef}
      className={`filter-pills${fades.left ? " fade-left" : ""}${fades.right ? " fade-right" : ""}`}
      role="group"
      aria-label="Chat filters"
      onPointerDown={(event) => {
        suppressClick.current = false;
        if (event.pointerType !== "mouse" || event.button !== 0) return;
        const row = event.currentTarget;
        if (row.scrollWidth - row.clientWidth <= 1) return;
        drag.current = {
          id: event.pointerId,
          x: event.clientX,
          left: row.scrollLeft,
          moved: false,
        };
      }}
      onPointerMove={(event) => {
        const current = drag.current;
        const row = event.currentTarget;
        if (!current || current.id !== event.pointerId) return;
        const delta = event.clientX - current.x;
        if (!current.moved && Math.abs(delta) > 5) {
          current.moved = true;
          suppressClick.current = true;
          row.classList.add("is-dragging");
          row.setPointerCapture?.(event.pointerId);
        }
        if (current.moved) {
          row.scrollLeft = current.left - delta;
          updateFades();
        }
      }}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onPointerLeave={() => {
        if (!drag.current?.moved) drag.current = null;
      }}
      onClickCapture={(event) => {
        if (suppressClick.current && event.detail !== 0) {
          event.preventDefault();
          event.stopPropagation();
        }
        suppressClick.current = false;
      }}
      onDragStart={(event) => event.preventDefault()}
    >
      {FILTERS.map((item) => {
        const label =
          item.id === "requests" && incomingRequestCount > 0
            ? `Requests (${incomingRequestCount})`
            : item.label;
        return (
          <button
            key={item.id}
            className="filter-pill"
            type="button"
            aria-pressed={selected === item.id}
            onClick={() => onSelect(item.id)}
          >
            {label}
          </button>
        );
      })}
    </div>
  );
}
