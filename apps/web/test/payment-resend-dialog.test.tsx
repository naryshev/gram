import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { PaymentResendDialog } from "../src/components/PaymentResendDialog.js";

describe("payment resend dialog", () => {
  it("defaults focus to Cancel", () => {
    render(
      <PaymentResendDialog
        prompt="You may have already sent HBAR to this person, send again?"
        promptId={1}
        onClose={() => undefined}
        onConfirm={() => undefined}
      />,
    );
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
  });

  it("refocuses Cancel when a new prompt is shown", () => {
    const view = render(
      <PaymentResendDialog
        prompt="First prompt"
        promptId={1}
        onClose={() => undefined}
        onConfirm={() => undefined}
      />,
    );
    screen.getByRole("button", { name: "Send again" }).focus();
    view.rerender(
      <PaymentResendDialog
        prompt="Second prompt"
        promptId={2}
        onClose={() => undefined}
        onConfirm={() => undefined}
      />,
    );
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
  });
});
