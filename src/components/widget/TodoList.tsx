import { useMemo, useState } from "react";
import {
  SortableContext,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import type { Locale } from "@/i18n";
import { t } from "@/i18n";
import { sortTodos, bucketCompletedByTime } from "@/lib/todoSort";
import type { TodoItem } from "@/types/todo";
import { TodoRow } from "./TodoRow";

const emptyCenter =
  "flex min-h-0 flex-1 flex-col items-center justify-center px-4 py-6 text-center text-sm";
const emptyStyle = { color: "var(--ln-theme-text-secondary)" } as React.CSSProperties;

interface TodoListProps {
  locale: Locale;
  todos: TodoItem[];
  selectedId: string | null;
  editingId: string | null;
  emptyHint: string;
  /** 专注模式：仅未完成、只读列表 */
  focusMode?: boolean;
  /** 视图筛选：进行中 / 已完成 / 备忘（由 WidgetShell 的切换按钮控制） */
  todoView?: "active" | "completed" | "memo";
  /** 周日历选中日期（null 表示不筛选）；已完成视图按 completedTime 落在当天叠加过滤 */
  selectedDate?: number | null;
  /** true：六字渐变标记；false：旧式彩色圆点标记 */
  importanceMarkerStyle: boolean;
  /** 「全部」筛选时每行的标签标记（名字 + 底色）；按标签筛选时不传 */
  categoryChipById?: Record<string, { name: string; bg: string } | undefined> | null;
  onSelect: (id: string) => void;
  /** 双击进入编辑 */
  onStartEdit?: (id: string) => void;
  /** 长按进入排序模式 */
  onStartSort?: () => void;
  /** 排序模式：整行可拖动排序 */
  sorting?: boolean;
  onContextMenu: (e: React.MouseEvent, id: string) => void;
  onChangeText: (id: string, text: string) => void;
  onEndEdit: () => void;
  onToggleCompleted: (id: string) => void;
  /** 钉到桌面 / 从桌面取下（行右上角那颗图钉） */
  onToggleDesk?: (id: string) => void;
}

export function TodoList({
  locale,
  todos,
  selectedId,
  editingId,
  emptyHint,
  focusMode = false,
  todoView = "active",
  selectedDate = null,
  importanceMarkerStyle,
  categoryChipById = null,
  onSelect,
  onStartEdit,
  onStartSort,
  onContextMenu,
  onChangeText,
  onEndEdit,
  onToggleCompleted,
  onToggleDesk,
  sorting = false,
}: TodoListProps) {
  const { activeSorted, completedSorted, activeIds, completedBuckets, memoSorted } = useMemo(() => {
    // 备忘与待办同表，靠 isMemo 分开：待办的两条线一律不把备忘算进来
    const isMemo = (x: TodoItem) => !!x.isMemo;
    const active = todos.filter((x) => !x.completed && !isMemo(x));
    const memos = todos.filter(isMemo);
    let done = todos.filter((x) => x.completed && !isMemo(x));
    // completedTime 为空（历史数据）时回退到 updateTime
    const effCt = (x: TodoItem) => (x.completedTime > 0 ? x.completedTime : x.updateTime);
    // 叠加周日历选中日期：已完成按完成时间、备忘按添加时间落在当天
    if (selectedDate !== null) {
      const start = new Date(selectedDate);
      start.setHours(0, 0, 0, 0);
      const dayStart = start.getTime();
      const dayEnd = dayStart + 86_399_999;
      done = done.filter(
        (x) => effCt(x) >= dayStart && effCt(x) <= dayEnd,
      );
      return {
        activeSorted: sortTodos(active),
        completedSorted: sortTodos(done),
        activeIds: active.map((x) => x.id),
        completedBuckets: bucketCompletedByTime(done, locale),
        memoSorted: sortTodos(memos.filter((x) => x.createTime >= dayStart && x.createTime <= dayEnd)),
      };
    }
    return {
      activeSorted: sortTodos(active),
      completedSorted: sortTodos(done),
      activeIds: active.map((x) => x.id),
      completedBuckets: bucketCompletedByTime(done, locale),
      memoSorted: sortTodos(memos),
    };
  }, [todos, selectedDate, locale]);

  // 已完成视图：分组折叠态（默认全部展开）
  const [collapsedBuckets, setCollapsedBuckets] = useState<
    Record<string, boolean>
  >({});

  const renderRows = (list: TodoItem[]) =>
    list.map((todo) => (
      <TodoRow
        key={todo.id}
        todo={todo}
        locale={locale}
        focusMode={focusMode}
        importanceMarkerStyle={importanceMarkerStyle}
        category={categoryChipById ? categoryChipById[todo.categoryId] : undefined}
        selected={todo.id === selectedId}
        editing={todo.id === editingId}
        sorting={sorting}
        onSelect={() => onSelect(todo.id)}
        onStartEdit={onStartEdit ? () => onStartEdit(todo.id) : undefined}
        onStartSort={onStartSort}
        onContextMenu={(e) => onContextMenu(e, todo.id)}
        onChangeText={(text) => onChangeText(todo.id, text)}
        onEndEdit={onEndEdit}
        onToggleCompleted={() => onToggleCompleted(todo.id)}
        onToggleDesk={onToggleDesk ? () => onToggleDesk(todo.id) : undefined}
      />
    ));

  if (focusMode) {
    // 专注模式窗口是固定尺寸（宽度 × 2 或正方形），内容区填满并内部滚动
    if (activeSorted.length === 0) {
      return (
        <div
          className={`${emptyCenter} min-h-0 flex-1 whitespace-pre-line`}
          style={emptyStyle}
        >
          {emptyHint}
        </div>
      );
    }

    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="min-h-0 flex-1 overflow-y-auto">
          {renderRows(activeSorted)}
        </div>
      </div>
    );
  }

  // 备忘视图：只列备忘，行左缘用一条分类色块代表标签，没有完成框
  if (todoView === "memo") {
    if (memoSorted.length === 0) {
      return (
        <div className={emptyCenter} style={emptyStyle}>
          {selectedDate !== null
            ? (locale === "zh-CN" ? "该日期暂无备忘" : "No notes for this day")
            : t(locale, "emptyNoMemos")}
        </div>
      );
    }
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {/*
          备忘的字体与字号是独立设置：在这里把「内容字号 / 内容字体」两个变量
          换成备忘的那一对，TodoRow 内的正文、日期、行距计算全都自动跟随，
          不需要在行组件里分叉。
        */}
        <div
          className="min-h-0 flex-1 overflow-y-auto"
          style={
            {
              "--ln-content-font-size": "var(--ln-memo-font-size, 14px)",
              "--ln-content-font-family": "var(--ln-memo-font-family, inherit)",
            } as React.CSSProperties
          }
        >
          <SortableContext
            items={memoSorted.map((x) => x.id)}
            strategy={verticalListSortingStrategy}
          >
            {renderRows(memoSorted)}
          </SortableContext>
        </div>
      </div>
    );
  }

  if (todos.length === 0) {
    return (
      <div className={emptyCenter} style={emptyStyle}>
        {emptyHint}
      </div>
    );
  }

  // 已完成视图：按完成时间互斥分桶渲染（分组标题由 todoSort 一并算好）
  if (todoView === "completed") {
    const visibleBuckets = completedBuckets.filter((b) => b.items.length > 0);

    if (visibleBuckets.length === 0) {
      return (
        <div className={emptyCenter} style={emptyStyle}>
          {selectedDate !== null
            ? locale === "zh-CN"
              ? "该日期暂无已完成待办"
              : "No completed tasks for this day"
            : t(locale, "emptyNoCompleted")}
        </div>
      );
    }

    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="min-h-0 flex-1 overflow-y-auto">
          {visibleBuckets.map((bucket) => {
            const collapsed = collapsedBuckets[bucket.id] ?? false;
            return (
              <div key={bucket.id} data-tauri-no-drag>
                <button
                  type="button"
                  className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-sm hover:bg-[var(--ln-theme-surface-hover)]"
                  style={{ color: "var(--ln-theme-text)" }}
                  onClick={() =>
                    setCollapsedBuckets((prev) => ({
                      ...prev,
                      [bucket.id]: !collapsed,
                    }))
                  }
                >
                  <span>
                    {bucket.title} ({bucket.items.length})
                  </span>
                  <span
                    className="text-xs"
                    style={{ color: "var(--ln-theme-text-secondary)" }}
                    aria-hidden
                  >
                    {collapsed ? "▶" : "▼"}
                  </span>
                </button>
                {!collapsed ? (
                  <SortableContext
                    items={bucket.items.map((x) => x.id)}
                    strategy={verticalListSortingStrategy}
                  >
                    {renderRows(bucket.items)}
                  </SortableContext>
                ) : null}
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="min-h-0 flex-1 overflow-y-auto">
        {activeSorted.length === 0 ? (
          <div className={emptyCenter} style={emptyStyle}>
            {completedSorted.length > 0
              ? t(locale, "emptyNoActive")
              : emptyHint}
          </div>
        ) : (
          <SortableContext
            items={activeIds}
            strategy={verticalListSortingStrategy}
          >
            {renderRows(activeSorted)}
          </SortableContext>
        )}
      </div>
    </div>
  );
}
