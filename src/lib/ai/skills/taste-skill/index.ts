// Native adaptation of https://github.com/Leonxlnx/taste-skill/tree/main/skills/taste-skill
import { createHash } from "node:crypto";

export const tasteSkill = `### Taste Skill
Follow the brief, supplied references and existing design system in that order. Preserve unrelated surfaces on edits. For new work silently compare several viable compositions using the actual content, available assets and primary action. Choose the strongest fit. Lead with the work, product or story on public pages. Open tools directly on a useful task with realistic data and visible controls. Use specific copy and credible assets. Never invent endorsements or metrics.
Adapt density and reading order to mobile, tablet and desktop. Make interactions real, including keyboard focus, loading, empty and error states where relevant.
Design motion around cause and effect. Keep initial content visible, preserve focus and scroll position, make transitions interruptible and use transform or opacity without layout jumps. Use short press feedback and slower spatial transitions only where they clarify navigation. Honor reduced motion and touch input. Check the narrowest layout with long content and the primary action in progress.`;

export const tasteGuide = `Identify the strongest available material first. A collection can lead with the collection itself. A complex tool can expose its main operation and result together. If an image is unavailable, compose around actual text or working UI instead of a placeholder. Keep the primary action easy to locate.
Vary scale, grouping and whitespace with the importance of each item. Use alignment and proximity before adding panels. Pair controls with their targets. Use a consistent icon family. At narrow widths decide what remains visible, what moves closer to the thumb and what can collapse.
Review the rendered first screen, a longer route and the main interaction. Check clipped type, image crops, competing accents, dead controls and overflow. Fix the most consequential issue and inspect again.`;

// Vary how the model explores a brief, without assigning a style to a business category.
export function tasteDirection(projectId: string) {
  const seed = createHash("sha256").update(projectId).digest();
  const pick = (index: number, options: string[]) => options[seed[index] % options.length];
  const composition = pick(0, [
    "one dominant subject with supporting details at its edges",
    "an asymmetric dialogue between content and action",
    "a strong typographic axis with contrasting scales",
    "a continuous sequence with an unexpected break in rhythm",
    "a compact index paired with a generous detail area",
  ]);
  const palette = pick(1, [
    "the materials people handle in this domain",
    "the light and shadow of the place where this is used",
    "ink, paper and marks on a subject-specific printed artifact",
    "hues sampled from the most important actual asset",
    "the tools and signals used by this audience",
    "a seasonal or geographic detail specific to the brief",
  ]);
  const type = pick(2, [
    "weight and width within one versatile family",
    "contrast between display lettering and quiet body text",
    "the rhythm of a publication familiar to this audience",
    "the proportions of signage or labels from this field",
  ]);
  const hue = Math.floor(seed[5] * 360 / 256);
  const tone = pick(3, ["deep and low-key", "pale and airy", "mid-tone and richly colored"]);
  const voice = pick(4, [
    "name a specific object or action",
    "lead with a concrete detail about the process",
    "address a practical question the visitor has",
    "use a concise descriptive title",
  ]);
  return `Explore ${composition}. Derive color from ${palette} and typography from ${type}. For this fresh project, consider a ${tone} foundation and CSS HSL hue ${hue} degrees as one candidate. Compare it with a direction drawn from the subject and discard any suggestion that conflicts with the audience, assets, usability or brief. For public pages, ${voice}. For utilities, lead with the core interaction and its result. Preserve explicit preferences, brand assets, existing styles and accessibility.`;
}
