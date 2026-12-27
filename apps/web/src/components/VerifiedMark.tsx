export function VerifiedMark({ tone = "default" }: { tone?: "default" | "gold" }) {
  return (
    <span
      className={tone === "gold" ? "verified-mark gold" : "verified-mark"}
      aria-label="Verified"
      title="Verified"
    >
      <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
        <circle cx="8" cy="8" r="8" fill="currentColor" />
        <path
          d="M4.6 8.2 6.8 10.4 11.4 5.6"
          fill="none"
          stroke="var(--verified-tick)"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </span>
  );
}
