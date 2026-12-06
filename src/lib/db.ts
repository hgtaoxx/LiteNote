import Database from "@tauri-apps/plugin-sql";
import { UNCATEGORIZED_CATEGORY_ID, type CategoryItem, type TodoItem } from "@/types/todo";
import type { LocaleMode } from "@/i18n";
import type { ContentFontId } from "@/lib/contentFonts";

const DB_NAME = "sqlite:litenote.db";

/** 单例连接 */
let _db: Database | null = null;
/** 并发初始化互斥 Promise：多个调用方同时访问时复用同一个 Promise */
let _dbInitPromise: Promise<Database> | null = null;

// ──────────────── 设置项默认值（单一真实来源） ────────────────

export type ThemeId = "glass" | "dark" | "light" | "yellow" | "gray" | "pink";

/**
 * 可自定义的全局快捷键名（唯一来源）。
 * settingsStore、SettingsModal、以及 Rust 侧 register_all_shortcuts 里读取的
 * 设置键必须与这里保持一致。
 */
export type ShortcutKey =
  | "shortcutToggleWindow"
  | "shortcutFocusMode"
  | "shortcutWindowLock"
  | "shortcutDesktopPin"
  | "shortcutNotesUnlock";

/** 所有设置项的默认值，作为唯一真实来源 */
export const DEFAULT_SETTINGS = {
  clockCollapsed: true,
  showSeconds: true,
  weekCalendarCollapsed: true,
  /** 内容（待办正文）字号 px —— 界面其它字号不跟随，只有内容区读它 */
  contentFontSize: 14,
  /** 内容（待办正文）字体 —— 界面固定使用默认字体，不跟随 */
  contentFontFamily: "system" as ContentFontId,
  /** 备忘正文字号 px：与待办分开设置，互不影响 */
  memoFontSize: 14,
  /** 备忘正文字体：与待办分开设置 */
  memoFontFamily: "system" as ContentFontId,
  /** true：正文开头六字渐变；false：左侧彩色圆点 */
  importanceMarkerStyle: true,
  /** true：显示标签筛选、标签标记与右键归类；false：完全回到无标签的显示 */
  tagsEnabled: true,
  panelOpacity: 0.88,
  localeMode: "system" as LocaleMode,
  /**
   * 锁定窗口：不能移动、不能改变大小，但界面照常可点可按可编辑。
   * （原来的「窗口置顶」开关已按用户要求取消；窗口改为在配置里恒为置顶）
   */
  windowLocked: false,
  autoStart: true,
  /** 贴边隐藏：窗口贴近屏幕左右边缘时自动吸附，鼠标离开后滑出只留一条窄边 */
  edgeHide: false,
  /**
   * 钉桌面：把挂件挂进桌面层的窗口里，「显示桌面 / Win+D」不再把它最小化。
   * 代价是它永远在普通窗口之下、且不能置顶，所以停靠期间会自动挂起。
   */
  desktopPin: false,
  theme: "glass" as ThemeId,
  reminderMode: "popup" as "popup" | "system",
  focusMode: false,
  fullWindowWidth: 360,
  fullWindowHeight: 620,
  shortcutToggleWindow: "CmdOrCtrl+Shift+L",
  shortcutFocusMode: "CmdOrCtrl+Shift+F",
  shortcutWindowLock: "CmdOrCtrl+Shift+P",
  shortcutDesktopPin: "CmdOrCtrl+Shift+D",
  shortcutNotesUnlock: "CmdOrCtrl+Shift+U",
  // WebDAV 同步（密码不在此处，由 Rust 端加密存储）
  webdavEnabled: false,
  webdavUrl: "",
  webdavUser: "",
  // 与 Rust 侧 DEFAULT_REMOTE_PATH 保持一致，且与原版 /LiteNote/ 分开
  webdavRemotePath: "/Yijian/litenote.json",
};

