import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";
import type { LocaleMode } from "@/i18n";
import type { ContentFontId } from "@/lib/contentFonts";
import {
  loadSettings,
  saveSetting,
  DEFAULT_SETTINGS,
  CONTENT_FONT_SIZE_MIN,
  CONTENT_FONT_SIZE_MAX,
  type ShortcutKey,
  type ThemeId,
} from "@/lib/db";

// ──────────────── 类型定义 ────────────────

export interface SettingsState {
  clockCollapsed: boolean;
  showSeconds: boolean;
  weekCalendarCollapsed: boolean;
  /** 内容（待办正文）字号 px */
  contentFontSize: number;
  /** 内容（待办正文）字体 */
  contentFontFamily: ContentFontId;
  /** 备忘正文字号 px：与待办各调各的 */
  memoFontSize: number;
  /** 备忘正文字体 */
  memoFontFamily: ContentFontId;
  /** 重要程度标记：true 为六字渐变，false 为旧式彩色圆点 */
  importanceMarkerStyle: boolean;
  /** 标签：true 显示标签筛选/标记/右键归类，false 全部隐藏 */
  tagsEnabled: boolean;
  panelOpacity: number;
  localeMode: LocaleMode;
  windowLocked: boolean;
  autoStart: boolean;
  /** 贴边隐藏（类似 QQ） */
  edgeHide: boolean;
  /** 钉桌面（挂在桌面层，Win+D 不再收起） */
  desktopPin: boolean;
  /** WebDAV 同步开关（用于内容变化后的自动同步判断；实际同步在 Rust 侧执行） */
  webdavEnabled: boolean;
  theme: ThemeId;
  reminderMode: "popup" | "system";
  focusMode: boolean;
  fullWindowWidth: number;
  fullWindowHeight: number;
  shortcutToggleWindow: string;
  shortcutFocusMode: string;
  shortcutWindowLock: string;
  shortcutDesktopPin: string;
  /** 解锁所有便笺（把钉在桌面层的纸摘回来） */
  shortcutNotesUnlock: string;
  initialized: boolean;
  /** 最近一次 DB 写入错误信息，供 UI 展示 */
  lastError: string | null;
}

export interface SettingsActions {
  init: () => Promise<void>;
  setPanelOpacity: (v: number) => void;
  setLocaleMode: (m: LocaleMode) => void;
  setClockCollapsed: (v: boolean) => void;
  setShowSeconds: (v: boolean) => void;
  setWeekCalendarCollapsed: (v: boolean) => void;
  setWindowLocked: (v: boolean) => void;
  setContentFontSize: (v: number) => void;
  setContentFontFamily: (v: ContentFontId) => void;
  setMemoFontSize: (v: number) => void;
  setMemoFontFamily: (v: ContentFontId) => void;
  setImportanceMarkerStyle: (v: boolean) => void;
  setTagsEnabled: (v: boolean) => void;
  setAutoStart: (v: boolean) => void;
  setEdgeHide: (v: boolean) => void;
  /** 设置钉桌面，返回「是否真的挂上了」（停靠期间只会记下设置） */
  setDesktopPin: (v: boolean) => Promise<boolean>;
  setTheme: (t: ThemeId) => void;
  setReminderMode: (m: "popup" | "system") => void;
  setFocusMode: (v: boolean) => void;
  setShortcut: (key: ShortcutKey, value: string) => void;
  /** 供外部同步调用：用 DB 最新值覆盖 store */
  reloadFromDb: () => Promise<void>;
  clearError: () => void;
}

// ──────────────── 异步 DB 写（带错误反馈） ────────────────

function dbWrite(
  promise: Promise<unknown>,
  label: string,
  onError: (msg: string) => void,
  onSuccess?: () => void,
): void {
  promise
    .then(() => {
      console.log(`[LiteNote] ${label} ✅`);
      onSuccess?.();
    })
    .catch((e) => {
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`[LiteNote] ${label} ❌`, e);
      onError(`${label} 失败: ${msg}`);
    });
}

// ──────────────── Store ────────────────

