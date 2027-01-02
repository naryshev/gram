import { useEffect, useRef } from "react";

export function PaymentResendDialog({
  prompt,
  promptId,
  onClose,
  onConfirm,
}: {
  prompt: string;
  promptId: number;
  onClose: (promptId: number) => void;
  onConfirm: (promptId: number) => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    dialog.querySelector<HTMLButtonElement>('button[value="cancel"]')?.focus();
  }, [prompt, promptId]);
  return (
    <dialog
      ref={dialogRef}
      className="pay-resend-dialog"
      aria-labelledby="pay-resend-title"
      onClose={() => onClose(promptId)}
    >
      <h2 id="pay-resend-title">Send again?</h2>
      <p>{prompt}</p>
      <form method="dialog">
        <button value="cancel" autoFocus>
          Cancel
        </button>
        <button value="send" onClick={() => onConfirm(promptId)}>
          Send again
        </button>
      </form>
    </dialog>
  );
}
