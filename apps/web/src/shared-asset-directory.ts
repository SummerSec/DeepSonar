import { AssetReadError, type SharedAssetPage } from "./api";

export const PAGE_SIZE = 50;
const windowSize = 3 * PAGE_SIZE;
export type PageAction = "first" | "previous" | "next" | "refresh";
export type AssetWindow = Pick<SharedAssetPage, "items" | "counts" | "offset" | "result_revision">;

// 按页滑动，只保留相邻三页。翻页只取新增的一页，重读也不从目录开头逐页追赶。
// result_revision 仅保证当前筛选组的版本成员与顺序一致，不作为保留行的元数据快照；
// 打开或编辑保留行时，由详情抽屉重新读取 GET /shared-assets/:id 取得最新摘要、ETag 与分类修订。
export async function readAssetWindow(
  previous: AssetWindow | null,
  action: PageAction,
  match: "exact" | "suggested",
  read: (offset: number) => Promise<SharedAssetPage | undefined>,
): Promise<AssetWindow | undefined> {
  const forward = action === "next";
  const backward = action === "previous";
  const start = previous?.offset ?? 0;
  const visible = previous?.items.length ?? 0;
  let offset = action === "first" ? 0 : backward ? Math.max(0, start - PAGE_SIZE)
    : forward ? Math.max(start, start + visible + PAGE_SIZE - windowSize) : start;
  const size = action === "first" ? PAGE_SIZE : forward || backward ? Math.min(windowSize, visible + PAGE_SIZE)
    : Math.max(PAGE_SIZE, visible);
  const retained = previous?.items ?? [];
  const items = forward ? retained.slice(offset - start) : backward ? retained.slice(0, windowSize - PAGE_SIZE) : [];
  let revision = forward || backward ? previous?.result_revision : undefined;
  let restarted = false;
  for (;;) {
    const prepend = backward && !restarted;
    const position = prepend ? offset : offset + items.length;
    const page = await read(position);
    if (!page) return;
    const total = page.counts[match];
    if (page.offset !== position || page.items.length !== Math.min(PAGE_SIZE, Math.max(0, total - position))) {
      throw new AssetReadError("未能取得完整的一页文件，请重试。", "retry");
    }
    if ((revision !== undefined && revision !== page.result_revision) || (offset > 0 && offset >= total)) {
      if (restarted) throw new AssetReadError("目录仍在变化，请重试。", "retry");
      restarted = true;
      // 如果原范围已消失，回到仍有内容的最后一页。不得把不同版本清单的行拼在一起。
      offset = Math.min(offset, Math.max(0, Math.ceil(total / PAGE_SIZE) - 1) * PAGE_SIZE);
      // 探测页不参与合并。重读第一份响应决定新修订，此后有变化才提示重试。
      revision = undefined;
      items.length = 0;
      continue;
    }
    revision = page.result_revision;
    if (prepend) items.unshift(...page.items);
    else items.push(...page.items);
    if (prepend || !page.items.length || items.length >= size || offset + items.length >= total) {
      return { items, counts: page.counts, offset, result_revision: revision };
    }
  }
}
