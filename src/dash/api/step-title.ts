// A pipeline step's name as the dashboard shows it.
import { knownStep } from "../../runner/steps.ts";

export const humanize = (id: string): string => { const t = id.replace(/[-_]+/g, " ").trim(); return t.charAt(0).toUpperCase() + t.slice(1); };
export const stepTitle = (id: string): string => knownStep(id)?.title ?? humanize(id);
