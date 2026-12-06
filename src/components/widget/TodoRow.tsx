import { useEffect, useMemo, useRef, useState } from "react";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { Locale } from "@/i18n";
import { t } from "@/i18n";
import { COLOR_DOT_STYLE } from "@/lib/itemColors";
import { swatchInk } from "@/lib/categoryColors";
import { TODO_COLOR_CSS_VAR } from "@/lib/todoImportanceColors";
import { formatDueDate } from "@/lib/dueDate";
import {
  formatRecurrence,
  formatRecurrenceCollapsed,
  computeNextDueDate,
} from "@/lib/recurrence";
import type { TodoColorId, TodoItem } from "@/types/todo";
import { useNow } from "@/hooks/useNow";

/**
 * 内容区（待办行）排版规范 —— 完整模式与专注模式共用：
 *   · 字号来自设置里的「内容字号」（WidgetShell 写成 CSS 变量 --ln-content-font-size），
 *     14px 只是变量缺失时的兜底；单行 / 多行完全一致
 *   · 行距 1.6 倍：随字号缩放，多行时比 1.5 更舒展
 *   · 上下内边距各 6px；多行自动换行、高度弹性增长
 *   · 用内联样式固定字号 / 行高 / 字体：显示态与编辑态 textarea 必须完全一致。
 *     表单控件默认 font 与 padding 不受 Tailwind preflight 完全重置（v4 不再清零 padding），
 *     只靠 class 会让编辑时的字看起来更大。
 */
const TODO_TEXT_STYLE: React.CSSProperties = {
  fontSize: "var(--ln-content-font-size, 14px)",
  lineHeight: 1.6,
  fontFamily: "var(--ln-content-font-family, inherit)",
};

function todoImportanceWash(colorId: TodoColorId): React.CSSProperties {
  if (colorId === "hollow") return {};
  const color = TODO_COLOR_CSS_VAR[colorId];
  return {
    backgroundImage: `linear-gradient(to right, color-mix(in srgb, ${color} 30%, transparent), transparent)`,
    backgroundSize: "6em 1.6em",
    backgroundRepeat: "no-repeat",
    backgroundPosition: "left top",
  };
}
// 行距：原来 py-1.5（上下各 6px）行与行之间显得很空，收成 py-0.5（上下各 2px）
// 专注模式（FocusTodoRow）用这一套
const TODO_ROW_PAD_Y = "py-0.5";

/**
 * 完整模式正文块的竖向内边距。
 * **下内边距刻意留 0**：下方日期行的 marginTop 已经负责了间距，
 * 正文这边再留一份就会两个变量叠加、怎么调都调不准。
 * 于是「正文 → 日期」的可见距离只由 DATE_GAP_Y 一个数字决定。
 */
const DATE_BLOCK_PAD = "pt-0.5 pb-0";

/**
 * 创建 / 完成日期的字号。
 * 中文「六号」≈ 7.5pt ≈ 10px，用户反馈偏大，收成 9px（暂定值，要调改这一个数字）。
 * 进行中与已完成共用，保证两者显示格式一致。
 */
const DATE_FONT_SIZE = 9;

/**
 * 日期与正文之间的**可见**距离。
 *
 * 当前 0：日期紧贴正文的字形底部（不会压到字上）。
 * 想重叠就填负数；想松一点填 2~4。进行中与已完成共用。
 */
const DATE_GAP_Y = 0;

/** 日期到底边线的距离（用户指定 1px） */
const DATE_BOTTOM_PAD = 1;

/** 日期行的统一高度：带不带标签，创建时间那一行都占同样的高度 */
const DATE_ROW_HEIGHT = 12;

/**
 * 标签底色块的高度：比日期行矮 1px，保证「有标签」不会把这一行顶高。
 * 进行中与已完成都读它，两边的时间栏行盒才是同一个数。
 */
