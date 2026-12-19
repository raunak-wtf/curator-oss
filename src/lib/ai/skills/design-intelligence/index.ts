import { frontendDesign } from "../frontend-design";
import { tasteSkill } from "../taste-skill";

type Options = { hasImageAttachments?: boolean };

function context(options: Options, mode: "plan" | "build") {
  return [
    "## Built-in design intelligence system",
    "Apply only to frontend work. The two skills below are active automatically.",
    frontendDesign,
    tasteSkill,
    options.hasImageAttachments && "Use supplied images according to their role. Match layout, type, palette and proportions for a mockup. A logo alone is a brand asset.",
    mode === "plan"
      ? "Describe the chosen direction and how to validate it without implementing it."
      : "After substantial UI changes use inspect_preview on the affected routes. Compare against the brief, check responsive layouts and the primary interaction, fix visible issues and recheck. State any verification limits.",
  ].filter(Boolean).join("\n") + "\n\n";
}

export function designIntelligenceContext(options: Options = {}) {
  return context(options, "build");
}

export function planDesignIntelligenceContext(options: Options = {}) {
  return context(options, "plan");
}