export const useSettingsStore = create<SettingsState & SettingsActions>()(
  (set) => ({
    ...DEFAULT_SETTINGS,
    initialized: false,
    lastError: null,

    clearError: () => set({ lastError: null }),

    init: async () => {
      const settings = await loadSettings();
      set({ ...settings, initialized: true });
    },

    reloadFromDb: async () => {
      try {
        const settings = await loadSettings();
        set({ ...settings });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        set({ lastError: `加载设置失败: ${msg}` });
      }
    },

    setPanelOpacity: (v) => {
      const val = Math.min(1, Math.max(0.15, v));
      set({ panelOpacity: val });
      dbWrite(
        saveSetting("panelOpacity", val),
        "saveSetting(panelOpacity)",
        (msg) => set({ lastError: msg }),
        emitSettingsChanged,
      );
    },

    setLocaleMode: (m) => {
      set({ localeMode: m });
      dbWrite(
        saveSetting("localeMode", m),
        "saveSetting(localeMode)",
        (msg) => set({ lastError: msg }),
        emitSettingsChanged,
      );
    },

    setClockCollapsed: (v) => {
      set({ clockCollapsed: v });
      dbWrite(
        saveSetting("clockCollapsed", v),
        "saveSetting(clockCollapsed)",
        (msg) => set({ lastError: msg }),
        emitSettingsChanged,
      );
    },

    setShowSeconds: (v) => {
      set({ showSeconds: v });
      dbWrite(
        saveSetting("showSeconds", v),
        "saveSetting(showSeconds)",
        (msg) => set({ lastError: msg }),
        emitSettingsChanged,
      );
    },

    setWeekCalendarCollapsed: (v) => {
      set({ weekCalendarCollapsed: v });
      dbWrite(
        saveSetting("weekCalendarCollapsed", v),
        "saveSetting(weekCalendarCollapsed)",
        (msg) => set({ lastError: msg }),
        emitSettingsChanged,
      );
    },

    setWindowLocked: (v) => {
      set({ windowLocked: v });
      invoke("set_window_locked", { enabled: v }).catch((e) => {
        const msg = e instanceof Error ? e.message : String(e);
        set({ lastError: `锁定窗口失败: ${msg}` });
        void useSettingsStore.getState().reloadFromDb();
      });
    },

    setAutoStart: (v) => {
      set({ autoStart: v });
      dbWrite(
        saveSetting("autoStart", v),
        "saveSetting(autoStart)",
        (msg) => set({ lastError: msg }),
        emitSettingsChanged,
      );
    },

    setEdgeHide: (v) => {
      set({ edgeHide: v });
      // 实际动作在主窗口 WidgetShell 的贴边隐藏 effect 里（同一个 store 键）
      dbWrite(
        saveSetting("edgeHide", v),
        "saveSetting(edgeHide)",
        (msg) => set({ lastError: msg }),
        emitSettingsChanged,
      );
    },

    // 钉桌面走 Rust 命令：要写 DB、真的把窗口挂进桌面层（SetParent）或摘回顶层、
    // 还要刷新托盘勾选。命令返回「实际挂上没有」—— 停靠期间只记设置，不挂。
    setDesktopPin: (v) =>
      invoke("set_desktop_pinned", { enabled: v })
        .then((applied) => {
          set({ desktopPin: v });
          return Boolean(applied);
        })
        .catch((e) => {
          const msg = e instanceof Error ? e.message : String(e);
          set({ lastError: `设置钉桌面失败: ${msg}` });
          void useSettingsStore.getState().reloadFromDb();
          return false;
        }),

    setTheme: (t) => {
      set({ theme: t });
      dbWrite(
        saveSetting("theme", t),
        "saveSetting(theme)",
        (msg) => set({ lastError: msg }),
        emitSettingsChanged,
      );
    },

    setReminderMode: (m) => {
      set({ reminderMode: m });
      dbWrite(
        saveSetting("reminderMode", m),
        "saveSetting(reminderMode)",
        (msg) => set({ lastError: msg }),
        emitSettingsChanged,
      );
    },

    setFocusMode: (v) => {
      set({ focusMode: v });
      invoke("set_focus_mode", { enabled: v }).catch((e) => {
        const msg = e instanceof Error ? e.message : String(e);
        set({ lastError: `切换模式失败: ${msg}` });
        void useSettingsStore.getState().reloadFromDb();
      });
    },

    // 内容字号：只影响待办正文与底部栏，界面其它字号不变
    setContentFontSize: (v) => {
      const val = Math.min(
        CONTENT_FONT_SIZE_MAX,
        Math.max(CONTENT_FONT_SIZE_MIN, Math.round(v * 2) / 2),
      );
      set({ contentFontSize: val });
      dbWrite(
        saveSetting("contentFontSize", val),
        "saveSetting(contentFontSize)",
        (msg) => set({ lastError: msg }),
        emitSettingsChanged,
      );
    },

    // 内容字体：同样只影响待办正文
    setContentFontFamily: (v) => {
      set({ contentFontFamily: v });
      dbWrite(
        saveSetting("contentFontFamily", v),
        "saveSetting(contentFontFamily)",
        (msg) => set({ lastError: msg }),
        emitSettingsChanged,
      );
    },

    // 备忘字号：与待办同一档距（半档）与同一范围，只是各存各的
    setMemoFontSize: (v) => {
      const val = Math.min(
        CONTENT_FONT_SIZE_MAX,
        Math.max(CONTENT_FONT_SIZE_MIN, Math.round(v * 2) / 2),
      );
      set({ memoFontSize: val });
      dbWrite(
        saveSetting("memoFontSize", val),
        "saveSetting(memoFontSize)",
        (msg) => set({ lastError: msg }),
        emitSettingsChanged,
      );
    },

    setMemoFontFamily: (v) => {
      set({ memoFontFamily: v });
      dbWrite(
        saveSetting("memoFontFamily", v),
        "saveSetting(memoFontFamily)",
        (msg) => set({ lastError: msg }),
        emitSettingsChanged,
      );
    },

    setImportanceMarkerStyle: (v) => {
      set({ importanceMarkerStyle: v });
      dbWrite(
        saveSetting("importanceMarkerStyle", v),
        "saveSetting(importanceMarkerStyle)",
        (msg) => set({ lastError: msg }),
        emitSettingsChanged,
      );
    },

    setTagsEnabled: (v) => {
      set({ tagsEnabled: v });
      dbWrite(
        saveSetting("tagsEnabled", v),
        "saveSetting(tagsEnabled)",
        (msg) => set({ lastError: msg }),
        emitSettingsChanged,
      );
    },

    setShortcut: (key, value) => {
      set({ [key]: value } as Partial<SettingsState>);
      dbWrite(
        saveSetting(key, value),
        `saveSetting(${key})`,
        (msg) => {
          set({ lastError: msg });
          void useSettingsStore.getState().reloadFromDb();
        },
        () => {
          emitSettingsChanged();
          invoke("update_shortcuts").catch((e) => {
            const msg = e instanceof Error ? e.message : String(e);
            set({ lastError: `快捷键注册失败: ${msg}` });
            void useSettingsStore.getState().reloadFromDb();
          });
        },
      );
    },
  }),
);