const DATE_CHIP_HEIGHT = DATE_ROW_HEIGHT - 1;

/**
 * 正文行高带来的「隐性空隙」系数（半行距）。
 *
 * 正文用 line-height: 1.6 排版（多行可读性需要），字号 F 时行盒高 1.6F，
 * 而中文（楷体等）字形的 em 盒约占 1.0F —— 多出来的部分平均分到上下，
 * 每侧约 (1.6 − 1.0) / 2 = 0.3F。14px 时就是 4.2px。
 *
 * 关键：这部分属于**行盒内部**，不是 margin/padding，
 * 所以只调间距是压不下去的（这正是「改了间距却没效果」的原因）。
 * 只能反过来用**负 margin** 把它吃掉。
 */
const CONTENT_HALF_LEADING = 0.3;

interface TodoRowProps {
  todo: TodoItem;
  locale: Locale;
  selected: boolean;
  editing: boolean;
  /** 专注模式：仅展示 + 勾选，无编辑/拖拽/右键 */
  focusMode?: boolean;
  /** 排序模式：整行可上下拖动，并带 iOS 那种"抖动"提示 */
  sorting?: boolean;
  /** true：正文六字渐变；false：旧式彩色圆点 */
  importanceMarkerStyle: boolean;
  /** 所属标签（仅在「全部」筛选下传入，用于行尾带底色的标签） */
  category?: { name: string; bg: string };
  onSelect: () => void;
  /** 双击进入编辑（可选：专注模式只读，不传即可） */
  onStartEdit?: () => void;
  /** 长按进入排序模式（iOS 那种"按住开始抖动"） */
  onStartSort?: () => void;
  onContextMenu: (e: React.MouseEvent) => void;
  onChangeText: (text: string) => void;
  onEndEdit: () => void;
  onToggleCompleted: () => void;
  /** 钉到桌面 / 从桌面取下（行右上角那颗图钉） */
  onToggleDesk?: () => void;
}

export function TodoRow(props: TodoRowProps) {
  if (props.focusMode) {
    return (
      <FocusTodoRow
        todo={props.todo}
        locale={props.locale}
        importanceMarkerStyle={props.importanceMarkerStyle}
        onToggleCompleted={props.onToggleCompleted}
      />
    );
  }
  return <ManagementTodoRow {...props} />;
}

function FocusTodoRow({
  todo,
  locale,
  importanceMarkerStyle,
  onToggleCompleted,
}: {
  todo: TodoItem;
  locale: Locale;
  importanceMarkerStyle: boolean;
  onToggleCompleted: () => void;
}) {
  const dotStyle = importanceMarkerStyle
    ? COLOR_DOT_STYLE.hollow
    : COLOR_DOT_STYLE[todo.colorId];

  return (
    <div
      data-tauri-no-drag
      className="flex cursor-default items-center gap-1 px-2 sm:px-3"
      style={{
        borderBottom: `1px solid var(--ln-theme-border)`,
        // 与完整模式一致：置顶用极轻的琥珀底色提示（不再用文字标注）
        background: todo.pinned ? "rgba(251, 191, 36, 0.10)" : "transparent",
      }}
    >
      {todo.isRecurring ? (
        <button
          type="button"
          data-tauri-no-drag
          aria-label={t(locale, "menuDone")}
          title={locale === "zh-CN" ? "完成本轮循环" : "Complete this cycle"}
          className="relative flex h-6 w-6 shrink-0 items-center justify-center rounded-full outline-none transition focus-visible:ring-2 focus-visible:ring-white/50"
          onClick={(e) => {
            e.stopPropagation();
            onToggleCompleted();
          }}
        >
          <span
            className="flex h-[0.7rem] w-[0.7rem] items-center justify-center rounded-full"
            style={{ ...dotStyle }}
          />
          {/* 循环角标已去掉：条目本身不加符号，循环只标在时间前面 */}
        </button>
      ) : (
        <button
          type="button"
          data-tauri-no-drag
          aria-label={t(locale, "menuDone")}
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full outline-none transition focus-visible:ring-2 focus-visible:ring-white/50"
          onClick={(e) => {
            e.stopPropagation();
            onToggleCompleted();
          }}
        >
          <span
            className="flex h-[0.7rem] w-[0.7rem] items-center justify-center rounded-full"
            style={{ ...dotStyle }}
          />
        </button>
      )}
      {/*
        正文与完整模式共用同一套排版令牌（TODO_TEXT_STYLE / TODO_ROW_PAD_Y），
        圆点标记也与完整模式一致；多行内容同样换行完整显示。
        窗口高度改由渲染后实测得出，所以这里不再固定单行。
      */}
      <div className={`flex min-w-0 flex-1 flex-col ${TODO_ROW_PAD_Y}`}>
        <span
          className="whitespace-pre-wrap break-words"
          style={{
            color: "var(--ln-theme-text)",
            ...TODO_TEXT_STYLE,
            ...(importanceMarkerStyle ? todoImportanceWash(todo.colorId) : {}),
          }}
        >
          {todo.text || (locale === "zh-CN" ? "（空）" : "(empty)")}
        </span>
      </div>
    </div>
  );
}

