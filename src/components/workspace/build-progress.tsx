import { RefreshCw, Square } from "lucide-react";
import { PixelLoader } from "@/components/pixel-loader";

type Props = {
  label: string;
  problem: string | null;
  stopping: boolean;
  durable: boolean;
  onReconnect: () => void;
  onStop: () => void;
};

const action = "inline-flex min-h-8 shrink-0 items-center gap-1.5 rounded-lg px-2 text-xs font-medium text-white/85 hover:bg-white/10 focus-visible:outline-2 focus-visible:outline-white [@media(pointer:coarse)]:min-h-11";

export function BuildProgress({ label, problem, stopping, durable, onReconnect, onStop }: Props) {
  return (
    <div className="mb-1 flex min-h-8 items-center gap-2 px-1 text-xs text-white/75">
      {!problem && <PixelLoader size="sm" />}
      <span role="status" className={problem ? "min-w-0 flex-1 text-amber-200" : "min-w-0 flex-1 truncate"} title={problem || label}>
        {problem || label}
      </span>
      {problem ? (
        <button type="button" className={action} onClick={onReconnect}>
          <RefreshCw className="size-3" aria-hidden="true" /> {durable ? "Reconnect" : "Refresh"}
        </button>
      ) : durable && !stopping ? (
        <button type="button" className={action} onClick={onStop} aria-label="Stop current run">
          <Square className="size-3" fill="currentColor" aria-hidden="true" /> Stop
        </button>
      ) : null}
    </div>
  );
}
