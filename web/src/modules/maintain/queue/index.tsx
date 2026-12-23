// Work queue: the tasks running and waiting. The merge trains are on the Merge train page (../merge-train).
import type { FeatureModule } from "../../../registry/types";
import { lazyView } from "../../../registry/lazyView";
import { t } from "../../../../../src/i18n/index.ts";

const QueueView = lazyView(() => import("../core/PagesV2"), "QueueV2View");

export const maintainQueueModule: FeatureModule = {
  id: "maintain-queue",
  permission: "viewer",
  routes: [{ path: "queue", scoped: true, view: { id: "maintain-queue", title: t("Work queue"), phone: QueueView, panels: [{ id: "main", title: t("Work queue"), component: QueueView, defaultSize: 100 }] } }],
};
