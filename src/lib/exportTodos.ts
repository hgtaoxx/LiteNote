import { save } from "@tauri-apps/plugin-dialog";
import { writeTextFile } from "@tauri-apps/plugin-fs";
import type { TodoItem } from "@/types/todo";
import type { Locale } from "@/i18n";

/**
 * 格式化时间戳为 YYYY-MM-DD HH:mm
 */
function formatTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * 生成待办导出文本内容。
 * 未完成区段：内容 + 截止时间（如有）
 * 已完成区段：内容 + 完成时间
 * 两条元数据（编号 / 更新时间）是导入用来「认出同一条待办、比时间谁新」的依据，
 * 放在每条的最后，不影响人读。
 */
export function generateExportContent(
  todos: TodoItem[],
  locale: Locale,
): string {
  const isZh = locale === "zh-CN";

  // 未完成（pinned 优先，再按 sortOrder 排序）——备忘单独一个区段，不混进来
  const active = todos
    .filter((t) => !t.completed && !t.isMemo)
    .sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return a.sortOrder - b.sortOrder;
    });

  // 已完成（按完成时间倒序）
  const completed = todos
    .filter((t) => t.completed && !t.isMemo)
    .sort((a, b) => b.completedTime - a.completedTime);

  // 备忘（pinned 优先，再按 sortOrder，和面板里的备忘视图同一次序）
  const memos = todos
    .filter((t) => t.isMemo)
    .sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return a.sortOrder - b.sortOrder;
    });

  const contentLabel = isZh ? "内容" : "Content";
  const dueDateLabel = isZh ? "截止时间" : "Due date";
  const completedTimeLabel = isZh ? "完成时间" : "Completed time";
  const createTimeLabel = isZh ? "添加时间" : "Added";
  const idLabel = isZh ? "编号" : "Id";
  const updateTimeLabel = isZh ? "更新时间" : "Updated";
  const sectionUncompleted = isZh ? "【未完成待办】" : "[Uncompleted]";
  const sectionCompleted = isZh ? "【已完成待办】" : "[Completed]";
  /** 备忘靠这个区段标签与待办分开：落在【备忘】里的条目导入时就是备忘 */
  const sectionMemos = isZh ? "【备忘】" : "[Notes]";

  const metaLines = (todo: TodoItem): string[] => [
    `${idLabel}：${todo.id}`,
    `${updateTimeLabel}：${formatTime(todo.updateTime || todo.createTime)}`,
    "",
  ];

  const lines: string[] = [];

  // 未完成区段
  if (active.length > 0) {
    lines.push(sectionUncompleted);
    lines.push("");
    for (const todo of active) {
      lines.push(`${contentLabel}：${todo.text || (isZh ? "（空）" : "(empty)")}`);
      if (todo.dueDate > 0) {
        lines.push(`${dueDateLabel}：${formatTime(todo.dueDate)}`);
      }
      lines.push(...metaLines(todo));
    }
  }

  // 已完成区段
  if (completed.length > 0) {
    lines.push(sectionCompleted);
    lines.push("");
    for (const todo of completed) {
      lines.push(`${contentLabel}：${todo.text || (isZh ? "（空）" : "(empty)")}`);
      lines.push(`${completedTimeLabel}：${formatTime(todo.completedTime)}`);
      lines.push(...metaLines(todo));
    }
  }

  // 备忘区段：没有截止时间，也没有完成时间，只有添加时间
  if (memos.length > 0) {
    lines.push(sectionMemos);
    lines.push("");
    for (const todo of memos) {
      lines.push(`${contentLabel}：${todo.text || (isZh ? "（空）" : "(empty)")}`);
      lines.push(`${createTimeLabel}：${formatTime(todo.createTime)}`);
      lines.push(...metaLines(todo));
    }
  }

  return lines.join("\n");
}

/**
 * 弹出系统「另存为」对话框，将内容写入用户选定的 txt 文件。
 * 返回值区分「真写了」和「用户取消」——只凭 Promise 落定是分不清的，
 * 早先就是因此把取消也报成了导出成功。写盘失败照常抛出，交给调用方提示。
 */
export async function saveTxt(content: string): Promise<"saved" | "cancelled"> {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const defaultName = `Yijian_${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}.txt`;

  const filePath = await save({
    defaultPath: defaultName,
    filters: [{ name: "Text", extensions: ["txt"] }],
  });

  if (!filePath) return "cancelled"; // 用户取消

  await writeTextFile(filePath, content);
  return "saved";
}
