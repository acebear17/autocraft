// The item's full page, `/items/:repo/:number`: the item pane across the content width. Show list returns to the Items list with
// its last search and this item beside it; on phones the back link returns to the list alone.
import type { ViewProps } from "../../../registry/types";
import { itemPath } from "../../../lib/links";
import { useIsPhone } from "../../../shell/useMedia";
import { ItemPane } from "./ItemPane";
import { listHref, openKey } from "./itemsUrl";

export function ItemV2View({ params }: ViewProps) {
  const phone = useIsPhone();
  const item = { repo: params.repo!, number: Number(params.number) };
  return <ItemPane key={openKey(item)} item={item} mode="full" fullHref={itemPath(item.repo, item.number)} listHref={listHref(phone ? null : item)} />;
}
