import { useCallback, useEffect, useRef, useState } from "react";

/** Keep the existing iframe mounted until its replacement has an authenticated URL. */
export function usePreviewConnection(projectId: string, wakeOnOpen: boolean, onReady: (url: string) => void) {
  const active = useRef<AbortController | null>(null);
  const [frameUrl, setFrameUrl] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(wakeOnOpen);
  const [problem, setProblem] = useState<string | null>(null);

  const reset = useCallback(() => {
    active.current?.abort();
    active.current = null;
    setConnecting(false);
    setFrameUrl(null);
    setProblem(null);
  }, []);

  const adopt = useCallback((nextFrameUrl: string, nextUrl: string) => {
    active.current?.abort();
    active.current = null;
    setConnecting(false);
    setProblem(null);
    setFrameUrl(nextFrameUrl);
    onReady(nextUrl);
  }, [onReady]);

  const connect = useCallback(async (retry = false) => {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    setConnecting(true);
    setProblem(null);
    const deadline = Date.now() + 180_000;
    const attempts = retry ? 36 : 1;
    let message = "Preview unavailable. Try reconnecting.";
    try {
      for (let i = 0; i < attempts && !signal.aborted; i++) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        try {
          const response = await fetch(`/api/projects/${projectId}/preview`, {
            cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(remaining)]),
          });
          const payload = await response.json().catch(() => null);
          if (signal.aborted) return;
          if (response.ok && typeof payload?.url === "string" && payload.url) {
            setFrameUrl(typeof payload.frameUrl === "string" ? payload.frameUrl : payload.url);
            onReady(payload.url);
            return;
          }
          if (payload?.incompleteBuild) {
            message = "No verified preview. Continue the build in chat.";
            break;
          }
          if (response.status === 401 || response.status === 403) {
            message = "Sign in again to reconnect the preview.";
            break;
          }
          if (response.status === 404) break;
        } catch {
          if (signal.aborted) return;
        }
        if (i + 1 < attempts && Date.now() < deadline) {
          await new Promise<void>((resolve) => {
            const done = () => {
              clearTimeout(timer);
              signal.removeEventListener("abort", done);
              resolve();
            };
            const timer = setTimeout(done, i < 6 ? 2500 : 5000);
            signal.addEventListener("abort", done, { once: true });
          });
        }
      }
      if (!signal.aborted) setProblem(message);
    } finally {
      if (!signal.aborted) setConnecting(false);
    }
  }, [onReady, projectId]);

  useEffect(() => {
    // Strict Mode probes mounts twice. Start only the committed mount's wake request.
    const timer = wakeOnOpen ? setTimeout(() => void connect(true), 0) : undefined;
    return () => {
      clearTimeout(timer);
      active.current?.abort();
    };
  }, [connect, wakeOnOpen]);

  return { frameUrl, connecting, problem, connect, adopt, reset };
}
