const metrics = [
  "tabSetsWorking", "accordionItemsWorking", "carouselsWorking",
  "onLoadAnimations", "loopingAnimations", "scrollTriggeredAnimations",
  "stickyBarsThatChange", "hoverResponding", "pressResponding",
] as const;

// Only surface fixed labels and numeric counts from the untrusted sandbox.
export function motionComparison(output: string) {
  const table = output.split(/^Measure\s+other\s+this\s*$/m)[1];
  if (!table) return null;
  const gaps: string[] = [];
  for (const metric of metrics) {
    const match = table.match(new RegExp("^" + metric + "[ ]+(\\d{1,7})[ ]+(\\d{1,7})", "m"));
    if (!match) return null;
    const [, reference, build] = match.map(Number);
    if (reference > build && (build === 0 || metric.endsWith("Working"))) {
      gaps.push(metric + " " + build + "/" + reference);
    }
  }
  return gaps;
}

export function motionSheet(gaps: string[] | null) {
  const names: Record<string, string> = {
    surface: "surface-motion",
    tabs: "tabs-1", accordion: "accordion-1", carousel: "carousel-1", entrance: "load-filmstrip",
    scroll: "scroll-reveals", sticky: "scroll-reveals", loop: "load-filmstrip", hover: "hover-states", press: "hover-states",
    tabSetsWorking: "tabs-1", accordionItemsWorking: "accordion-1", carouselsWorking: "carousel-1",
    hoverResponding: "hover-states", pressResponding: "hover-states",
    scrollTriggeredAnimations: "scroll-reveals", stickyBarsThatChange: "scroll-reveals",
    onLoadAnimations: "load-filmstrip", loopingAnimations: "load-filmstrip",
  };
  const key = gaps?.[0]?.split(" ")[0];
  return key && Object.hasOwn(names, key) ? names[key] : null;
}

// A measured comparison already provides the browser evidence. Avoid restarting
// discovery or invalidating a verified build with unrelated shell commands.
export function readyForCloneDraft(tools: string[], starter: boolean, changed: number) {
  const capture = tools.lastIndexOf("clone_website");
  return starter && !changed && capture >= 0 && tools.length - capture - 1 >= 4;
}

export function visualRepairTool(name: string, inspections: number) {
  if (["write_file", "edit_file", "batch_edit_files"].includes(name)) return true;
  return inspections < 2 && ["read_file", "read_files", "search_files", "list_files", "find_files"].includes(name);
}

export function reviewClone(scores: number[], gaps: string[] | null, reviews: number, previous?: number,
  remaining?: number, previousRemaining?: number) {
  const error = Math.max(...scores);
  const needsWork = error > 0.01 || Boolean(gaps?.length);
  // Allow two repair cycles, then spend extra turns only on measurable progress.
  const improving = previous !== undefined && (previous - error >= Math.min(0.5, Math.max(0.001, previous * 0.05)) ||
    (error <= previous && remaining !== undefined && previousRemaining !== undefined && remaining < previousRemaining));
  return { error, repair: needsWork && (reviews < 2 || (reviews < 6 && improving)) };
}

export function canVerifyAtLimit(input: {
  changed: boolean; passed: boolean; stale: boolean; errors: number; pending: boolean;
}) {
  return input.changed && input.passed && !input.stale && !input.errors && !input.pending;
}
