import { estimatePulse } from "./clone-pulse";

﻿/** Project only bounded, declarative evidence from untrusted REA-Web JSON. */
type Row = Record<string, unknown>;
const row = (v: unknown): Row => v && typeof v === "object" && !Array.isArray(v) ? v as Row : {};
const rows = (v: unknown, limit = 12) => Array.isArray(v) ? v.slice(0, limit).map(row) : [];
const text = (v: unknown) => typeof v === "string" ? v.slice(0, 90) : "";
const scalar = (v: unknown) => typeof v === "number" || typeof v === "boolean" ? v : text(v);
const pick = (r: Row, keys: string[]) => Object.fromEntries(keys.filter(k => Object.hasOwn(r, k)).map(k => [k, scalar(r[k])]));
const styles = ["opacity", "transform", "translate", "scale", "rotate", "color", "backgroundColor", "borderColor",
  "borderRadius", "boxShadow", "filter", "clipPath", "visibility", "height", "width", "offset", "easing",
  "backgroundPosition", "backgroundSize", "backdropFilter", "outlineColor", "outlineWidth",
  "borderTopColor", "borderBottomColor", "letterSpacing", "fill", "stroke", "textDecorationLine"];
function changes(value: unknown) {
  const obj = row(value);
  return Object.fromEntries(styles.filter(k => Object.hasOwn(obj, k)).map(k => [k, pick(row(obj[k]), ["from", "to"])]));
}
function timing(effect: Row) {
  return {
    ...pick(effect, ["durationMs", "delayMs", "iterations", "direction", "easing", "fill", "pseudo"]),
    ...(effect.kind === "CSSTransition" ? { property: text(effect.name) } : {}),
    frames: rows(effect.keyframes, 8).map(frame => pick(frame, styles)),
  };
}
const transitions = (items: unknown) => rows(items, 4).map(timing);

export type Sample = { kind: string; label: string; spec: Row };

export function coverageLimits(input: unknown) {
  const report = row(input);
  const widgets = row(report.widgets);
  const limits: string[] = [];
  if (report.surfaces === null || row(report.surfaces).unavailable ||
      (!report.surfaces && rows(widgets.canvases).length)) limits.push("unobserved or covered surfaces");
  if (rows(widgets.embeds).length) limits.push("embedded frames");
  if (rows(widgets.menus).length) limits.push("menu states");
  if (rows(report.hover).some(item => item.skipped) || ["tablists", "disclosures", "carousels"].some(
    name => rows(widgets[name], 50).some(item => !item.tested))) limits.push("untested controls");
  if (rows(report.warnings).length) limits.push("partial probe");
  return limits;
}

// Compare response patterns, not exact pixels or timestamps from nondeterministic frames.
function surfaceSignature(spec: Row) {
  const frames = rows(spec.trace);
  const peak = (...phases: string[]) => Math.max(0, ...frames.filter(f => phases.includes(text(f.phase)))
    .map(f => Number(f.changedPct) || 0));
  const idle = peak("idle");
  const threshold = Math.max(0.2, idle * 1.6);
  const response = peak("left", "right") > threshold;
  return [idle >= 0.2, idle >= 20, response, response && peak("coast") > threshold,
    response && peak("settle") > threshold, spec.pointer];
}

