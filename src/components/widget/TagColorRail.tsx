import type { RailItem } from "@/lib/categoryColors";

interface TagColorRailProps {
  /** 与标签按钮同一份条目：全部 → 自定义标签 → 未分类，顺序完全一致 */
  items: RailItem[];
  /** 每个标签的底色，取自 swatchColors(railItems)，与标签按钮同一取色 */
  colors: Record<string, string>;
  activeId: string;
  /** 悬停报的条数：待办视图数进行中，备忘视图数备忘 */
  countById: Record<string, number>;
  onSelect: (id: string) => void;
}

/**
 * 列表左缘的竖向色块列（三个视图都在）：一块代表一个标签，最上面是「全部」，
 * 点一下就按该标签筛选 —— 和顶部那颗标签按钮改的是同一个状态。
 *
 * 宽度只有 12px，色块 10×10 居中，右边只留 1px：再宽一点，色块和行里的
 * 内容之间就空出一条缝，看着像两套东西；再窄就贴到字上了。
 */
export function TagColorRail({ items, colors, activeId, countById, onSelect }: TagColorRailProps) {
  return (
    <div
      className="flex w-[12px] shrink-0 flex-col items-center gap-[6px] py-[6px] select-none"
      data-tauri-no-drag
    >
      {items.map((item) => {
        const active = item.id === activeId;
        return (
          <button
            key={item.id}
            type="button"
            aria-pressed={active}
            title={`${item.name}（${countById[item.id] ?? 0}）`}
            onClick={() => onSelect(item.id)}
            className="shrink-0 rounded-[3px]"
            style={{
              width: 10,
              height: 10,
              background: colors[item.id] ?? "rgba(255,255,255,0.06)",
              border: "1px solid var(--ln-theme-border)",
              // 选中的那块描一圈主题色，没选中的淡一点，一眼看出当前筛的是哪个
              boxShadow: active ? "0 0 0 1.5px var(--ln-theme-text)" : "none",
              opacity: active ? 1 : 0.62,
            }}
          />
        );
      })}
    </div>
  );
}
