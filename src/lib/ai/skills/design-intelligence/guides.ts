import { frontendDesignGuide } from "../frontend-design";
import { tasteGuide } from "../taste-skill";

export const DESIGN_GUIDE_TOPICS = ["frontend-design", "taste-skill"] as const;
export type DesignGuideTopic = (typeof DESIGN_GUIDE_TOPICS)[number];
export const DESIGN_GUIDE_LABELS: Record<DesignGuideTopic, string> = {
  "frontend-design": "Anthropic Frontend Design",
  "taste-skill": "Taste Skill",
};
export const DESIGN_GUIDES: Record<DesignGuideTopic, string> = {
  "frontend-design": frontendDesignGuide,
  "taste-skill": tasteGuide,
};
