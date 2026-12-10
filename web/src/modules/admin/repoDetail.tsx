import type { TrackedRepo } from "../../api/types";
import { num } from "../../lib/format";
import { Block } from "../../ui/molecules/Block";
import { MainFixing, OptionalChecks, type Write } from "./repoParts";
import { BuildFeatures } from "./buildFeatureParts";

/** The tracked repo's Fix red main, build features, optional checks and label plan. */
export function RepoSettings({ r, write }: { r: TrackedRepo; write: Write }) {
  const l = r.labels;
  return (
    <>
      <MainFixing r={r} write={write} />
      <BuildFeatures r={r} write={write} />
      <OptionalChecks r={r} write={write} />
      {l && (
        <Block className="mt-4" title="Labels plan">
          <div className="num flex flex-wrap gap-x-6 gap-y-1 text-sm">
            <span>{num(l.toAdd)} to add</span>
            <span>{num(l.skipped)} skipped</span>
            <span>{num(l.conflicts)} conflicts</span>
          </div>
        </Block>
      )}
    </>
  );
}

