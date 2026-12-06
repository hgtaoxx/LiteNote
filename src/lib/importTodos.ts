import {
  UNCATEGORIZED_CATEGORY_ID,
  type TodoItem,
} from "@/types/todo";

/**
 * 导入解析与合并（只吃导出生成的 txt）。
 *
 * txt 里没有标签、颜色、置顶、循环，所以合并只能覆盖「文件带得动的字段」；
 * 缺行的字段一律不动本地值——宁可漏改，也不要因为文件里少写一行就把本地信息清空。
 */
export interface ParsedTodo {
  /** 文件里的编号（新格式才有），用于认出「同一条待办」 */
  id: string | null;
  text: string;
  completed: boolean;
  dueDate: number;
  completedTime: number;
  /** 文件里记的更新时间；0 = 旧格式没这行，无法比时间 */
  updateTime: number;
  /** 条目落在【备忘】区段里 —— txt 就是靠区段标签区分备忘与待办 */
  isMemo: boolean;
}

export interface ImportPlan {
  inserts: TodoItem[];
  updates: TodoItem[];
  skipped: number;
}

const SECTION_ACTIVE = new Set(["【未完成待办】", "[Uncompleted]"]);
const SECTION_DONE = new Set(["【已完成待办】", "[Completed]"]);
const SECTION_MEMOS = new Set(["【备忘】", "[Notes]"]);
const EMPTY_PLACEHOLDERS = new Set(["（空）", "(empty)"]);

const LABEL_CONTENT = new Set(["内容", "content"]);
const LABEL_DUE = new Set(["截止时间", "due date"]);
const LABEL_DONE_TIME = new Set(["完成时间", "completed time"]);
const LABEL_ID = new Set(["编号", "id"]);
const LABEL_UPDATED = new Set(["更新时间", "updated"]);

/** 只认「YYYY-MM-DD HH:mm」这一族写法（我们自己导出的格式）；认不出返回 0 */
function parseTime(raw: string): number {
  const m = raw.trim().match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T](\d{1,2}):(\d{2}))?/);
  if (!m) return 0;
  const ts = new Date(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    m[4] ? Number(m[4]) : 0,
    m[5] ? Number(m[5]) : 0,
  ).getTime();
  return Number.isFinite(ts) ? ts : 0;
}

/** 拆「标签：值」；冒号支持全角和半角，标签名统一小写比较 */
function splitLine(line: string): { label: string; value: string } | null {
  const idx = line.search(/[:：]/);
  if (idx <= 0) return null;
  const label = line.slice(0, idx).trim().toLowerCase();
  if (!label || label.length > 8) return null;
  return { label, value: line.slice(idx + 1).trim() };
}

export function parseTodoTxt(raw: string): ParsedTodo[] {
  const items: ParsedTodo[] = [];
  let current: ParsedTodo | null = null;
  let sectionCompleted = false;
  let sectionMemo = false;

  const flush = () => {
    if (current && (current.text.trim() || current.id)) items.push(current);
    current = null;
  };
  const start = (): ParsedTodo => {
    current = {
      id: null,
      text: "",
      completed: sectionCompleted,
      dueDate: 0,
      completedTime: 0,
      updateTime: 0,
      isMemo: sectionMemo,
    };
    return current;
  };

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      flush();
      continue;
    }
    if (SECTION_ACTIVE.has(line)) {
      flush();
      sectionCompleted = false;
      sectionMemo = false;
      continue;
    }
    if (SECTION_DONE.has(line)) {
      flush();
      sectionCompleted = true;
      sectionMemo = false;
      continue;
    }
    if (SECTION_MEMOS.has(line)) {
      flush();
      sectionCompleted = false;
      sectionMemo = true;
      continue;
    }

    const pair = splitLine(line);
    // 没有「标签：值」的行（正文换行、手写的裸文本）并入当前条目的正文
    const item = current ?? start();
    if (!pair) {
      item.text = item.text ? `${item.text}\n${line}` : line;
      continue;
    }
    if (LABEL_CONTENT.has(pair.label)) {
      const text = EMPTY_PLACEHOLDERS.has(pair.value) ? "" : pair.value;
      item.text = item.text ? `${item.text}\n${text}` : text;
    } else if (LABEL_DUE.has(pair.label)) {
      item.dueDate = parseTime(pair.value);
    } else if (LABEL_DONE_TIME.has(pair.label)) {
      item.completedTime = parseTime(pair.value);
      if (item.completedTime > 0) item.completed = true;
    } else if (LABEL_ID.has(pair.label)) {
      item.id = pair.value || null;
    } else if (LABEL_UPDATED.has(pair.label)) {
      item.updateTime = parseTime(pair.value);
    } else {
      item.text = item.text ? `${item.text}\n${line}` : line;
    }
  }
  flush();
  return items;
}

