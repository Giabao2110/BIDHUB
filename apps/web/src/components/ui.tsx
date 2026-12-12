import { useEffect, useState } from "react";
import type { AuctionSnapshot, AuctionStatus } from "@bidhub/contracts";
const labels: Record<AuctionStatus, string> = {
  ACTIVE: "Live",
  SCHEDULED: "Upcoming",
  ENDED: "Ended",
  CANCELLED: "Cancelled",
  DRAFT: "Draft",
};
export function StatusBadge({ status }: { status: AuctionStatus }) {
  return (
    <span className={`badge badge-${status.toLowerCase()}`}>
      <span aria-hidden="true">●</span> {labels[status]}
    </span>
  );
}
export function StatePanel({
  kind,
  onRetry,
}: {
  kind: "loading" | "error" | "empty";
  onRetry?: () => void;
}) {
  const content = {
    loading: ["Loading auctions", "Please wait a moment."],
    error: [
      "Unable to load data",
      "Please check your connection and try again.",
    ],
    empty: [
      "No matching auctions",
      "Try a different search or clear your filters to keep exploring.",
    ],
  }[kind];
  return (
    <section
      className={`state-panel ${kind}`}
      role={kind === "error" ? "alert" : "status"}
      aria-live="polite"
    >
      <span className="state-symbol" aria-hidden="true">
        {kind === "loading" ? "◌" : kind === "error" ? "!" : "⌕"}
      </span>
      <h2>{content[0]}</h2>
      <p>{content[1]}</p>
      {onRetry && (
        <button className="button secondary" onClick={onRetry}>
          {kind === "error" ? "Try again" : "Clear filters"}
        </button>
      )}
    </section>
  );
}
export function Countdown({
  auction,
  receivedAt,
}: {
  auction: AuctionSnapshot;
  receivedAt: number;
}) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  if (auction.status !== "ACTIVE") return <span>{labels[auction.status]}</span>;
  const seconds = Math.max(
    0,
    Math.floor(
      (Date.parse(auction.endsAt) -
        (Date.parse(auction.serverTime) + now - receivedAt)) /
        1000,
    ),
  );
  if (!seconds) return <span>Awaiting the official result</span>;
  const h = Math.floor(seconds / 3600),
    m = Math.floor((seconds % 3600) / 60),
    s = seconds % 60;
  return (
    <span className="countdown">
      {[h, m, s].map((value) => String(value).padStart(2, "0")).join(" : ")}
    </span>
  );
}