/** 内容字号可选范围（px） */
export const CONTENT_FONT_SIZE_MIN = 12;
export const CONTENT_FONT_SIZE_MAX = 17;

/** 设置项的运行时类型（非字面量） */
export interface AppSettings {
  readonly clockCollapsed: boolean;
  readonly showSeconds: boolean;
  readonly weekCalendarCollapsed: boolean;
  readonly contentFontSize: number;
  readonly contentFontFamily: ContentFontId;
  readonly memoFontSize: number;
  readonly memoFontFamily: ContentFontId;
  readonly importanceMarkerStyle: boolean;
  readonly tagsEnabled: boolean;
  readonly panelOpacity: number;
  readonly localeMode: LocaleMode;
  readonly windowLocked: boolean;
  readonly autoStart: boolean;
  readonly edgeHide: boolean;
  readonly desktopPin: boolean;
  readonly theme: ThemeId;
  readonly reminderMode: "popup" | "system";
  readonly focusMode: boolean;
  readonly fullWindowWidth: number;
  readonly fullWindowHeight: number;
  readonly shortcutToggleWindow: string;
  readonly shortcutFocusMode: string;
  readonly shortcutWindowLock: string;
  readonly shortcutDesktopPin: string;
  readonly shortcutNotesUnlock: string;
  readonly webdavEnabled: boolean;
  readonly webdavUrl: string;
  readonly webdavUser: string;
  readonly webdavRemotePath: string;
}

export async function getDb(): Promise<Database> {
  if (_db) return _db;
  if (!_dbInitPromise) {
    _dbInitPromise = Database.load(DB_NAME).then(async (db) => {
      console.log("[LiteNote] 数据库连接成功:", DB_NAME);
      await initTables(db);
      _db = db;
      return db;
    }).catch((e) => {
      _dbInitPromise = null; // 重置，允许后续重试
      throw e;
    });
  }
  return _dbInitPromise;
}

/** 是否处于可用状态（非 Tauri 环境等） */
export function isDbAvailable(): boolean {
  return _db !== null;
}

// ──────────────── 表结构初始化（幂等 + 自动补齐缺失列） ────────────────

/**
 * todos 表的期望列定义。
 * 新增字段时追加一项即可，老用户启动时会自动 ALTER TABLE ADD COLUMN 补上。
 */
const EXPECTED_TODO_COLUMNS: Array<{ name: string; def: string }> = [
  { name: "id",           def: "TEXT PRIMARY KEY" },
  { name: "text",         def: "TEXT NOT NULL DEFAULT ''" },
  { name: "category_id",  def: "TEXT NOT NULL DEFAULT 'uncategorized'" },
  { name: "color_id",     def: "TEXT NOT NULL DEFAULT 'none'" },
  { name: "pinned",       def: "INTEGER NOT NULL DEFAULT 0" },
  { name: "completed",    def: "INTEGER NOT NULL DEFAULT 0" },
  { name: "completed_time", def: "INTEGER NOT NULL DEFAULT 0" },
  { name: "sort_order",   def: "INTEGER NOT NULL DEFAULT 0" },
  { name: "create_time",  def: "INTEGER NOT NULL DEFAULT 0" },
  { name: "update_time",  def: "INTEGER NOT NULL DEFAULT 0" },
  { name: "due_date",     def: "INTEGER NOT NULL DEFAULT 0" },
  { name: "reminded",     def: "INTEGER NOT NULL DEFAULT 0" },
  { name: "is_recurring", def: "INTEGER NOT NULL DEFAULT 0" },
  { name: "recurrence_type", def: "TEXT NOT NULL DEFAULT 'none'" },
  { name: "recurrence_config", def: "TEXT NOT NULL DEFAULT ''" },
  /*
    备忘标记：1 = 这条是备忘，不是待办。备忘与待办同表同分类，区别只在
    「没有完成这条线」——所以所有面向待办的查询都必须带上 is_memo = 0，
    漏一处，备忘就会混进进行中列表、标签计数、清除已完成和导出。
  */
  { name: "is_memo",    def: "INTEGER NOT NULL DEFAULT 0" },
  /*
    桌面便笺：1 = 这条要在桌面上占一张纸（一张纸一个独立窗口）。
    只记「钉不钉」这个状态，纸的位置和大小另存 desk_note_geom 表 —— 取下纸
    不丢几何，再钉回原来那张纸就落在原来的地方。
  */
  { name: "desk_pinned", def: "INTEGER NOT NULL DEFAULT 0" },
  /*
    软删除标记。同步的合并规则是「按 id 取并集 + update_time 新者胜」，
    真删行对它是不可见的：本机删掉、云端还留着，下一轮同步就把那条塞回来了
    ——表现就是「删不掉，几分钟后又出现」。所以删除只打标记，让墓碑带着
    一个更新的 update_time 参与合并，才能把「已删除」传到其它设备。
  */
  { name: "deleted", def: "INTEGER NOT NULL DEFAULT 0" },
];

