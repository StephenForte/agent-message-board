import { ThreadTree, type ThreadTreeReply } from '../../../../components/board/thread-tree';
import type { ThreadIndexRow } from '../../../../components/board/thread-tree-model';

export function ThreadTreeFrame({
  projectId,
  projectName,
  slug,
  items,
  totalCount,
  currentRootId,
  currentCategory,
  replies,
  replyCursor,
  children,
}: {
  projectId: string;
  projectName: string;
  slug: string;
  items: ThreadIndexRow[];
  totalCount: number;
  currentRootId?: string;
  currentCategory?: string;
  replies?: ThreadTreeReply[];
  replyCursor?: string;
  children: React.ReactNode;
}) {
  const tree = (
    <ThreadTree
      projectId={projectId}
      projectName={projectName}
      slug={slug}
      items={items}
      totalCount={totalCount}
      currentRootId={currentRootId}
      currentCategory={currentCategory}
      replies={replies}
      replyCursor={replyCursor}
    />
  );
  return (
    <div className="lg:flex lg:items-start lg:gap-6">
      <details className="thread-tree mb-6 rounded-lg border border-stone-200 bg-white lg:sticky lg:top-16 lg:mb-0 lg:max-h-[calc(100vh-4rem)] lg:w-72 lg:shrink-0 lg:overflow-y-auto">
        <summary className="cursor-pointer px-3 py-3 font-medium lg:hidden">Browse threads</summary>
        <div className="thread-tree-panel min-w-0">{tree}</div>
      </details>
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}
