import { AlertCircle, ArrowLeft, MonitorUp } from "lucide-react";
import { PixelLoader } from "@/components/pixel-loader";

type Props = {
  reconnecting?: boolean;
  working?: string;
  issue?: string;
  waiting?: string;
  fileCount?: number;
  action?: { label: string; onClick: () => void };
};

export function PreviewPlaceholder({ reconnecting, working, issue, waiting, fileCount, action }: Props) {
  const busy = !issue && !waiting && (working || reconnecting);
  const heading = issue ? "Preview needs attention" : waiting ? "Waiting for your input" :
    reconnecting ? "Starting live preview" : working ? "Work in progress" : "Your preview will appear here";
  const detail = issue || waiting || working || (reconnecting
    ? "Curator is waking the sandbox and connecting to the app."
    : "Describe the first screen in chat to start building your app.");
  return (
    <div className="preview-placeholder">
      <div className="preview-empty-state">
        <span aria-hidden="true">{busy ? <PixelLoader size="lg" /> : issue ? <AlertCircle className="size-5" /> : <MonitorUp className="size-5" />}</span>
        <h2>{heading}</h2>
        <p className="break-words">{detail}</p>
        {action ? (
          <button type="button" className="mt-4 inline-flex min-h-8 items-center rounded-lg bg-zinc-900 px-3 text-xs font-medium text-white hover:bg-black focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 [@media(pointer:coarse)]:min-h-11" onClick={action.onClick}>
            {action.label}
          </button>
        ) : busy && fileCount ? (
          <small className="tabular-nums">{fileCount} {fileCount === 1 ? "file changed" : "files changed"}</small>
        ) : !issue && !busy && !waiting ? (
          <small><ArrowLeft className="size-3.5" aria-hidden="true" /> Start with a build prompt</small>
        ) : null}
      </div>
    </div>
  );
}