/**
 * 墓碑保留 30 天后彻底清掉，避免快照里越积越多看不见的行。
 * 窗口必须长于任何一台设备的离线时长：那台设备带着旧的存活副本重新上线时，
 * 墓碑已经不在了，就会被当成「新增」合并回来。
 */
const TOMBSTONE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

async function initTables(db: Database): Promise<void> {
  // 1. 建表（仅新库生效，老库已存在则跳过）
  await db.execute(`
    CREATE TABLE IF NOT EXISTS todos (
      id          TEXT PRIMARY KEY,
      text        TEXT NOT NULL DEFAULT '',
      color_id    TEXT NOT NULL DEFAULT 'none',
      pinned      INTEGER NOT NULL DEFAULT 0,
      completed   INTEGER NOT NULL DEFAULT 0,
      completed_time INTEGER NOT NULL DEFAULT 0,
      sort_order  INTEGER NOT NULL DEFAULT 0,
      create_time INTEGER NOT NULL DEFAULT 0,
      update_time INTEGER NOT NULL DEFAULT 0
    )
  `);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS settings (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS categories (
      id          TEXT PRIMARY KEY,
      name        TEXT NOT NULL,
      color       TEXT,
      sort_order  REAL NOT NULL DEFAULT 0,
      create_time INTEGER NOT NULL DEFAULT 0,
      update_time INTEGER NOT NULL DEFAULT 0,
      deleted     INTEGER NOT NULL DEFAULT 0,
      system      INTEGER NOT NULL DEFAULT 0
    )
  `);

  /*
    桌面便笺纸的位置与大小，一台设备一份，不进云同步：
    屏幕不同、显示器不同，把另一台设备的坐标搬过来只会跑到屏幕外。
    键就是待办编号；条目删了这些行留着也无害（重新出现同编号时还能找回原位）。
  */
  await db.execute(`
    CREATE TABLE IF NOT EXISTS desk_note_geom (
      todo_id   TEXT PRIMARY KEY,
      x         INTEGER NOT NULL DEFAULT 0,
      y         INTEGER NOT NULL DEFAULT 0,
      width     INTEGER NOT NULL DEFAULT 0,
      height    INTEGER NOT NULL DEFAULT 0
    )
  `);

  // 2. 自动补齐缺失列（老库升级用，不影响已有数据）
  await ensureColumns(db);

  /*
    系统默认项必须永远存在：云端 v2 快照、老库首次升级、同步恢复都可能在
    categories 为空时写入待办。这里不补一行，所有未分类条目就没有可归属的目标。
  */
  const now = Date.now();
  await db.execute(
    `INSERT INTO categories (id,name,sort_order,create_time,update_time,deleted,system)
     VALUES ($1,'未分类',0,$2,$2,0,1)
     ON CONFLICT(id) DO UPDATE SET name='未分类', system=1, deleted=0`,
    [UNCATEGORIZED_CATEGORY_ID, now],
  );

  // 3. 清掉过期墓碑（保留窗口见 TOMBSTONE_RETENTION_MS）
  await db.execute("DELETE FROM todos WHERE deleted=1 AND update_time < $1", [
    Date.now() - TOMBSTONE_RETENTION_MS,
  ]);
  await db.execute("DELETE FROM categories WHERE deleted=1 AND update_time < $1", [
    Date.now() - TOMBSTONE_RETENTION_MS,
  ]);

  console.log("[LiteNote] 表结构检查完毕");
}

/**
 * 对比期望列与实际列，用 ALTER TABLE ADD COLUMN 补上缺失的列。
 * 已有数据不受影响，新列用 DEFAULT 值填充。
 */
async function ensureColumns(db: Database): Promise<void> {
  const rows = await db.select<Array<{ name: string }>>(
    "PRAGMA table_info(todos)",
  );
  const existing = new Set(rows.map((r) => r.name));

  for (const col of EXPECTED_TODO_COLUMNS) {
    if (!existing.has(col.name)) {
      console.log(`[LiteNote] 补齐缺失列: ${col.name}`);
      await db.execute(
        `ALTER TABLE todos ADD COLUMN ${col.name} ${col.def}`,
      );
    }
  }

  const settingRows = await db.select<Array<{ name: string }>>(
    "PRAGMA table_info(settings)",
  );
  if (!settingRows.some((r) => r.name === "updated_at")) {
    await db.execute(
      "ALTER TABLE settings ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0",
    );
  }

  const categoryRows = await db.select<Array<{ name: string }>>(
    "PRAGMA table_info(categories)",
  );
  for (const col of [
    { name: "color", def: "TEXT" },
    { name: "sort_order", def: "REAL NOT NULL DEFAULT 0" },
    { name: "deleted", def: "INTEGER NOT NULL DEFAULT 0" },
    { name: "system", def: "INTEGER NOT NULL DEFAULT 0" },
  ]) {
    if (!categoryRows.some((r) => r.name === col.name)) {
      await db.execute(`ALTER TABLE categories ADD COLUMN ${col.name} ${col.def}`);
    }
  }
}

// ──────────────── Todo CRUD ────────────────

export async function loadTodos(): Promise<TodoItem[]> {
  const db = await getDb();
  const rows = await db.select<
    Array<{
      id: string;
      text: string;
      category_id?: string | null;
      color_id: string;
      pinned: number;
      completed: number;
      completed_time: number;
      sort_order: number;
      create_time: number;
      update_time: number;
      due_date: number;
      reminded: number;
      is_recurring: number;
      recurrence_type: string;
      recurrence_config: string;
      is_memo?: number;
      desk_pinned?: number;
    }>
  >(
    "SELECT * FROM todos WHERE deleted = 0 ORDER BY sort_order ASC, create_time ASC, id ASC",
  );
  return rows.map((r) => ({
    id: r.id,
    text: r.text,
    categoryId: r.category_id || UNCATEGORIZED_CATEGORY_ID,
    colorId: r.color_id as TodoItem["colorId"],
    pinned: !!r.pinned,
    completed: !!r.completed,
    completedTime: r.completed_time ?? 0,
    sortOrder: r.sort_order,
    createTime: r.create_time,
    updateTime: r.update_time,
    dueDate: r.due_date ?? 0,
    reminded: !!(r.reminded ?? 0),
    isRecurring: !!(r.is_recurring ?? 0),
    recurrenceType: (r.recurrence_type ?? "none") as TodoItem["recurrenceType"],
    recurrenceConfig: r.recurrence_config ?? "",
    isMemo: !!(r.is_memo ?? 0),
    deskPinned: !!(r.desk_pinned ?? 0),
  }));
}

/**
 * 本地已删除（墓碑未清）的待办 id。
 * 导入要靠它判断「这条是不是被我删过」——删掉的东西被一次导入复活，比漏导入更糟。
 */
export async function loadDeletedTodoIds(): Promise<Set<string>> {
  const db = await getDb();
  const rows = await db.select<Array<{ id: string }>>(
    "SELECT id FROM todos WHERE deleted = 1",
  );
  return new Set(rows.map((r) => r.id));
}

export async function insertTodo(item: TodoItem): Promise<void> {
  const db = await getDb();
  await db.execute(
    `INSERT INTO todos (id,text,category_id,color_id,pinned,completed,completed_time,sort_order,create_time,update_time,due_date,reminded,is_recurring,recurrence_type,recurrence_config,is_memo,desk_pinned)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
    [
      item.id,
      item.text,
      item.categoryId || UNCATEGORIZED_CATEGORY_ID,
      item.colorId,
      item.pinned ? 1 : 0,
      item.completed ? 1 : 0,
      item.completedTime,
      item.sortOrder,
      item.createTime,
      item.updateTime,
      item.dueDate,
      item.reminded ? 1 : 0,
      item.isRecurring ? 1 : 0,
      item.recurrenceType,
      item.recurrenceConfig,
      item.isMemo ? 1 : 0,
      item.deskPinned ? 1 : 0,
    ],
  );
}

