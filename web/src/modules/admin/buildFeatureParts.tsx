// A repo's build features: one switch each, with a line saying what it does. The server lists only the features an enabled
// build environment can run (shownFeatures in src/build/features.ts).
import { useApi } from "../../api/client";
import type { BuildFeatureName, RepoBuildFeature, TrackedRepo } from "../../api/types";
import { Badge } from "../../ui/atoms/Badge";
import { Switch } from "../../ui/atoms/Switch";
import { Block } from "../../ui/molecules/Block";
import type { Write } from "./repoParts";

/** The features the dashboard shows a switch for; the server lists only those an enabled environment can run. */
const FEATURES: Partial<Record<BuildFeatureName, { name: string; line: string }>> = {
  "batch-build": { name: "Build batches", line: "Builds a merge batch's branch before AutoCraft opens the batch PR." },
  "pr-builds": { name: "Build pull requests", line: "Builds pull requests in a sandbox." },
};

function FeatureRow({ r, f, write }: { r: TrackedRepo; f: RepoBuildFeature; write: Write }) {
  const api = useApi();
  const { name, line } = FEATURES[f.feature]!;
  const patch = (on: boolean) => (cur: TrackedRepo): Partial<TrackedRepo> => ({ buildFeatures: cur.buildFeatures.map((x) => (x.feature === f.feature ? { ...x, on } : x)) });
  return (
    <li className="border-b border-line px-4 py-3 last:border-0">
      <div className="flex items-center gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium">{name}</div>
          <div className="text-sm text-ink/60">{line}</div>
        </div>
        {r.canManage ? (
          <Switch on={f.on} label={name} onChange={(on) => void write.run(`feature:${f.feature}:${r.name}`, () => api.repoAdmin.setBuildFeature(r.name, f.feature, on), { repo: r.name, patch: patch(on) })} />
        ) : (
          <Badge tone={f.on ? "ok" : "neutral"}>{f.on ? "On" : "Off"}</Badge>
        )}
      </div>
    </li>
  );
}

export function BuildFeatures({ r, write }: { r: TrackedRepo; write: Write }) {
  if (!r.buildFeatures.length) return null;
  return (
    <Block className="mt-4" flush title="Build features">
      <ul>
        {r.buildFeatures.filter((f) => f.feature in FEATURES).map((f) => (
          <FeatureRow key={f.feature} r={r} f={f} write={write} />
        ))}
      </ul>
    </Block>
  );
}
