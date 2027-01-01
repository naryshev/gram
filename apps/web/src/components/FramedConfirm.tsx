import { useEffect, useRef, useState } from "react";

/** True when this document is embedded, including a cross-origin parent. */
export function isEmbeddedWindow(win: Window = window): boolean {
  try {
    return win.top !== win.self;
  } catch {
    return true;
  }
}

type Pending = {
  message: string;
  resolve: (ok: boolean) => void;
};

let showConfirm: ((message: string) => Promise<boolean>) | null = null;

/**
 * Ask before a destructive one-click action, but only while Gram is framed.
 * Outside a frame the action proceeds immediately, matching the previous behavior.
 * Uses an in-app <dialog>, never window.confirm.
 */
export function confirmIfFramed(message: string): Promise<boolean> {
  if (typeof window === "undefined" || !isEmbeddedWindow()) return Promise.resolve(true);
  if (!showConfirm) return Promise.resolve(false);
  return showConfirm(message);
}

export function FramedConfirmHost() {
  const [pending, setPending] = useState<Pending | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    showConfirm = (message) =>
      new Promise<boolean>((resolve) => {
        setPending((current) => {
          current?.resolve(false);
          return { message, resolve };
        });
      });
    return () => {
      showConfirm = null;
    };
  }, []);

  useEffect(() => {
    if (pending) dialogRef.current?.showModal();
  }, [pending]);

  if (!pending) return null;

  const finish = (ok: boolean) => {
    pending.resolve(ok);
    setPending(null);
  };

  return (
    <dialog
      ref={dialogRef}
      className="framed-confirm-dialog"
      aria-labelledby="framed-confirm-title"
      onCancel={(event) => {
        event.preventDefault();
        finish(false);
      }}
    >
      <h2 id="framed-confirm-title">Confirm</h2>
      <p>{pending.message}</p>
      <div className="framed-confirm-actions">
        <button type="button" autoFocus onClick={() => finish(false)}>
          Cancel
        </button>
        <button type="button" className="is-danger" onClick={() => finish(true)}>
          Continue
        </button>
      </div>
    </dialog>
  );
}
