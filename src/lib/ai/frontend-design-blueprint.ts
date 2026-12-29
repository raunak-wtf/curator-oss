import { tasteDirection } from "./skills/taste-skill";

export type FrontendDesignDepth = "none" | "lightweight" | "deep";

type DesignRequest = {
  prompt: string;
  isNewProject: boolean;
  hasVisualReference?: boolean;
  projectId: string;
};

const FRONTEND_TERMS = /\b(?:app|application|website|site|page|screen|frontend|front-end|ui|ux|dashboard|landing|homepage|home page|portfolio|store|shop|checkout|editor|inbox|chat|notes|calendar|settings|profile|navigation|navbar|sidebar|form|button|card|table|modal|responsive|mobile|tablet|desktop|theme|style|layout|component|visual|design|animation|animations|animate|motion|transition|transitions|hover)\b/i;
const BACKEND_ONLY_TERMS = /\b(?:api|webhook|cron|migration|database|schema|query|server action|backend|worker|queue|cache|authentication middleware|rate limit)\b/i;
const DEEP_TERMS = /\b(?:build|create|make|redesign|rebuild|recreate|landing|homepage|dashboard|portfolio|store|shop|application|website|design system|screenshot|mockup|reference|responsive)\b/i;

// Asking for palette tokens is different from supplying a palette.
const REFERENCE = /\b(?:brand|reference|mockup|screenshot|match|inspired by|style of)\b/i;
const COLOR_VALUE = /#[\da-f]{3,8}\b|\b(?:hsl|rgb|oklch)a?\(|\b(?:red|blue|green|orange|yellow|purple|pink|teal|indigo|gold|navy|beige|black|white|monochrome)\b/i;
const THEME = /\b(?:(?:dark|light) (?:mode|theme)|(?:existing|provided|our|same|specific) (?:theme|palette|colou?rs?|typography|font)|(?:palette|colou?rs?|theme|font)\s*:)/i;

export function classifyFrontendDesignWork(input: Omit<DesignRequest, "projectId">): FrontendDesignDepth {
  if (input.hasVisualReference) return "deep";
  const frontend = FRONTEND_TERMS.test(input.prompt);
  if (!frontend && BACKEND_ONLY_TERMS.test(input.prompt)) return "none";
  if (input.isNewProject) return "deep";
  if (!frontend) return "none";
  return DEEP_TERMS.test(input.prompt) ? "deep" : "lightweight";
}

export function starterIntent(input: DesignRequest) {
  if (!input.isNewProject || input.hasVisualReference || input.prompt.trim().split(/\s+/).length > 32 ||
      classifyFrontendDesignWork(input) === "none") return "";
  const publicPage = /\b(landing|portfolio|homepage|marketing|brochure)\b/i.test(input.prompt);
  const utility = /\b(timer|tracker|calculator|planner|editor|dashboard|converter|app|tool)\b/i.test(input.prompt);
  return [
    "Short brief: infer the smallest useful outcome. Keep the first implementation focused and test it before adding polish.",
    publicPage ? "Start with the actual offer or work. Make the primary link reach its destination on desktop and mobile."
      : utility ? "Open directly on the working tool. Check a realistic input, the resulting state change and how to reset or undo it."
      : "Choose the entry screen that best serves the stated goal. Do not add a marketing page to an operational product.",
    "Use the existing scaffold. Inspect only missing context, then write a runnable first version in a single batch. Avoid optional services.",
  ].join(" ");
}

export function createFrontendDesignBlueprint(input: DesignRequest) {
  const depth = classifyFrontendDesignWork(input);
  if (depth === "none") return null;
  const directed = [REFERENCE, COLOR_VALUE, THEME].some(pattern => pattern.test(input.prompt));
  const explore = input.isNewProject && !input.hasVisualReference && !directed;
  return { depth, direction: explore ? tasteDirection(input.projectId) : "" };
}

export function renderFrontendDesignBlueprint(blueprint: ReturnType<typeof createFrontendDesignBlueprint>) {
  return blueprint?.direction ? `### Taste Skill exploration\n${blueprint.direction}` : "";
}
