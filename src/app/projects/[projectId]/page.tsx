import { notFound, redirect } from "next/navigation";
import { WorkspaceClient } from "@/components/workspace-client";
import { getViewer } from "@/lib/auth0";
import { publishedAutoStopMinutes } from "@/lib/daytona";
import { appsDomain } from "@/lib/domains";
import {
  ensureUser,
  getActiveAgentRunForProject,
  getPendingAgentApproval,
  getProject,
  getProjectCloud,
  getUserSubscription,
  hasActiveSubscriptionAccess,
  listMessages,
  listProjectConsoleLogs,
  listProjectFiles,
  listProjects,
} from "@/lib/store";

type Props = {
  params: Promise<{ projectId: string }>;
  searchParams: Promise<{ prompt?: string; attachments?: string; tab?: string; github?: string; github_error?: string; approvalMode?: string }>;
};

export default async function ProjectPage({ params, searchParams }: Props) {
  const { projectId } = await params;
  const viewer = await getViewer();
  if (!viewer) redirect(`/auth/login?returnTo=${encodeURIComponent(`/projects/${projectId}`)}`);
  await ensureUser(viewer);
  const project = await getProject(projectId, viewer.id);
  if (!project) notFound();

  // Let the authenticated preview route handle the sandbox wake and owner grant.
  // Chat history and run recovery must remain available while a sandbox is asleep.
  const [messages, files, projects, cloud, query, pendingApproval, consoleEntries, subscription, activeRun] = await Promise.all([
    listMessages(project.id),
    listProjectFiles(project.id),
    listProjects(viewer.id),
    getProjectCloud(project.id).catch(() => null),
    searchParams,
    project.mode === "security" ? getPendingAgentApproval(project.id, viewer.id).catch(() => null) : Promise.resolve(null),
    project.mode !== "security" ? listProjectConsoleLogs(project.id, 150).catch(() => []) : Promise.resolve([]),
    getUserSubscription(viewer.id),
    getActiveAgentRunForProject(project.id, viewer.id).catch(() => null),
  ]);

  return (
    <WorkspaceClient
      initialProject={project}
      key={project.id}
      initialMessages={messages}
      initialFiles={files}
      initialConsoleEntries={consoleEntries}
      viewer={viewer}
      initialBilling={{
        status: subscription.status,
        hasActiveAccess: Boolean(viewer.isAdmin) || hasActiveSubscriptionAccess(subscription),
        creditsBalanceHundredths: subscription.creditsBalanceHundredths,
        monthlyCreditsHundredths: subscription.monthlyCreditsHundredths,
      }}
      initialNow={new Date().toISOString()}
      initialPrompt={query.prompt}
      initialAttachmentIds={query.attachments?.split(",").filter(Boolean)}
      projects={projects}
      initialCloudEnabled={cloud?.status === "ready"}
      initialTab={query.tab === "git" ? "git" : undefined}
      initialApproval={pendingApproval}
      initialActiveRunId={activeRun?.id ?? null}
      initialApprovalMode={project.mode === "security" && (query.approvalMode === "review" || query.approvalMode === "auto") ? query.approvalMode : undefined}
      githubResult={query.github ?? query.github_error}
      appsDomain={appsDomain()}
      publishedAutoStopMinutes={publishedAutoStopMinutes()}
    />
  );
}
