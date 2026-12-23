// Merge train: when the queued PRs land. Each repo's merge train, grouped by car, with who queued each PR and filters for one's own PRs,
// one repo or words in the title. The page was called Merge train; /merge-train redirects here (shell/redirects.tsx).
import type { FeatureModule } from "../../../registry/types";
import { lazyView } from "../../../registry/lazyView";
import { t } from "../../../../../src/i18n/index.ts";

const MergeTrainView = lazyView(() => import("../core/PagesV2"), "MergeTrainV2View");

export const maintainMergeTrainModule: FeatureModule = {
  id: "maintain-merge-train",
  permission: "viewer",
  routes: [{ path: "merge-train", scoped: true, view: { id: "maintain-merge-train", title: t("Merge train"), phone: MergeTrainView, panels: [{ id: "main", title: t("Merge train"), component: MergeTrainView, defaultSize: 100 }] } }],
};
