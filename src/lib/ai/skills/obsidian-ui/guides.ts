/**
 * Original implementation guidance informed by rendered ObsidianUI examples and docs.
 * References: https://www.obsidianui.dev/components,
 * /docs/discover-button, /docs/hover-img, /docs/draggable-marquee.
 * No upstream component source, assets, dependencies, or branding are bundled here.
 */
export const COMPONENT_MOTION_GUIDE = `# Component composition and interaction craft

Use the visual principles observed in ObsidianUI to create original, product-specific interfaces. Choose the appropriate composition for the task and the existing project. Keep its brand palette, framework, typography, and shared components coherent.

## Compose a surface with intent

- Marketing and creative pages can pair a strong, compact headline with a quieter explanation and a clear action. Anchor the composition with real product imagery or a working interactive example. Balance asymmetry with shared alignment lines and generous, consistent spacing.
- Workspaces open on usable content. Use a compact sidebar, a clear page title and action row, meaningful filters, and a well-aligned list or table. Keep counts and timestamps tabular. Provide empty, busy, error-with-retry, and populated states.
- Establish depth with a small number of semantic surface tokens, fine separators, restrained borders, and crisp focus rings. For dark themes, use readable charcoal surfaces and measured contrast. Match light themes to their own accessible surface scale.
- Use the project's established design tokens. Prefer a few deliberate radii and one primary action treatment. Keep visual weight concentrated on the user's next step.

## Select interaction patterns by purpose

### Directional call to action

Give a key action a small directional cue. Move an arrow by 2–4 px on hover and focus, or translate a clipped background layer inside a fixed-size button. Keep the label readable throughout the transition. A destination uses an anchor with href. A form action uses a native button with the correct type. Respect disabled and pending states, and keep the hit target at least 32 px on desktop and 44 px on coarse pointers.

Implement simple feedback with CSS. This original recipe assumes a control containing an aria-hidden SVG with class action-arrow, using the project's semantic focus token.

\`\`\`css
.crafted-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.5rem;
  min-height: 2.5rem;
}
.crafted-action:focus-visible {
  outline: 2px solid var(--ring);
  outline-offset: 3px;
}
@media (prefers-reduced-motion: no-preference) {
  .crafted-action .action-arrow {
    transition: transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1);
  }
  .crafted-action:focus-visible .action-arrow {
    transform: translateX(3px);
  }
}
@media (hover: hover) and (prefers-reduced-motion: no-preference) {
  .crafted-action:hover:not(:disabled):not([aria-disabled="true"]) .action-arrow {
    transform: translateX(3px);
  }
}
@media (pointer: coarse) {
  .crafted-action { min-height: 44px; }
}
\`\`\`

### Image-led rows and galleries

For portfolios, case studies, or product collections, let aligned text rows share an image preview. Reveal it on hover and keyboard focus. Keep the title and destination usable when the image is absent. On touch layouts, show a thumbnail or a directly accessible gallery. Give images intrinsic dimensions, useful alt text, and a reserved aspect ratio. Use only project assets or appropriately licensed imagery.

### Text transitions

Use a short translate-and-opacity transition for a selected tab, changing status, or a concise supporting word. Keep the main heading and accessible name stable. If visual text is duplicated for a reel or flip treatment, hide the decorative duplicate from assistive technology. Keep essential copy readable with reduced motion and before hydration.

### Browsable media tracks

Choose a native horizontal scroll region with scroll snap, visible controls, and keyboard access for an image collection. If continuous movement is explicitly appropriate, include a pause control and pause while hovered, focused, or off screen. Disable autoplay for reduced motion. Decorative copies must be aria-hidden and contain no tabbable controls. Preserve vertical page scrolling on touch devices.

## Motion implementation

- Set a motion budget before coding. Use one signature interaction and a consistent feedback treatment for primary controls. Dense workspaces need concise feedback. Marketing pages can support a restrained opening sequence.
- Default to 120–240 ms for microinteractions. Animate transform and opacity, reserving layout space so animations cause no content shifts. Keep critical content visible from the initial render.
- Use hover and focus-visible together. Keep the focus indicator stable even when an inner icon or decorative layer moves. Preserve readable labels during every intermediate state.
- Use CSS for simple transitions. Reuse the project's existing motion library when orchestration needs it. A new dependency needs a concrete interaction requirement and compatibility with the current framework.
- In React, clean up listeners, observers, timers, and animation frames when components unmount. Suspend continuous effects when off screen or the document is hidden. Keep static layout server-rendered and isolate interactive leaves in client components.

## Critique and verify

1. Inspect the implementation at 390, 768, and 1440 px. Check wrapping, touch targets, table or gallery overflow, image sizing, and action hierarchy.
2. Tab through every animated control and activate it with the keyboard. Check pending, disabled, and error recovery behavior using real application state.
3. Emulate prefers-reduced-motion and confirm every meaningful action and piece of content stays available. Touch users must be able to reach every item.
4. Confirm cleanup and off-screen pausing for any continuous effect, and inspect the preview console for hydration or runtime errors.
5. Use existing preview tools and report the checks actually performed. A successful build alone leaves rendered interaction quality unverified.
`;
