/**
 * 重要程度色 id，数组顺序即「由低到高」。
 * hollow = 空心圆（只描边、不填充），是新增的最低一档：「还没定重要程度」。
 */
export const TODO_COLOR_IDS = [
  "hollow",
  "none",
  "attention",
  "important",
  "urgent",
] as const;

export type TodoColorId = (typeof TODO_COLOR_IDS)[number];

export const RECURRENCE_TYPES = ["none", "daily", "weekly", "monthly"] as const;
export type RecurrenceType = (typeof RECURRENCE_TYPES)[number];

/** 「未分类」是系统默认分类的固定 ID，不能改名或删除。 */
export const UNCATEGORIZED_CATEGORY_ID = "uncategorized";

export interface CategoryItem {
  id: string;
  name: string;
  /** 标签底色："#rrggbb"＝自选色，"none"＝主动选「无色」，null＝没选过（按顺序取空闲色） */
  color: string | null;
  sortOrder: number;
  createTime: number;
  updateTime: number;
  system: boolean;
}

/**
 * 循环规则配置（存在 todos.recurrence_config 里的一段 JSON，改字段不用迁移表）
 *
 * 提醒时刻一律由「槽位」描述：daily 是一天多个时刻；weekly/monthly 是每个选中日
 * 各自多个时刻。老数据只有 interval/days/dayOfMonth，读时按 fallback 时刻补齐。
 */
export interface RecurrenceConfig {
  /** 间隔数，如 2 表示每 2 天/周/月 */
  interval: number;
  /** 每天：时间点列表 "HH:MM" */
  times?: string[];
  /** 每周：指定星期几，0=周日 1=周一 ... 6=周六 */
  days?: number[];
  /** 每月：指定几号（1-31），旧版单值字段，读时并入 daysOfMonth */
  dayOfMonth?: number;
  /** 每月：指定多个几号（1-31） */
  daysOfMonth?: number[];
  /** 每周/每月：按选中日各自的时间点，key 是星期数字或号数字符串 */
  dayTimes?: Record<string, string[]>;
}

export interface TodoItem {
  id: string;
  text: string;
  categoryId: string;
  colorId: TodoColorId;
  pinned: boolean;
  completed: boolean;
  /** 完成时间戳（毫秒），0 表示未完成或无完成时间 */
  completedTime: number;
  sortOrder: number;
  createTime: number;
  updateTime: number;
  /** 截止时间戳（毫秒），0 表示无截止 */
  dueDate: number;
  /** 是否已触发过提醒 */
  reminded: boolean;
  /** 是否为循环待办 */
  isRecurring: boolean;
  /** 循环类型 */
  recurrenceType: RecurrenceType;
  /** 循环规则 JSON 配置 */
  recurrenceConfig: string;
  /**
   * true = 这是一条备忘：没有完成框、不参与归档与提醒，只显示正文、添加时间和分类色块。
   * 与待办同表同分类，靠这一列分开。
   */
  isMemo: boolean;
  /**
   * true = 这条在桌面上占一张便笺纸（一张纸一个独立窗口）。
   * 只存这个开关；纸摆在哪、多大在 desk_note_geom 表里，且不进云同步。
   */
  deskPinned: boolean;
}