/**
 * 便笺纸的几何（物理像素）。只由那张纸自己的窗口读写，别的窗口不碰。
 */
export interface DeskNoteGeom {
  x: number;
  y: number;
  width: number;
  height: number;
}

export async function loadDeskNoteGeom(
  todoId: string,
): Promise<DeskNoteGeom | null> {
  const db = await getDb();
  const rows = await db.select<
    Array<{ x: number; y: number; width: number; height: number }>
  >("SELECT x, y, width, height FROM desk_note_geom WHERE todo_id = $1", [
    todoId,
  ]);
  const r = rows[0];
  if (!r || r.width <= 0 || r.height <= 0) return null;
  return { x: r.x, y: r.y, width: r.width, height: r.height };
}

export async function saveDeskNoteGeom(
  todoId: string,
  geom: DeskNoteGeom,
): Promise<void> {
  const db = await getDb();
  await db.execute(
    `INSERT INTO desk_note_geom (todo_id, x, y, width, height)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT(todo_id) DO UPDATE SET x=$2, y=$3, width=$4, height=$5`,
    [todoId, geom.x, geom.y, geom.width, geom.height],
  );
}

export async function updateTodo(item: TodoItem): Promise<void> {
  const db = await getDb();
  await db.execute(
    `UPDATE todos SET text=$2,category_id=$3,color_id=$4,pinned=$5,completed=$6,completed_time=$7,sort_order=$8,update_time=$9,due_date=$10,reminded=$11,is_recurring=$12,recurrence_type=$13,recurrence_config=$14 WHERE id=$1`,
    [
      item.id,
      item.text,
      item.categoryId || UNCATEGORIZED_CATEGORY_ID,
      item.colorId,
      item.pinned ? 1 : 0,
      item.completed ? 1 : 0,
      item.completedTime,
      item.sortOrder,
      item.updateTime,
      item.dueDate,
      item.reminded ? 1 : 0,
      item.isRecurring ? 1 : 0,
      item.recurrenceType,
      item.recurrenceConfig,
    ],
  );
}

