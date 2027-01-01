import { useEffect, useRef } from "react";

export function PaymentResendDialog({
  prompt,
  onClose,
  onConfirm,
}: {
  prompt: string;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialogRef.current?.showModal();
    dialogRef.current?.querySelector<HTMLButtonElement>('button[value="cancel"]')?.focus();
  }, []);
  return (
    <dialog
      ref={dialogRef}
      className="pay-resend-dialog"
      aria-labelledby="pay-resend-title"
      onClose={onClose}
    >
      <h2 id="pay-resend-title">Send again?</h2>
      <p>{prompt}</p>
      <form method="dialog">
        <button value="cancel" autoFocus>
          Cancel
        </button>
        <button value="send" onClick={onConfirm}>
          Send again
        </button>
      </form>
    </dialog>
  );
}
