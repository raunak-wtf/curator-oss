"use client";

import { ArrowRight, ArrowUp, AtSign, Mic, Plus, X } from "lucide-react";
import { PixelLoader } from "@/components/pixel-loader";
import Image from "next/image";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { AppDither } from "@/components/dither-backdrop";
import { BillingPaywallDialog } from "@/components/billing-paywall-dialog";
import { HomeSidebar, SidebarMobileTrigger, type SidebarBillingBadge } from "@/components/home-sidebar";
import { LowCreditsBanner } from "@/components/low-credits-banner";
import { PendingUpload } from "@/components/pending-upload";
import { ApprovalModeMenu } from "@/components/security/approval-mode-menu";
import { RepoSelector } from "@/components/security/repo-selector";
import { useSkillCommands } from "@/components/skills/use-skill-commands";
import { useVoiceInput } from "@/components/use-voice-input";
import type { ApprovalMode, Project, Viewer } from "@/lib/types";
import { validateUpload } from "@/lib/upload-policy";
import { cn } from "@/lib/utils";

type HomeShellProps = {
  viewer?: Viewer | null;
  projects?: Project[];
  /** Security mode only: repository preselected from `?repo=owner/name`. */
  initialRepository?: string | null;
  /** Compact credit & subscription summary shown in the sidebar. */
  billing?: SidebarBillingBadge | null;
};

export const SECURITY_PATH = "/security-scanner";
const SIGN_IN_DRAFT = "curator:sign-in-draft";