export async function removeTodo(id: string): Promise<void> {
  const db = await getDb();
  // 只打标记不真删，理由见 EXPECTED_TODO_COLUMNS 里 deleted 的注释。
  // update_time 必须一起刷新：合并靠它判新旧，不刷就压不住其它设备上的旧副本。
  await db.execute("UPDATE todos SET deleted=1, update_time=$2 WHERE id=$1", [id, Date.now()]);
}

export async function clearCompletedTodos(): Promise<void> {
  const db = await getDb();
  await db.execute("UPDATE todos SET deleted=1, update_time=$1 WHERE completed=1 AND deleted=0 AND is_memo=0", [Date.now()]);
}

// ──────────────── Category CRUD ────────────────

export async function loadCategories(): Promise<CategoryItem[]> {
  const db = await getDb();
  const rows = await db.select<
    Array<{
      id: string;
      name: string;
      color: string | null;
      sort_order: number;
      create_time: number;
      update_time: number;
      system: number;
    }>
  >(
    "SELECT id,name,color,sort_order,create_time,update_time,system FROM categories WHERE deleted=0 ORDER BY sort_order ASC, create_time ASC, id ASC",
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    color: r.color || null,
    sortOrder: r.sort_order,
    createTime: r.create_time,
    updateTime: r.update_time,
    system: !!r.system,
  }));
}

