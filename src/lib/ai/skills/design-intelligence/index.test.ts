import { describe, expect, it } from "vitest";
import type { Attachment, Project } from "../../../types";
import { DESIGN_GUIDES, DESIGN_GUIDE_LABELS, DESIGN_GUIDE_TOPICS } from "./guides";
import { interactiveTools, runInteractiveTool } from "../../interactive-tools";
import { buildSecurityPrompt } from "../../security-prompt";
import { buildPlanSystemPrompt, buildSystemPrompt } from "../../system-prompt";

const buildProject: Project = {
  id: "project-design-1",
  ownerId: "user-1",
  title: "Fieldnote Studio",
  description: "",
  status: "building",
  coverGradient: "aurora",
  sandboxId: "sandbox-1",
  previewUrl: null,
  publishSlug: null,
  publishedAt: null,
  showBadge: true,
  publicRemix: false,
  mode: "build",
  securitySource: null,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

const imageAttachment: Attachment = {
  id: "att-img-1",
  projectId: buildProject.id,
  ownerId: buildProject.ownerId,
  name: "landing-mockup.png",
  contentType: "image/png",
  size: 24_000,
  objectKey: "objects/landing-mockup.png",
  sandboxPath: "/home/daytona/app/uploads/att-img-1-landing-mockup.png",
  createdAt: new Date().toISOString(),
};

describe("native frontend skills", () => {
  it("exposes exactly two optional guides even with Cloud disabled", () => {
    const tool = interactiveTools.find(t => t.function.name === "read_design_guide");
    expect(DESIGN_GUIDE_TOPICS).toEqual(["frontend-design", "taste-skill"]);
    expect(tool?.function.parameters.properties).toMatchObject({ topic: { enum: DESIGN_GUIDE_TOPICS } });
    const read = (topic: string) => runInteractiveTool("read_design_guide", { topic }, { cloudEnabled: false, alreadyAsked: false });
    for (const topic of DESIGN_GUIDE_TOPICS) {
      expect(read(topic).output).toEqual(DESIGN_GUIDES[topic]);
      expect(read(topic).summary).toContain(DESIGN_GUIDE_LABELS[topic]);
    }
    expect(() => read("art-direction")).toThrow();
  });

  it("activates both skills in Build and Plan, respecting references", () => {
    for (const make of [buildSystemPrompt, buildPlanSystemPrompt]) {
      const prompt = make(buildProject, "/app", [imageAttachment]);
      expect(prompt).toContain("### Anthropic Frontend Design");
      expect(prompt).toContain("### Taste Skill");
      expect(prompt).toContain("Match layout");
      expect(make(buildProject, "/app")).not.toContain("Match layout");
      expect(prompt).not.toMatch(/art-direction|design-critique|reference-forensics|component-motion/);
    }
    const security = buildSecurityPrompt({ ...buildProject, mode: "security" }, "/app");
    expect(security).not.toMatch(/Taste Skill|Anthropic Frontend Design|read_design_guide/);
  });
});
