import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { PaymentResendDialog } from "../src/components/PaymentResendDialog.js";

describe("payment resend dialog", () => {
  it("defaults focus to Cancel", () => {
    render(
      <PaymentResendDialog
        prompt="You may have already sent HBAR to this person, send again?"
        onClose={() => undefined}
        onConfirm={() => undefined}
      />,
    );
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
  });
});