export function HomeShell({ viewer, projects = [], initialRepository = null, billing = null }: HomeShellProps) {
  const router = useRouter();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const signInRef = useRef<HTMLDialogElement>(null);
  const [prompt, setPrompt] = useState("");
  const pathname = usePathname();
  const routeMode = pathname?.startsWith(SECURITY_PATH) ? "security" : "code";
  const [prevPathname, setPrevPathname] = useState(pathname);
  const [mode, setMode] = useState<"code" | "security">(routeMode);
  if (pathname !== prevPathname) {
    setPrevPathname(pathname);
    setMode(routeMode);
  }

  const [repository, setRepository] = useState<string | null>(initialRepository);
  // Security mode: how the agent acts on its first run. Defaults to the last choice made anywhere.
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>("auto");
  useEffect(() => {
    try {
      const saved = window.localStorage.getItem("cognix:approval-mode:last");
      // eslint-disable-next-line react-hooks/set-state-in-effect -- reads a browser-only preference after hydration
      if (saved === "review" || saved === "auto") setApprovalMode(saved);
    } catch {
      // Blocked storage: keep the default.
    }
  }, []);

  function chooseApprovalMode(next: ApprovalMode) {
    setApprovalMode(next);
    try {
      window.localStorage.setItem("cognix:approval-mode:last", next);
    } catch {
      // Blocked storage: the choice still applies to this prompt.
    }
  }
  const [files, setFiles] = useState<File[]>([]);
  const [isCreating, setIsCreating] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [paywall, setPaywall] = useState<{ reason: "subscription_required" | "credits_exhausted"; message?: string } | null>(null);
  const skillCommands = useSkillCommands({ prompt, setPrompt, textareaRef, signedIn: Boolean(viewer) });
  const voice = useVoiceInput((transcript) => {
    setPrompt((prev) => (prev ? `${prev} ${transcript}` : transcript));
  });

  function addFiles(incoming: File[]) {
    const valid: File[] = [];
    for (const file of incoming) {
      const error = validateUpload(file);
      if (error) toast.error(`${file.name || "Attachment"}: ${error}`);
      else valid.push(file);
    }
    setFiles((current) => {
      const next = [...current];
      for (const file of valid) {
        if (!next.some((item) => item.name === file.name && item.size === file.size && item.lastModified === file.lastModified)) {
          next.push(file);
        }
      }
      if (next.length > 10) toast.error("You can attach up to 10 files per project.");
      return next.slice(0, 10);
    });
  }

  useEffect(() => {
    const url = new URL(window.location.href);
    if (!url.searchParams.has("resumeDraft")) return;
    url.searchParams.delete("resumeDraft");
    window.history.replaceState(null, "", url.pathname + url.search);
    try {
      const draft = sessionStorage.getItem(SIGN_IN_DRAFT);
      sessionStorage.removeItem(SIGN_IN_DRAFT);
      // eslint-disable-next-line react-hooks/set-state-in-effect -- restore the tab's draft after the Auth0 redirect
      if (draft) setPrompt(draft);
      textareaRef.current?.focus();
    } catch {
      toast.error("Couldn’t restore your draft. Paste your prompt again.");
    }
  }, []);

  function signIn() {
    const query = new URLSearchParams({ resumeDraft: "1" });
    if (mode === "security" && repository) query.set("repo", repository);
    try {
      sessionStorage.setItem(SIGN_IN_DRAFT, prompt);
    } catch {
      if (prompt && !window.confirm("This browser can’t save your prompt. Sign in without saving it?")) return;
      query.delete("resumeDraft");
    }
    const path = mode === "security" ? SECURITY_PATH : "/";
    window.location.assign("/auth/login?returnTo=" + encodeURIComponent(path + "?" + query));
  }

  function requestSignIn() {
    setIsCreating(false);
    signInRef.current?.showModal();
  }

  async function handleSubmit() {
    if (isCreating || skillCommands.runCommand(prompt)) return;
    const security = mode === "security";
    // In Security mode, a chosen repository with an empty prompt runs a full review.
    const trimmed = prompt.trim() || (security && repository ? `Run a full security review of ${repository}.` : "");
    if (trimmed.length < 2) return;
    if (!viewer) return requestSignIn();
    setIsCreating(true);

    try {
      const effectivePrompt = trimmed;
      const response = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(security ? { prompt: effectivePrompt, mode: "security", repository: repository ?? undefined } : { prompt: effectivePrompt }),
      });
      if (response.status === 401) return requestSignIn();
      const payload = await response.json().catch(() => null);
      if (!payload) throw new Error("Couldn’t start your project. Please try again.");
      if (response.status === 402) {
        setPaywall({
          reason: payload.code === "CREDITS_EXHAUSTED" ? "credits_exhausted" : "subscription_required",
          message: typeof payload.error === "string" ? payload.error : undefined,
        });
        setIsCreating(false);
        return;
      }
      if (!response.ok) throw new Error(payload.error ?? "Could not create the project.");

      const attachmentIds: string[] = [];
      for (const file of files) {
        const formData = new FormData();
        formData.append("file", file);
        const upload = await fetch(`/api/projects/${payload.project.id}/upload`, {
          method: "POST",
          body: formData,
        });
        if (upload.status === 401) return requestSignIn();
        const uploadPayload = await upload.json().catch(() => null);
        if (!uploadPayload) throw new Error("Couldn’t upload your attachment. Please try again.");
        if (!upload.ok) throw new Error(uploadPayload.error ?? `Could not upload ${file.name}.`);
        attachmentIds.push(uploadPayload.attachment.id);
      }

      const search = new URLSearchParams({ prompt: effectivePrompt });
      if (attachmentIds.length) search.set("attachments", attachmentIds.join(","));
      if (security) search.set("approvalMode", approvalMode);
      router.push(`/projects/${payload.project.id}?${search.toString()}`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Something went wrong. Try again.");
      setIsCreating(false);
    }
  }

  const canSubmit = (prompt.trim().length >= 2 || (mode === "security" && Boolean(repository))) && !isCreating;

  /** Switches mode by updating local state + URL in place, so the typed prompt and attachments stay. */
  function switchMode(next: "code" | "security") {
    if (next === mode) return;
    setMode(next);
    const url = next === "security" ? `${SECURITY_PATH}${repository ? `?repo=${encodeURIComponent(repository)}` : ""}` : "/";
    window.history.pushState(null, "", url);
  }

  function chooseRepository(next: string | null) {
    setRepository(next);
    window.history.replaceState(null, "", next ? `${SECURITY_PATH}?repo=${encodeURIComponent(next)}` : SECURITY_PATH);
    textareaRef.current?.focus();
  }

  function startNewChat() {
    setPrompt("");
    setFiles([]);
    textareaRef.current?.focus();
  }

  const modeButton = "inline-flex h-7 items-center rounded-full px-3 text-[13px] font-medium transition-colors duration-150";
  const toolButton =
    "flex size-8 items-center justify-center rounded-lg text-white/50 transition-colors hover:bg-white/[0.07] hover:text-white [@media(pointer:coarse)]:size-11";

  return (
    <div className="flex h-dvh w-full overflow-hidden bg-[#191919] text-white">
      <HomeSidebar
        viewer={viewer ?? null}
        projects={projects}
        mobileOpen={sidebarOpen}
        onMobileOpenChange={setSidebarOpen}
        onNewChat={startNewChat}
        billing={billing}
      />

      {/* Main Surface */}
      <main className="relative flex min-w-0 flex-1 flex-col overflow-hidden bg-[#191919]">
        {/* Top Header Row */}
        <header className="relative z-20 flex h-12 shrink-0 items-center justify-between px-2 md:justify-end md:px-3">
          <SidebarMobileTrigger onOpen={() => setSidebarOpen(true)} />
        </header>

        {/* Center Stage */}
        <div className="relative z-10 flex flex-1 flex-col items-center justify-center px-4 pb-24">
          {/* Wordmark and Code / Security switch */}
          <div className="mb-3 flex w-full max-w-[656px] items-center justify-between gap-3 px-1">
            <h1 className="flex min-w-0 items-center gap-2 text-[24px] font-semibold tracking-[-0.03em] text-white">
              <Image
                src="/cognix-logo-192.png"
                alt=""
                width={24}
                height={24}
                priority
                className="size-6 shrink-0 rounded object-contain"
              />
              <span className="truncate">
                Curator
                {mode === "security" && <span className="text-[#38bdf8]"> Security</span>}
              </span>
            </h1>

            {/* Mode Switch: Code / Security */}
            <div role="group" aria-label="Mode" className="inline-flex shrink-0 items-center rounded-full bg-white/[0.05] p-0.5">
              <button
                type="button"
                aria-pressed={mode === "code"}
                onClick={() => switchMode("code")}
                className={cn(modeButton, mode === "code" ? "bg-white/[0.1] font-semibold text-white" : "text-white/55 hover:text-white")}
              >
                Code
              </button>
              <button
                type="button"
                aria-pressed={mode === "security"}
                onClick={() => switchMode("security")}
                className={cn(modeButton, mode === "security" ? "bg-white/[0.1] font-semibold text-white" : "text-white/55 hover:text-white")}
              >
                Security
              </button>
            </div>
          </div>

          {/* Low-credit warning (< 3 credits) above the prompt input */}
          <LowCreditsBanner
            billing={billing}
            isAdmin={Boolean(viewer?.isAdmin)}
            className="mb-2.5 w-full max-w-[656px]"
          />

          {/* Composer frame: card plus disclaimer row */}
          <div className="w-full max-w-[656px] rounded-2xl bg-white/[0.035]">
            <div
              className={cn(
                "relative rounded-xl border border-white/[0.12] bg-[#212121] px-3 pb-2 pt-3 transition-colors duration-200 focus-within:border-white/25",
                isDragging && "border-white/30 bg-[#262626]",
              )}
              onDragEnter={(e) => { e.preventDefault(); setIsDragging(true); }}
              onDragOver={(e) => e.preventDefault()}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setIsDragging(false);
              }}
              onDrop={(e) => {
                e.preventDefault();
                setIsDragging(false);
                addFiles(Array.from(e.dataTransfer.files));
              }}
            >
              {files.length > 0 && (
                <div className="mb-2 flex flex-wrap gap-2" aria-label="Attached files">
                  {files.map((file, index) => (
                    <PendingUpload
                      key={`${file.name}-${file.size}-${file.lastModified}`}
                      file={file}
                      onRemove={() => setFiles((curr) => curr.filter((_, i) => i !== index))}
                    />
                  ))}
                </div>
              )}

              {skillCommands.menu}

              <textarea
                ref={textareaRef}
                rows={1}
                value={prompt}
                {...skillCommands.textareaProps}
                onChange={(e) => {
                  setPrompt(e.target.value);
                  skillCommands.syncCaret(e);
                }}
                onKeyDown={(e) => {
                  if (skillCommands.onKeyDown(e)) return;
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void handleSubmit();
                  }
                }}
                placeholder={
                  mode === "security"
                    ? repository
                      ? `Ask about ${repository}, or press Enter for a full review`
                      : "Ask security questions, review vulnerabilities, or @mention"
                    : "Describe an app, paste a URL to clone, or type / for skills"
                }
                aria-label={mode === "security" ? "Describe what to review" : "Describe what you want to build"}
                className="block min-h-[44px] max-h-[220px] w-full resize-none bg-transparent px-1.5 text-[15px] leading-6 text-white outline-none placeholder:text-white/40 [&:focus-visible]:outline-none"
              />

              {/* Composer Toolbar */}
              <div className="mt-1 flex items-center justify-between gap-2">
                {/* Left action tools */}
                <div className="flex items-center gap-0.5">
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    accept="image/*,.pdf,.md,.txt,.json"
                    className="hidden"
                    onChange={(e) => {
                      addFiles(Array.from(e.target.files ?? []));
                      e.currentTarget.value = "";
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className={toolButton}
                    title="Add files"
                    aria-label="Add files"
                  >
                    <Plus className="size-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setPrompt((prev) => `${prev} @`);
                      textareaRef.current?.focus();
                    }}
                    className={toolButton}
                    title="Mention"
                    aria-label="Mention"
                  >
                    <AtSign className="size-3.5" />
                  </button>
                </div>

                {/* Right action tools */}
                <div className="flex items-center gap-1">
                  {mode === "security" ? <ApprovalModeMenu value={approvalMode} onChange={chooseApprovalMode} disabled={isCreating} /> : null}
                  <button
                    type="button"
                    onClick={voice.start}
                    className={cn(toolButton, voice.listening && "bg-red-500/15 text-red-400 hover:bg-red-500/20 hover:text-red-300")}
                    title={voice.listening ? "Stop voice dictation" : "Voice dictation"}
                    aria-label={voice.listening ? "Stop voice dictation" : "Voice dictation"}
                    aria-pressed={voice.listening}
                  >
                    <Mic className="size-4" />
                  </button>

                  <button
                    type="button"
                    disabled={!canSubmit}
                    onClick={() => void handleSubmit()}
                    className={cn(
                      "flex size-8 items-center justify-center rounded-full transition-colors duration-150 [@media(pointer:coarse)]:size-11",
                      canSubmit ? "bg-white text-black hover:bg-white/85" : "cursor-not-allowed bg-white/[0.12] text-white/45",
                    )}
                    aria-label={isCreating ? "Creating project…" : "Send message"}
                  >
                    {isCreating ? (
                      <PixelLoader className="text-black" />
                    ) : (
                      <ArrowUp className="size-4 stroke-[2.25]" />
                    )}
                  </button>
                </div>
              </div>
            </div>

            {/* Disclaimer and shortcuts; in Security mode the left side picks the repository to review */}
            <div className="flex items-center justify-between gap-3 px-4 py-2 text-[12px] text-white/45">
              {mode === "security" ? (
                <div className="-ml-2 min-w-0">
                  <RepoSelector signedIn={Boolean(viewer)} value={repository} onChange={chooseRepository} />
                </div>
              ) : (
                <span className="truncate">Curator can make mistakes. Check important info.</span>
              )}
              <div className="hidden shrink-0 items-center gap-3 sm:flex">
                <button
                  type="button"
                  onClick={skillCommands.openMenu}
                  className="rounded px-0.5 transition-colors hover:text-white/75"
                  aria-label="Show skills and slash commands"
                >
                  <kbd className="font-sans font-semibold text-white/70">/</kbd> skills
                </button>
                <span>
                  <kbd className="font-sans font-semibold text-white/70">@</kbd> mention
                </span>
              </div>
            </div>
          </div>
        </div>

        {/* Mountain Dither Backdrop */}
        <AppDither className="inset-x-0 bottom-0 z-0 h-[40%] opacity-70 [mask-image:linear-gradient(to_top,black_35%,transparent)]" />
      </main>
      {skillCommands.dialogs}
      <dialog
        ref={signInRef}
        aria-labelledby="sign-in-title"
        aria-describedby="sign-in-description"
        onClose={() => textareaRef.current?.focus()}
        onClick={(event) => {
          if (event.target === event.currentTarget) event.currentTarget.close();
        }}
        className="m-auto w-[calc(100%-2rem)] max-w-sm rounded-2xl border border-white/15 bg-[#202020] p-0 text-white shadow-2xl backdrop:bg-black/65 backdrop:backdrop-blur-sm"
      >
        <div className="relative p-7 text-center">
          <Image src="/cognix-logo-192.png" alt="" width={44} height={44} className="mx-auto mb-4" />
          <h2 id="sign-in-title" className="text-2xl font-semibold tracking-tight">Sign in to continue</h2>
          <p id="sign-in-description" className="mt-2 text-sm leading-6 text-white/70">
            {viewer ? "Your session expired. " : ""}
            {mode === "security" ? "Sign in to review your repository." : "Sign in to build your app and save your work."}
            {prompt && " Your prompt will be here when you return."}
            {files.length > 0 && " Please reattach your files after signing in."}
          </p>
          <button type="button" onClick={signIn} className="mt-6 flex h-11 w-full items-center justify-center gap-2 rounded-lg bg-white text-sm font-semibold text-black hover:bg-white/90">
            Sign in to Curator <ArrowRight size={16} aria-hidden="true" />
          </button>
          <button type="button" aria-label="Close sign-in dialog" onClick={() => signInRef.current?.close()} className="absolute top-2 right-2 grid size-11 place-items-center rounded-lg text-white/70 hover:bg-white/10 hover:text-white">
            <X size={18} aria-hidden="true" />
          </button>
        </div>
      </dialog>
      <BillingPaywallDialog
        open={Boolean(paywall)}
        reason={paywall?.reason ?? "subscription_required"}
        message={paywall?.message}
        returnPath={mode === "security" ? SECURITY_PATH : "/"}
        onClose={() => setPaywall(null)}
      />
    </div>
  );
}