/**
 * 时间戳 →「9月28日」。
 *
 * 刻意不做「今天 / 明天」这种相对化：创建与完成日期是已经发生的事实，
 * 用绝对日期表述更清楚；跨年时补上年份避免歧义。
 */
/** 时间一律到分钟（按用户要求，设置里不再有开关） */
function formatStamp(ts: number, locale: Locale): string {
  if (!ts || ts <= 0) return "";
  const d = new Date(ts);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  const m = d.getMonth() + 1;
  const day = d.getDate();
  const p = (n: number) => String(n).padStart(2, "0");
  const time = `${p(d.getHours())}:${p(d.getMinutes())}`;

  if (locale === "en") {
    return sameYear
      ? `${p(m)}/${p(day)} ${time}`
      : `${p(m)}/${p(day)}/${d.getFullYear()} ${time}`;
  }
  return sameYear
    ? `${p(m)}月${p(day)}日 ${time}`
    : `${d.getFullYear()}年${p(m)}月${p(day)}日 ${time}`;
}

/**
 * 已完成行的时间写法：「开始时间～完成时间」。
 * 同一天只写一次日期：10月31日 09:12～16:40；跨天则两边都带日期。
 */
function formatCompletedRange(start: number, end: number, locale: Locale): string {
  const from = formatStamp(start, locale);
  const to = formatStamp(end, locale);
  if (!from) return to;
  if (!to) return from;
  if (new Date(start).toDateString() !== new Date(end).toDateString()) {
    return `${from}～${to}`;
  }
  const cut = to.indexOf(" ");
  return `${from}～${cut > 0 ? to.slice(cut + 1) : to}`;
}