/**
 * 逐条判定「同一条待办」：先按编号，编号没命中再按正文完全相同。
 *
 * 命中后只认时间：文件的新于本地才覆盖，旧于或等于本地一律保持原样。
 * 文件里没写更新时间（旧格式）时无法判新旧，保守选择不覆盖。
 * 命中本地墓碑（已删除）不复活——删掉的东西被一次导入塞回来，比漏导入更让人恼火。
 */
export function planImport(
  incoming: ParsedTodo[],
  local: TodoItem[],
  deletedIds: Set<string>,
  now: number = Date.now(),
): ImportPlan {
  const byId = new Map<string, TodoItem>();
  const byText = new Map<string, TodoItem>();
  let sortCursor = 1;
  for (const t of local) {
    if (!byId.has(t.id)) byId.set(t.id, t);
    const key = t.text.trim();
    if (key && !byText.has(key)) byText.set(key, t);
    if (t.sortOrder >= sortCursor) sortCursor = Math.floor(t.sortOrder) + 1;
  }

  const inserts: TodoItem[] = [];
  const updates: TodoItem[] = [];
  /** 同一个本地待办在一份文件里出现多次时，只留最后一次——否则计数虚高、还白写一遍库 */
  const updateSlotById = new Map<string, number>();
  let skipped = 0;

  for (const item of incoming) {
    const textKey = item.text.trim();
    if (!textKey && !item.id) {
      skipped += 1;
      continue;
    }
    const target = (item.id ? byId.get(item.id) : undefined) ?? (textKey ? byText.get(textKey) : undefined);

    if (!target) {
      if (item.id && deletedIds.has(item.id)) {
        skipped += 1;
        continue;
      }
      const created: TodoItem = {
        id: item.id ?? crypto.randomUUID(),
        text: textKey,
        categoryId: UNCATEGORIZED_CATEGORY_ID,
        colorId: "none",
        pinned: false,
        completed: item.completed || item.completedTime > 0,
        completedTime: item.completedTime > 0 ? item.completedTime : item.completed ? now : 0,
        sortOrder: sortCursor,
        createTime: now,
        // 新增用当前时间入库：文件里那个时间属于另一台设备的旧世界，拿它当最新值会压不住同步
        updateTime: now,
        dueDate: item.dueDate,
        reminded: true,
        isRecurring: false,
        recurrenceType: "none",
        recurrenceConfig: "",
        // 落在【备忘】里的就是备忘：没有完成态，也不带截止
        isMemo: item.isMemo,
        // txt 里没有「钉在桌面」这件事：便笺是本机的桌面状态，不跟着文件跑
        deskPinned: false,
      };
      sortCursor += 1;
      inserts.push(created);
      byId.set(created.id, created);
      if (textKey && !byText.has(textKey)) byText.set(textKey, created);
      continue;
    }

    if (!item.updateTime || item.updateTime <= target.updateTime) {
      skipped += 1;
      continue;
    }

    const completed = item.completed;
    const merged: TodoItem = {
      ...target,
      text: textKey || target.text,
      dueDate: item.dueDate > 0 ? item.dueDate : target.dueDate,
      completed,
      completedTime: completed
        ? item.completedTime > 0
          ? item.completedTime
          : target.completedTime || now
        : 0,
      // 标签、颜色、置顶、循环、创建时间、排序都不在这里出现：txt 不携带它们
      updateTime: item.updateTime,
    };
    // 只换索引里的引用，绝不改 store 里那条原对象（后续同一文件里再命中它时，
    // 比的是这条已合并结果的时间，本地 state 交给 reloadFromDb 统一刷新）
    const slot = updateSlotById.get(merged.id);
    if (slot === undefined) {
      updateSlotById.set(merged.id, updates.length);
      updates.push(merged);
    } else {
      updates[slot] = merged;
    }

    const oldKey = target.text.trim();
    if (oldKey && byText.get(oldKey) === target && oldKey !== textKey) byText.delete(oldKey);
    byId.set(merged.id, merged);
    if (textKey) byText.set(textKey, merged);
  }

  return { inserts, updates, skipped };
}
