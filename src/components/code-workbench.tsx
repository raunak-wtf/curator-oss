"use client";

import type { FileContents } from "@pierre/diffs";
import { Editor, type EditorFactory } from "@pierre/diffs/edit";
import { EditProvider, File, type FileEditChangeHandler, type FileOptions } from "@pierre/diffs/react";
import { FolderTree, Save, Search, X } from "lucide-react";
import { type Dispatch, type SetStateAction, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { PixelLoader } from "@/components/pixel-loader";
import type { FileChangeSnapshot, ProjectFile } from "@/lib/types";
import { diffsTheme, gitStatusFromChanges } from "./code/pierre";
import { ProjectFileTree } from "./code/project-file-tree";
import { ResizableSidebar } from "./code/resizable-sidebar";

const createEditor: EditorFactory<undefined, undefined> = (editorType, options, editStateKey) =>
  new Editor(editorType, options, editStateKey);

const fileOptions: FileOptions<undefined, undefined> = {
  theme: diffsTheme,
  themeType: "dark",
  disableFileHeader: true,
  overflow: "scroll",
};

type CodeWorkbenchProps = {
  projectId: string;
  files: ProjectFile[];
  /** Snapshots from the latest build, shown as Git status in the tree. */
  latestChanges?: FileChangeSnapshot[];
  selectedPath: string;
  /** Only intercept Ctrl/Cmd+P when the Code tab is visible. */
  active?: boolean;
  onSelectPath: (path: string) => void;
  onFilesChange: Dispatch<SetStateAction<ProjectFile[]>>;
};

export function CodeWorkbench({ projectId, files, latestChanges = [], selectedPath, active = true, onSelectPath, onFilesChange }: CodeWorkbenchProps) {
  const fallbackFile = files[0] ?? null;
  const selectedFile = files.find((file) => file.path === selectedPath) ?? fallbackFile;
  const activePath = selectedFile?.path ?? "";
  const [query, setQuery] = useState("");
  const [mobileFilesOpen, setMobileFilesOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);

  const allPaths = useMemo(() => files.map((file) => file.path).sort((a, b) => a.localeCompare(b)), [files]);
  const searchPaths = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    if (!normalized) return null;
    return files
      .filter((file) => file.path.toLowerCase().includes(normalized) || file.content?.toLowerCase().includes(normalized))
      .map((file) => file.path)
      .sort((a, b) => a.localeCompare(b));
  }, [files, query]);
  const existing = useMemo(() => new Set(allPaths), [allPaths]);
  const gitStatus = useMemo(
    () => gitStatusFromChanges(latestChanges).filter((entry) => existing.has(entry.path)),
    [existing, latestChanges],
  );

  useEffect(() => {
    if (!active) return;
    const onShortcut = (event: KeyboardEvent) => {
      const key = typeof event.key === "string" ? event.key.toLowerCase() : "";
      if ((event.ctrlKey || event.metaKey) && key === "p") {
        event.preventDefault();
        setMobileFilesOpen(true);
        requestAnimationFrame(() => {
          searchRef.current?.focus();
          searchRef.current?.select();
        });
      }
    };
    window.addEventListener("keydown", onShortcut);
    return () => window.removeEventListener("keydown", onShortcut);
  }, [active]);

  useEffect(() => {
    if (!selectedFile || selectedFile.content !== null) return;

    let cancelled = false;
    void fetch(`/api/projects/${projectId}/files?path=${encodeURIComponent(selectedFile.path)}`)
      .then(async (response) => ({ response, payload: await response.json() }))
      .then(({ response, payload }) => {
        if (cancelled) return;
        if (!response.ok) throw new Error(payload.error ?? "Could not read this file.");
        onFilesChange((current) => current.map((item) => (item.path === selectedFile.path ? payload.file : item)));
      })
      .catch((error) => {
        if (!cancelled) toast.error(error instanceof Error ? error.message : "Could not read this file.");
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, selectedFile, onFilesChange]);

  const noMatches = searchPaths !== null && searchPaths.length === 0;

  return (
    <EditProvider createEditor={createEditor}>
      <div className="code-workbench relative">
        <ResizableSidebar
          storageKey="cognix:file-tree-width"
          className={mobileFilesOpen ? "file-explorer max-sm:absolute max-sm:inset-y-0 max-sm:left-0 max-sm:z-20 max-sm:!w-[min(280px,84vw)] max-sm:shadow-2xl" : "file-explorer max-sm:!hidden"}
          aria-label="Project files"
          handleLabel="Resize file tree"
        >
          <div className="file-search">
            <Search className="size-3.5" aria-hidden="true" />
            <input
              ref={searchRef}
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  if (query) setQuery("");
                  else setMobileFilesOpen(false);
                }
              }}
              placeholder="Search code"
              aria-label="Search project files and code"
            />
            {query
              ? <button type="button" onClick={() => setQuery("")} aria-label="Clear code search"><X className="size-3" /></button>
              : <kbd className="max-sm:hidden">Ctrl P</kbd>}
            <button type="button" onClick={() => setMobileFilesOpen(false)} aria-label="Close file tree" className="sm:!hidden"><X className="size-3.5" /></button>
          </div>
          <div className="file-tree-host" style={{ position: "relative", flex: "1 1 0%", minHeight: 0 }}>
            {noMatches ? (
              <p className="file-search-empty">
                No files or code match “{query.trim()}”.{" "}
                <button type="button" onClick={() => setQuery("")}>Clear search</button>
              </p>
            ) : null}
            <div hidden={noMatches}>
              <ProjectFileTree
                paths={noMatches ? allPaths : (searchPaths ?? allPaths)}
                expandAll={searchPaths !== null}
                selectedPath={activePath}
                onSelectPath={(path) => {
                  onSelectPath(path);
                  setMobileFilesOpen(false);
                }}
                gitStatus={gitStatus}
                label={searchPaths ? "Code search results" : "Project file tree"}
              />
            </div>
          </div>
        </ResizableSidebar>
        {mobileFilesOpen ? (
          <button
            type="button"
            tabIndex={-1}
            aria-label="Close file tree"
            onClick={() => setMobileFilesOpen(false)}
            className="absolute inset-0 z-10 bg-black/50 sm:hidden"
          />
        ) : null}

        {selectedFile ? (
          <FileEditor
            key={`${selectedFile.path}:${selectedFile.content === null ? "loading" : "ready"}`}
            projectId={projectId}
            file={selectedFile}
            onFilesChange={onFilesChange}
            onToggleMobileFiles={() => setMobileFilesOpen((open) => !open)}
            mobileFilesOpen={mobileFilesOpen}
          />
        ) : (
          <section className="code-editor-panel">
            <div className="grid h-full place-items-center text-sm text-white/35">No project files yet. Ask the agent to build something.</div>
          </section>
        )}
      </div>
    </EditProvider>
  );
}