export function motionSamples(input: unknown): Sample[] | null {
  const report = row(input);
  if (![report.onLoad, report.loops, report.hover, report.scrollTriggered].every(Array.isArray) || !report.widgets) return null;
  const widgets = row(report.widgets);
  const samples: Sample[] = [];
  const occurrences = new Map<string, number>();
  for (const box of rows(report.layout)) {
    const tag = text(box.tag);
    const index = (occurrences.get(tag) ?? 0) + 1;
    occurrences.set(tag, index);
    samples.push({ kind: "layout", label: tag + " " + index, spec: pick(box, [
      "x", "y", "width", "height", "background", "color", "font", "size", "weight", "line", "spacing",
      "bufferWidth", "bufferHeight",
    ]) });
  }
  for (const [index, surface] of rows(row(report.surfaces).samples, 2).entries()) {
    const pulse = rows(surface.colors, 3).length === 1 ? estimatePulse(rows(surface.trace, 7)) : undefined;
    samples.push({ kind: "surface", label: "surface " + (index + 1), spec: {
      ...pick(surface, ["tag", "width", "height", "top", "pointer"]),
      ...(pulse && { estimatedSine: pulse }),
      colors: rows(surface.colors, 3).map(c => pick(c, ["rgb", "count", "x", "y", "right", "bottom"])),
      trace: rows(surface.trace, 7).map(frame => pick(frame, ["phase", "ms", "pageMs", "center", "changedPct", "xPct", "yPct"])),
    } });
  }
  const add = (kind: string, item: Row, spec: Row) => {
    const target = item.target ? row(item.target) : item;
    samples.push({ kind, label: text(target.label) || text(target.role) || text(target.tag), spec });
  };
  for (const group of rows(widgets.tablists, 4)) {
    if (group.tested) add("tabs", group, {
      ...pick(group, ["orientation", "works", "arrowKeysMoveFocus"]),
      tabs: rows(group.tabs, 6).map(tab => pick(tab, ["label", "selected", "selectedAfterClick", "changedContent"])),
    });
  }
  for (const item of rows(widgets.disclosures, 6)) {
    if (item.tested) add("accordion", item, { ...pick(item, ["opens", "closesAgain"]), opening: transitions(item.openTransitions) });
  }
  for (const item of rows(widgets.carousels, 3)) {
    if (item.tested) add("carousel", item, pick(item, ["autoplays", "nextButtonWorks", "hasPrevious", "scrollSnap", "slides", "dots"]));
  }
  for (const bar of rows(report.stickyBars)) {
    const delta = changes(bar.changesOnScroll);
    if (Object.keys(delta).length) add("sticky", bar, delta);
  }
  for (const [kind, entries] of [["entrance", report.onLoad], ["loop", report.loops]] as const) {
    for (const effect of rows(entries)) add(kind, effect, timing(effect));
  }
  for (const group of rows(report.scrollTriggered, 6)) {
    for (const effect of rows(group.animations, 4)) add("scroll", effect, { sampledAt: scalar(group.scrollY), ...timing(effect) });
  }
  for (const track of rows(report.scrollTracks, 8)) {
    add("scroll", track, { positions: rows(track.frames, 8).map(frame => pick(frame, ["y", ...styles])) });
  }
  for (const item of rows(report.hover, 10)) {
    if (item.skipped) continue;
    const hover = changes(item.hover);
    const parts = rows(item.hoverParts, 3).map(part => changes(part.changes));
    const active = transitions(item.hoverTransitions);
    if (Object.keys(hover).length || parts.length || active.length) add("hover", item, { hover, parts, active });
    const press = changes(item.press);
    const pressed = transitions(item.pressTransitions);
    // The probe samples press mid-transition. Compare the actual keyframes instead of an interpolated matrix.
    if (pressed.length || Object.keys(press).length) add("press", item, pressed.length ? { pressed } : press);
  }
  return samples;
}

function comparableMotion(a: Sample, b: Sample) {
  if (a.kind !== "surface") return JSON.stringify(a.spec) === JSON.stringify(b.spec);
  if (JSON.stringify(surfaceSignature(a.spec)) !== JSON.stringify(surfaceSignature(b.spec))) return false;
  const original = row(a.spec.estimatedSine), actual = row(b.spec.estimatedSine);
  // Phase varies with browser startup. Only compare two independently fitted loops.
  if (!original.periodMs || !actual.periodMs) return true;
  return original.channel === actual.channel &&
    Math.abs(Number(actual.periodMs) / Number(original.periodMs) - 1) <= 0.1 &&
    Math.abs(Number(actual.midpoint) - Number(original.midpoint)) <= 8 &&
    Math.abs(Number(actual.amplitude) - Number(original.amplitude)) <= 8;
}

export function behaviorDiff(reference: Sample[], build: Sample[]) {
  const pool = [...build];
  const differences: { kind: string; label: string; expected: Row | null; actual: Row | null }[] = [];
  for (const sample of reference) {
    const same = (s: Sample) => s.kind === sample.kind && s.label === sample.label;
    const exact = pool.findIndex(s => same(s) && comparableMotion(sample, s));
    const index = exact >= 0 ? exact : pool.findIndex(same);
    const match = index < 0 ? null : pool.splice(index, 1)[0];
    if (exact < 0) differences.push({ kind: sample.kind, label: sample.label, expected: sample.spec, actual: match?.spec ?? null });
  }
  for (const extra of pool) differences.push({ kind: extra.kind, label: extra.label, expected: null, actual: extra.spec });
  return differences;
}

// Interleave categories so large entrance sequences cannot crowd out control states.
export function evidenceBudget<T extends { kind: string }>(samples: T[], characters: number) {
  const selected: T[] = [];
  const seen = new Set<string>();
  const rest = samples.filter(sample => {
    if (seen.has(sample.kind)) return true;
    seen.add(sample.kind);
    return false;
  });
  for (const sample of [...Array.from(seen, kind => samples.find(s => s.kind === kind)!), ...rest]) {
    const size = JSON.stringify(sample).length + 1;
    if (size > characters) continue;
    selected.push(sample);
    characters -= size;
  }
  return selected;
}