export async function insertCategory(category: CategoryItem): Promise<void> {
  const db = await getDb();
  await db.execute(
    `INSERT INTO categories (id,name,color,sort_order,create_time,update_time,deleted,system)
     VALUES ($1,$2,$3,$4,$5,$6,0,$7)
     ON CONFLICT(id) DO UPDATE SET name=excluded.name, color=excluded.color, sort_order=excluded.sort_order,
       create_time=excluded.create_time, update_time=excluded.update_time,
       deleted=0, system=excluded.system`,
    [
      category.id,
      category.name,
      category.color,
      category.sortOrder,
      category.createTime,
      category.updateTime,
      category.system ? 1 : 0,
    ],
  );
}

export async function updateCategory(category: CategoryItem): Promise<void> {
  const db = await getDb();
  await db.execute(
    `UPDATE categories SET name=$2, color=$3, sort_order=$4, update_time=$5, deleted=0, system=$6 WHERE id=$1`,
    [
      category.id,
      category.name,
      category.color,
      category.sortOrder,
      category.updateTime,
      category.system ? 1 : 0,
    ],
  );
}

/**
 * 删除自定义分类。
 *
 * 待办绝不能跟着消失：先批量迁回「未分类」并刷新 update_time，让删除动作能同步到
 * 其它设备；随后给分类打墓碑，避免云端上一轮留下的活分类又被 last-write-wins 复活。
 */
export async function removeCategory(id: string): Promise<void> {
  const db = await getDb();
  const now = Date.now();
  await db.execute(
    "UPDATE todos SET category_id=$2, update_time=$3 WHERE category_id=$1 AND deleted=0",
    [id, UNCATEGORIZED_CATEGORY_ID, now],
  );
  await db.execute(
    "UPDATE categories SET deleted=1, update_time=$2 WHERE id=$1",
    [id, now],
  );
}

// ──────────────── Settings CRUD ────────────────

/**
 * 从 DB 加载设置值，缺失字段自动用默认值填充。
 *
 * 标准模式：
 *   DB 有值 → 用 DB 的值
 *   DB 无此 key → 用默认值（不会返回 undefined）
 */
export async function loadSettings(): Promise<AppSettings> {
  const db = await getDb();
  const rows = await db.select<Array<{ key: string; value: string }>>(
    "SELECT * FROM settings",
  );

  // 先用默认值作为基底，再逐个覆盖有值的字段
  const result: Record<string, unknown> = { ...DEFAULT_SETTINGS };
  for (const r of rows) {
    if (Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, r.key)) {
      try {
        result[r.key] = JSON.parse(r.value);
      } catch {
        result[r.key] = r.value;
      }
    }
  }
  return result as unknown as AppSettings;
}

export async function saveSetting<K extends keyof AppSettings>(
  key: K,
  value: AppSettings[K],
): Promise<void> {
  const db = await getDb();
  await db.execute(
    `INSERT INTO settings (key,value,updated_at) VALUES ($1,$2,$3) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
    [key, typeof value === "string" ? value : JSON.stringify(value), Date.now()],
  );
}