function FileEditor({
  projectId,
  file,
  onFilesChange,
  onToggleMobileFiles,
  mobileFilesOpen,
}: {
  projectId: string;
  file: ProjectFile;
  onFilesChange: Dispatch<SetStateAction<ProjectFile[]>>;
  onToggleMobileFiles: () => void;
  mobileFilesOpen: boolean;
}) {
  const isLoading = file.content === null;
  // The editor owns the document after mount; keep the input object stable so saves don't reset it.
  const [initialFile] = useState<FileContents>(() => ({
    name: file.path,
    contents: file.content ?? "",
    cacheKey: `${projectId}:${file.path}:${file.updatedAt}`,
  }));
  const draft = useRef(initialFile.contents);
  const saved = useRef(initialFile.contents);
  const [isDirty, setIsDirty] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const lineCount = initialFile.contents ? initialFile.contents.split("\n").length : 0;

  const handleEditChange: FileEditChangeHandler<undefined, undefined> = (event) => {
    draft.current = event.file.contents;
    setIsDirty(draft.current !== saved.current);
  };

  async function saveFile() {
    const content = draft.current;
    if (content === saved.current || isSaving || isLoading) return;
    setIsSaving(true);
    try {
      const response = await fetch(`/api/projects/${projectId}/files`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: file.path, content }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? "Could not save this file.");
      onFilesChange((current) => current.map((item) => (item.path === file.path ? payload.file : item)));
      saved.current = content;
      setIsDirty(draft.current !== content);
      toast.success(`Saved ${file.path}`);
    } catch (error) {
      toast.error(error instanceof Error ? `${error.message} Try saving again.` : "Could not save this file. Try saving again.");
    } finally {
      setIsSaving(false);
    }
  }

  return (
    <section
      className="code-editor-panel"
      onKeyDown={(event) => {
        const key = typeof event.key === "string" ? event.key.toLowerCase() : "";
        if ((event.ctrlKey || event.metaKey) && key === "s") {
          event.preventDefault();
          void saveFile();
        }
      }}
    >
      <div className="code-tabbar">
        <div className="flex min-w-0 items-center gap-1.5">
          <button
            type="button"
            onClick={onToggleMobileFiles}
            aria-expanded={mobileFilesOpen}
            aria-label={mobileFilesOpen ? "Hide project files" : "Show project files"}
            className="grid size-8 shrink-0 place-items-center rounded-md text-white/65 hover:bg-white/[0.08] hover:text-white sm:hidden [@media(pointer:coarse)]:size-11"
          >
            <FolderTree className="size-4" aria-hidden="true" />
          </button>
          <span className="code-tab" title={file.path}>
            {file.path}
            {isDirty ? <span className="code-tab-dirty" aria-label="Unsaved changes" /> : null}
          </span>
        </div>
        <div className="flex items-center gap-1">
          {lineCount ? <span className="code-line-count">{lineCount} {lineCount === 1 ? "line" : "lines"}</span> : null}
          <button type="button" className="save-code-button" onClick={() => void saveFile()} disabled={!isDirty || isSaving || isLoading} title="Save (Ctrl S)">
            <Save className="size-3.5" aria-hidden="true" /> {isSaving ? "Saving…" : "Save"}
          </button>
        </div>
      </div>
      <div className="code-view-scroll" role="region" aria-busy={isLoading} aria-label={`Editing ${file.path}`}>
        {isLoading ? (
          <div className="editor-loading"><PixelLoader /> Reading file…</div>
        ) : (
          <File
            file={initialFile}
            options={fileOptions}
            edit
            onEditChange={handleEditChange}
            onEditComplete={() => "accept"}
          />
        )}
      </div>
    </section>
  );
}
