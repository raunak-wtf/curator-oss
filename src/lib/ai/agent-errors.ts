import { providerErrorText, providerStatus } from "./model-stream";

const STREAM_TIMEOUT_MESSAGE = /took too long to start|stream stalled|exceeded the turn time limit|closed without returning/i;

function errorStatus(error: unknown, message: string): number | null {
  const status = providerStatus(error);
  if (status !== null) return status;
  // Some wrappers drop the status field but keep the SDK message, e.g. "503 status code (no body)".
  const leading = message.match(/^\s*(5\d\d)\b/);
  return leading ? Number(leading[1]) : null;
}

/** User-facing copy for a failed run. Every message names a recovery action. */
export function publicAgentError(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  const status = errorStatus(error, message);
  if (status === 401) return "The AI model provider rejected the configured API key. Check the server model configuration and try again.";
  if (status === 403) return "The model provider blocked the request. Check the endpoint access policy and try again.";
  if (status === 429) return "The model provider rate limit was reached after automatic retries. Wait a minute, then continue the build.";
  if (status !== null && status >= 500) {
    return `The AI provider rejected the request (HTTP ${status}) after automatic retries. Saved file changes are intact. Wait a minute, then continue the build.`;
  }
  if ((error instanceof Error && error.name === "ModelStreamTimeoutError") || STREAM_TIMEOUT_MESSAGE.test(message)) {
    return "The AI model connection timed out after automatic retries. Saved file changes are intact. Continue the build to retry.";
  }
  if (/development server did not start|dependency installation failed|trying to use TypeScript/i.test(message)) {
    return "The generated preview could not start, but the files were saved. Ask Cognix to repair the preview.";
  }
  if (/controller is already closed/i.test(message)) {
    return "The browser disconnected while Cognix was responding. Your saved files are intact; send the next instruction to continue.";
  }
  return message.slice(0, 500) || "The build paused unexpectedly. Try again.";
}

/** Structured, redacted error details for server logs. */
export function describeAgentError(error: unknown) {
  const requestId = error && typeof error === "object" && "requestID" in error && typeof error.requestID === "string"
    ? error.requestID
    : undefined;
  return {
    name: error instanceof Error ? error.name : typeof error,
    status: providerStatus(error),
    ...(requestId ? { requestId } : {}),
    message: providerErrorText(error),
  };
}