// ──────────────── 跨窗口设置同步 ────────────────

const SETTINGS_EVENT = "litenote-settings-updated";

type SettingsUpdatedPayload = { ts: number; source?: string };

function emitSettingsChanged(): void {
  Promise.all([
    import("@tauri-apps/api/event"),
    import("@tauri-apps/api/window"),
  ])
    .then(([{ emit }, { getCurrentWindow }]) => {
      let source: string | undefined;
      try {
        source = getCurrentWindow().label;
      } catch {
        source = undefined;
      }
      const payload: SettingsUpdatedPayload = { ts: Date.now(), source };
      void emit(SETTINGS_EVENT, payload);
    })
    .catch(() => {});
}

async function shouldReloadFromSettingsEvent(
  payload: SettingsUpdatedPayload,
): Promise<boolean> {
  if (!payload.source || payload.source === "rust") return true;
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    return getCurrentWindow().label !== payload.source;
  } catch {
    return true;
  }
}

let _syncInitDone = false;

export function initSettingsSync(): () => void {
  if (_syncInitDone) return () => {};
  _syncInitDone = true;

  let unlisten: (() => void) | null = null;

  import("@tauri-apps/api/event")
    .then(({ listen }) => {
      listen<SettingsUpdatedPayload>(SETTINGS_EVENT, (event) => {
        void shouldReloadFromSettingsEvent(event.payload).then((reload) => {
          if (reload) {
            void useSettingsStore.getState().reloadFromDb();
          }
        });
      })
        .then((fn) => {
          unlisten = fn;
        })
        .catch(() => {});
    })
    .catch(() => {});

  return () => {
    if (unlisten) {
      unlisten();
      unlisten = null;
    }
    _syncInitDone = false;
  };
}
