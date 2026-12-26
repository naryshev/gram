export const BETA_BANNER_COPY = "Beta — unaudited. Don't use for sensitive information.";

export function BetaBanner() {
  return (
    <p className="beta" role="status">
      {BETA_BANNER_COPY}
    </p>
  );
}