function ManagementTodoRow({
  todo,
  locale,
  selected,
  editing,
  onSelect,
  onStartEdit,
  onStartSort,
  onContextMenu,
  onChangeText,
  onEndEdit,
  onToggleCompleted,
  sorting = false,
  importanceMarkerStyle,
  category,
  onToggleDesk,
}: Omit<TodoRowProps, "focusMode">) {
  const dotStyle = importanceMarkerStyle
    ? COLOR_DOT_STYLE.hollow
    : COLOR_DOT_STYLE[todo.colorId];
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // 循环规则默认收起成一行，点一下才展开
  const [recurOpen, setRecurOpen] = useState(false);

  /*
    长按进入排序模式（iOS 那种"按住开始抖动"）。
    放在正文按钮上而不是整行上：整行铺了 dnd-kit 的 pointer 监听，
    再挂自己的 onPointerDown 会把它覆盖掉，拖动就没了。
    长按触发后要把紧随其后的 click 吞掉，否则会顺带选中/进编辑。
  */
  const LONG_PRESS_MS = 520;
  const pressTimer = useRef<number | null>(null);
  const longPressed = useRef(false);

  const cancelPress = () => {
    if (pressTimer.current !== null) {
      window.clearTimeout(pressTimer.current);
      pressTimer.current = null;
    }
  };

  const handlePressStart = () => {
    if (sorting || !onStartSort) return;
    cancelPress();
    pressTimer.current = window.setTimeout(() => {
      pressTimer.current = null;
      longPressed.current = true;
      onStartSort();
    }, LONG_PRESS_MS);
  };

  const handleTextClick = () => {
    if (longPressed.current) {
      longPressed.current = false;
      return;
    }
    onSelect();
  };

  // 只有在「排序模式」里才允许拖动 —— 平时整行可拖会和单击选中 / 双击编辑打架
  const sortable = useSortable({
    id: todo.id,
    disabled: !sorting || todo.completed,
    data: { type: "todo" as const },
  });

  // 每分钟刷新当前时间戳，确保逾期状态能自动更新
  const now = useNow(60_000);

  const dueLabel = useMemo(() => {
    if (todo.dueDate <= 0) return null;
    const loc = locale === "en" ? "en" : "zh-CN";

    // 循环待办：如果当前 dueDate 已过期，展示自动推进后的下一次时间
    if (todo.isRecurring && todo.dueDate <= Date.now()) {
      const nextDue = computeNextDueDate(
        Date.now(),
        todo.recurrenceType,
        todo.recurrenceConfig,
        todo.dueDate,
      );
      if (nextDue > 0) {
        return formatDueDate(nextDue, loc);
      }
      return null;
    }
    return formatDueDate(todo.dueDate, loc);
  }, [
    todo.dueDate,
    todo.isRecurring,
    todo.recurrenceType,
    todo.recurrenceConfig,
    locale,
    now,
  ]);

  const recurrenceLabel = useMemo(() => {
    if (!todo.isRecurring) return null;
    const loc = locale === "en" ? "en" : "zh-CN";
    // 折叠只露前两个时间点，点开才把全部列出来
    return recurOpen
      ? formatRecurrence(todo.recurrenceType, todo.recurrenceConfig, loc, todo.dueDate)
      : formatRecurrenceCollapsed(
          todo.recurrenceType,
          todo.recurrenceConfig,
          loc,
          todo.dueDate,
        );
  }, [
    todo.isRecurring,
    todo.recurrenceType,
    todo.recurrenceConfig,
    todo.dueDate,
    locale,
    recurOpen,
  ]);

  // 进入编辑态时，光标定位到文本末尾
  useEffect(() => {
    if (editing && textareaRef.current) {
      const el = textareaRef.current;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    }
  }, [editing]);

  // 编辑态高度自适应：换行后行数变多时输入框跟着长高，避免出现内部滚动条
  useEffect(() => {
    if (!editing) return;
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [editing, todo.text]);

  const style = {
    transform: CSS.Transform.toString(sortable.transform),
    transition: sortable.transition,
  };

  return (
    <div
      ref={sortable.setNodeRef}
      {...sortable.attributes}
      {...sortable.listeners}
      data-tauri-no-drag
      onContextMenu={(e) => {
        e.preventDefault();
        onContextMenu(e);
      }}
      className={
        /*
          用 gap-x-1 而不是 gap-1：
          这个容器是 flex-wrap，日期行靠 w-full 换到第二行，
          而 gap-1 会**连行与行之间也加 4px 行间距**（row-gap），
          那 4px 是隐形的第三方来源，导致内容与日期的间距怎么调都偏大。
          换成 gap-x-1 只保留列间距，行间距归零，间距完全交给 marginTop 控制。
        */
        "ln-row flex cursor-default flex-wrap items-center gap-x-1 px-2 touch-none sm:px-3 " +
        (sortable.isDragging ? "opacity-0" : "") +
        (!selected ? " hover:bg-[var(--ln-theme-surface-hover)]" : "")
      }
      style={{
        ...style,
        borderBottom: `1px solid var(--ln-theme-border)`,
        /*
          置顶不再用「↑ 置顶」文字标注，改成一层极轻的琥珀底色提示。
          优先级：选中 > 置顶 > 普通（选中是操作反馈，必须盖过置顶底色）。
        */
        background: selected
          ? "var(--ln-theme-surface-active)"
          : todo.pinned
            ? "rgba(251, 191, 36, 0.10)"
            : "transparent",
      }}
    >
      {/*
        独立显示：把这一条单独摊成桌面上一张纸，叠在这一行右上角的字上方，不另占一列（用户指定）。
        悬停这一行才现身；已经摊出去的那条一直亮着，一眼看出谁在桌上。
      */}
      {onToggleDesk ? (
        <button
          type="button"
          data-tauri-no-drag
          className={"ln-desk-pin" + (todo.deskPinned ? " on" : "")}
          style={{ color: todo.deskPinned ? "var(--ln-theme-today)" : "var(--ln-theme-text-secondary)" }}
          title={t(locale, todo.deskPinned ? "noteUnpinRow" : "menuPinDesk")}
          aria-label={t(locale, todo.deskPinned ? "noteUnpinRow" : "menuPinDesk")}
          aria-pressed={!!todo.deskPinned}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            onToggleDesk();
          }}
        >
          <svg width="11" height="11" viewBox="0 0 16 16" aria-hidden>
            <path
              d="M8 1.6 10.4 6v2.2l1.6 1.4v1.3H4v-1.3L5.6 8.2V6L8 1.6Zm0 11v1.8"
              fill={todo.deskPinned ? "currentColor" : "none"}
              stroke="currentColor"
              strokeWidth="1.3"
              strokeLinejoin="round"
            />
          </svg>
        </button>
      ) : null}
      {/*
        备忘：完成框换成一条分类色块（占位宽度与完成框一致，行高与正文起点都不变）。
        靠左放而不是居中：左缘那列色块离这条只有 13px，居中会空出 20px 像两回事。
      */}
      {todo.isMemo ? (
        <span
          aria-hidden
          data-tauri-no-drag
          className="flex h-6 w-6 shrink-0 items-center justify-start pl-[4px]"
        >
          <span
            style={{
              width: 4,
              height: 18,
              borderRadius: 2,
              background:
                category && category.bg && category.bg !== "none"
                  ? category.bg
                  : "var(--ln-theme-border)",
            }}
          />
        </span>
      ) : todo.isRecurring ? (
        <button
          type="button"
          data-tauri-no-drag
          aria-label={t(locale, "menuDone")}
          title={locale === "zh-CN" ? "完成本轮循环" : "Complete this cycle"}
          className={
            "relative flex h-6 w-6 shrink-0 items-center justify-center rounded-full outline-none transition " +
            "focus-visible:ring-2 focus-visible:ring-white/50"
          }
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            onToggleCompleted();
          }}
        >
          <span
            className="flex h-[0.7rem] w-[0.7rem] items-center justify-center rounded-full"
            style={{ ...dotStyle }}
          />
        </button>
      ) : (
        <button
          type="button"
          data-tauri-no-drag
          aria-pressed={todo.completed}
          aria-label={todo.completed ? t(locale, "menuUndone") : t(locale, "menuDone")}
          className={
            "flex h-6 w-6 shrink-0 items-center justify-center rounded-full outline-none transition " +
            "focus-visible:ring-2 focus-visible:ring-white/50"
          }
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            onToggleCompleted();
          }}
        >
          <span
            className={
              "flex h-[0.7rem] w-[0.7rem] items-center justify-center rounded-full text-[0.4rem] font-semibold leading-none" +
              (todo.completed ? " text-[var(--ln-theme-text)]" : "")
            }
            style={dotStyle}
          >
            {todo.completed ? "✓" : null}
          </span>
        </button>
      )}
      <button
        type="button"
        data-tauri-no-drag
        className={
          "flex min-w-0 flex-1 items-center text-left cursor-pointer bg-transparent border-0" +
          // 排序模式：iOS 那种轻微抖动，提示"这一项现在可以拖"
          (sorting ? " ln-jiggle" : "")
        }
        onClick={handleTextClick}
        onDoubleClick={onStartEdit}
        onPointerDown={handlePressStart}
        onPointerUp={cancelPress}
        onPointerLeave={cancelPress}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onSelect();
          }
        }}
      >
        {/* 编辑态文本框与显示态完全对齐：rows=1 + 同一套竖向内边距（pt-0.5 pb-0） */}
        {editing ? (
          <textarea
            ref={textareaRef}
            data-tauri-no-drag
            className="w-0 flex-1 resize-none bg-transparent pt-0.5 pb-0 outline-none ring-0"
            style={{ color: "var(--ln-theme-text)", ...TODO_TEXT_STYLE }}
            rows={1}
            value={todo.text}
            onChange={(e) => onChangeText(e.target.value)}
            onBlur={onEndEdit}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.stopPropagation();
                (e.target as HTMLTextAreaElement).blur();
              } else if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                e.stopPropagation();
                (e.target as HTMLTextAreaElement).blur();
              } else if (e.key === "Enter" && e.shiftKey) {
                e.stopPropagation(); // 允许默认换行，阻止冒泡到父按钮
              } else if (e.key === " ") {
                e.stopPropagation(); // 允许输入空格，阻止冒泡到父按钮
              }
            }}
          />
        ) : (
          <div className={`flex min-w-0 flex-1 flex-col ${DATE_BLOCK_PAD}`}>
            <span
              className={
                "whitespace-pre-wrap break-words" +
                (todo.completed && !todo.isRecurring ? " opacity-50 line-through" : "")
              }
              style={{
                color: "var(--ln-theme-text)",
                ...TODO_TEXT_STYLE,
                ...(importanceMarkerStyle && !todo.isMemo ? todoImportanceWash(todo.colorId) : {}),
              }}
            >
              {todo.text || (locale === "zh-CN" ? "（空）" : "(empty)")}
            </span>
            {(dueLabel || recurrenceLabel) ? (
              <div className="mt-0.5 flex min-w-0 items-baseline gap-1.5">
                {recurrenceLabel ? (
                  /*
                    循环规则默认只显示一行、超出用省略号（多个星期 × 多个时间点会很长），
                    点这一行才展开看全部。
                  */
                  <span
                    role="button"
                    tabIndex={-1}
                    data-tauri-no-drag
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      e.preventDefault();
                      setRecurOpen((v) => !v);
                    }}
                    className={
                      "min-w-0 flex-1 cursor-pointer text-xs " +
                      (recurOpen ? "break-words" : "truncate")
                    }
                    style={{ color: "var(--ln-theme-text-secondary)" }}
                  >
                    ↻ {recurrenceLabel}
                  </span>
                ) : null}
                {dueLabel ? (
                  <span className="flex shrink-0 items-center gap-0.5 text-xs"
                    style={{ color: todo.completed ? "var(--ln-theme-text-muted)" : "var(--ln-theme-text-secondary)" }}
                  >
                    <AlarmIcon />
                    {dueLabel}
                  </span>
                ) : null}
              </div>
            ) : null}
          </div>
        )}
      </button>

      {/*
        日期行：
          · 独占一整行：父级 flex-wrap + 这里的 w-full，横跨整行宽度
          · 进行中：创建时间；已完成：「开始～完成」一段 —— 都落在**右下角**
          · 左右各内缩 1 个字符（1em 跟着字号走，改字号内缩同步变）
          · 与正文之间固定 DATE_GAP_Y（暂定 6px），日期贴着行底
      */}
      {todo.completed || todo.createTime > 0 ? (
        <div
          className="flex w-full items-center justify-end"
          style={{
            fontSize: DATE_FONT_SIZE,
            // 行高 1：日期自身不再产生额外半行距
            lineHeight: 1,
            // 固定行高：有标签 / 没标签的词条，创建时间这一行占的高度一致
            height: DATE_ROW_HEIGHT,
            /*
              ★ 关键：alignSelf: flex-start
              容器是 flex-wrap + items-center，日期行是**换行项**。
              在 items-center 下，负的 marginTop 会被上下平分，
              实际只上移一半（4.2px 的补偿只剩 2.1px）——
              表现就是「既没贴住、也没重叠」。改成顶对齐后负 margin 全额生效。
            */
            alignSelf: "flex-start",
            /*
              让「正文 → 日期」的**可见**间距正好等于 DATE_GAP_Y。

              正文行盒 = 1.6 × 正文字号，字形只占约 (1 − 2×CONTENT_HALF_LEADING)，
              所以字形下方天然多出 CONTENT_HALF_LEADING × 正文字号 的空白；
              正文块的下内边距已刻意设为 0，于是：

                可见间距 = 半行距 + 这个 marginTop

              反推 marginTop = DATE_GAP_Y − 半行距。
              DATE_GAP_Y 可以填 0 甚至负数（负得越多，日期越往内容贴）。
            */
            marginTop: `calc(${DATE_GAP_Y}px - ${CONTENT_HALF_LEADING} * var(--ln-content-font-size, 14px))`,
            // 左右各内缩 1 个字符；底部留 DATE_BOTTOM_PAD —— 即「日期 → 底边线」的距离
            padding: `0 1em ${DATE_BOTTOM_PAD}px`,
          }}
        >
          {/*
            右下角的日期：
              · 进行中 —— 创建时间
              · 已完成 —— 「开始时间～完成时间」合成一段（同一天时后面只留时刻）
          */}
          {/* 标签名放在日期同一行的前面，底色与标签按钮、管理面板同一取色（备忘走左缘色块，不叠这套） */}
          {category && !todo.isMemo ? (
            <span
              className="max-w-[55px] shrink-0 truncate"
              style={{
                fontSize: DATE_FONT_SIZE - 0.5,
                background: category.bg,
                color: swatchInk(category.bg),
                border: category.bg.startsWith("#")
                  ? "none"
                  : "1px solid var(--ln-theme-border)",
                borderRadius: 3,
                padding: "0 3px",
                // 定高 + 垂直居中：标签块不会把日期行顶高，两个视图的行盒完全一致
                display: "inline-flex",
                alignItems: "center",
                height: DATE_CHIP_HEIGHT,
                lineHeight: 1,
                marginRight: 4,
              }}
            >
              {category.name}
            </span>
          ) : null}
          <span
            style={{
              color: "var(--ln-theme-text-muted)",
              // 已完成的「开始～完成」比创建时间长，禁掉折行才不会让它掉出这个 12px 行盒
              whiteSpace: "nowrap",
            }}
          >
            {todo.completed
              ? formatCompletedRange(
                  todo.createTime,
                  todo.completedTime || todo.updateTime,
                  locale,
                )
              : formatStamp(todo.createTime, locale)}
          </span>
        </div>
      ) : null}
    </div>
  );
}

/** 截止时间前的小闹钟：跟着文字颜色走，字号用 em 与行内文字等比 */
function AlarmIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      style={{ width: "0.95em", height: "0.95em", flexShrink: 0 }}
    >
      <circle cx="12" cy="13" r="8" />
      <path d="M12 9.5V13l2.5 2.5" />
      <path d="M5 3 2.6 5.4M19 3l2.4 2.4" />
    </svg>
  );
}
