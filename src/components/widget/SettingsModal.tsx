import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Locale, LocaleMode } from "@/i18n";
import type { MessageKey } from "@/i18n/messages";
import { t } from "@/i18n";
import {
  CONTENT_FONT_SIZE_MAX,
  CONTENT_FONT_SIZE_MIN,
  DEFAULT_SETTINGS,
  type ShortcutKey,
  type ThemeId,
} from "@/lib/db";
import {
  CONTENT_FONT_IDS,
  resolveContentFontStack,
  type ContentFontId,
} from "@/lib/contentFonts";
import { useSettingsStore } from "@/stores/settingsStore";
import { webdavGetConfig, webdavSetConfig, webdavTest, webdavSyncNow, webdavRestore } from "@/lib/webdav";

interface SettingsModalProps {
  open: boolean;
  locale: Locale;
  localeMode: LocaleMode;
  onSetLocaleMode: (m: LocaleMode) => void;
  panelOpacity: number;
  onPanelOpacityChange: (v: number) => void;
  clockCollapsed: boolean;
  onSetClockCollapsed: (v: boolean) => void;
  weekCalendarCollapsed: boolean;
  onSetWeekCalendarCollapsed: (v: boolean) => void;
  autoStart: boolean;
  onSetAutoStart: (v: boolean) => void;
  /** 贴边隐藏（类似 QQ） */
  edgeHide: boolean;
  onSetEdgeHide: (v: boolean) => void;
  theme: ThemeId;
  onSetTheme: (t: ThemeId) => void;
  reminderMode: "popup" | "system";
  onSetReminderMode: (m: "popup" | "system") => void;
  /** 内容（待办正文）字号 px */
  contentFontSize: number;
  onSetContentFontSize: (v: number) => void;
  /** 内容（待办正文）字体 */
  contentFontFamily: ContentFontId;
  onSetContentFontFamily: (v: ContentFontId) => void;
  /** 备忘正文字号 / 字体：与待办各存一份，面板上的切换决定这两项改谁 */
  memoFontSize: number;
  onSetMemoFontSize: (v: number) => void;
  memoFontFamily: ContentFontId;
  onSetMemoFontFamily: (v: ContentFontId) => void;
  /** true：六字渐变；false：旧式彩色圆点 */
  importanceMarkerStyle: boolean;
  onSetImportanceMarkerStyle: (v: boolean) => void;
  tagsEnabled: boolean;
  onSetTagsEnabled: (v: boolean) => void;
  onClose: () => void;
}

/* ──────────── Switch 滑动开关 ──────────── */
/**
 * 开关。四个都用同一种滑块，不带状态字。
 */
function Switch({
  checked,
  onChange,
  label,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
}) {
  return (
    <label className="flex items-center justify-between gap-1.5 cursor-pointer">
      <span
        style={{ color: "var(--ln-theme-text)" }}
        className="ln-switch-label min-w-0 flex-1 truncate"
      >
        {label}
      </span>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        onClick={() => onChange(!checked)}
        className="relative inline-flex h-[18px] w-[30px] shrink-0 items-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-sky-400"
        style={{ background: checked ? "#0ea5e9" : "var(--ln-theme-text-muted)" }}
      >
        <span
          className="inline-block h-3 w-3 transform rounded-full bg-white shadow transition-transform"
          style={{ transform: checked ? "translateX(15px)" : "translateX(3px)" }}
        />
      </button>
    </label>
  );
}

/**
 * 下拉控件（收起时的当前值 + 展开后的选项）的字号（px）。
 * 刻意用内联 style 而不是 Tailwind 类：类名一旦没被生成 / 没生效就会静默失效，
 * 而内联样式优先级最高，必定落地。只影响下拉本身，左侧标签字号与它无关。
 * 想再微调只改这一个数字。
 */
const SELECT_FONT_SIZE = 12.5;

/** 快捷键那一栏按键帽的字号，比下拉再小一档 */
const SHORTCUT_FONT_SIZE = 11.5;

/* ──────────── CustomSelect 自定义下拉 ──────────── */
function CustomSelect<T extends string>({
  value,
  onChange,
  options,
  label,
  fullWidth = false,
}: {
  value: T;
  onChange: (v: T) => void;
  options: readonly { value: T; label: string; style?: React.CSSProperties }[];
  label: string;
  /** true 时铺满父容器宽度（同步页那种「标签 + 整行控件」的布局用） */
  fullWidth?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  // 点击外部关闭
  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (btnRef.current?.contains(e.target as Node)) return;
      if (listRef.current?.contains(e.target as Node)) return;
      setOpen(false);
    };
    // 延迟绑定，避免打开时的 click 事件立刻触发关闭
    const id = setTimeout(() => document.addEventListener("click", handler), 0);
    return () => {
      clearTimeout(id);
      document.removeEventListener("click", handler);
    };
  }, [open]);

  // ESC 关闭
  useEffect(() => {
    if (!open) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [open]);

  const curOption = options.find((o) => o.value === value);
  const curLabel = curOption?.label ?? "";

  /**
   * 计算下拉面板位置。
   * 小部件窗口只有 360×620，靠底部的下拉（比如「内容字体」）如果只向下展开，
   * 会被窗口下边缘截断、根本点不到 —— 所以下方空间不足时改为向上展开。
   */
  const getPopStyle = useCallback((): React.CSSProperties => {
    if (!btnRef.current) return {};
    const rect = btnRef.current.getBoundingClientRect();
    // 估算面板高度：每项约 28px + 内边距
    const estimatedHeight = options.length * 28 + 8;
    const spaceBelow = window.innerHeight - rect.bottom - 8;
    const spaceAbove = rect.top - 8;
    const openUp = spaceBelow < estimatedHeight && spaceAbove > spaceBelow;
    return {
      position: "fixed",
      left: rect.left,
      width: rect.width,
      zIndex: 60,
      // 向上展开时用 bottom 定位：面板底部贴着按钮上方，实际高度多少都不会越界
      ...(openUp
        ? { bottom: window.innerHeight - rect.top + 2, maxHeight: spaceAbove }
        : { top: rect.bottom + 2, maxHeight: spaceBelow }),
    };
  }, [options.length]);

  return (
    <div className="flex items-center justify-between gap-2">
      <span style={{ color: "var(--ln-theme-text)" }} className="text-[12.5px] shrink-0">
        {label}
      </span>
      <div className={fullWidth ? "min-w-0 flex-1" : "shrink-0 w-[92px]"}>
        <button
          ref={btnRef}
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="w-full flex items-center justify-between gap-1 px-1.5 py-0.5 rounded-md leading-tight"
          style={{
            background: "var(--ln-theme-surface)",
            color: "var(--ln-theme-text)",
            border: `1px solid var(--ln-theme-border)`,
            fontSize: SELECT_FONT_SIZE,
          }}
        >
          <span className="truncate" style={curOption?.style}>
            {curLabel}
          </span>
          <svg className="h-2.5 w-2.5 shrink-0 opacity-70" viewBox="0 0 12 12" fill="none">
            <path d="M3 5l3 3 3-3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>

        {open &&
          createPortal(
            <div
              ref={listRef}
              style={getPopStyle()}
              className="rounded-md overflow-y-auto shadow-xl"
            >
              <div
                style={{
                  background: "var(--ln-theme-bg)",
                  backdropFilter: "var(--ln-theme-backdrop)",
                  border: `1px solid var(--ln-theme-border)`,
                  borderRadius: "inherit",
                }}
              >
                {options.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => {
                      onChange(opt.value);
                      setOpen(false);
                    }}
                    className="w-full text-left px-1.5 py-0.5 leading-tight transition-colors"
                    style={{
                      color: "var(--ln-theme-text)",
                      background:
                        opt.value === value
                          ? "var(--ln-theme-surface-active)"
                          : "transparent",
                      fontSize: SELECT_FONT_SIZE,
                      ...opt.style,
                    }}
                    onMouseEnter={(e) => {
                      if (opt.value !== value)
                        (e.target as HTMLElement).style.background = "var(--ln-theme-surface-hover)";
                    }}
                    onMouseLeave={(e) => {
                      if (opt.value !== value)
                        (e.target as HTMLElement).style.background = "transparent";
                    }}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>,
            document.body,
          )}
      </div>
    </div>
  );
}

type SettingsTab = "general" | "sync" | "about";

/** 快捷键名类型来自 @/lib/db（唯一来源），此处不再重复声明 */

/** 内容字体 id → i18n key */
const FONT_LABEL_KEYS: Record<ContentFontId, MessageKey> = {
  system: "fontSystem",
  hei: "fontHei",
  song: "fontSong",
  kai: "fontKai",
  mono: "fontMono",
};

function SettingsTabs({
  tab,
  onTabChange,
  generalLabel,
  syncLabel,
  aboutLabel,
}: {
  tab: SettingsTab;
  onTabChange: (t: SettingsTab) => void;
  generalLabel: string;
  syncLabel: string;
  aboutLabel: string;
}) {
  const btn = (active: boolean) =>
    `flex flex-1 items-center justify-center rounded px-2 text-[9.5px] leading-none transition-colors ${
      active ? "font-medium" : "hover:opacity-90"
    }`;

  return (
    <div
      className="mb-3 flex h-7 gap-0.5 rounded-md p-0.5"
      style={{ background: "var(--ln-theme-surface)" }}
      role="tablist"
    >
      <button
        type="button"
        role="tab"
        aria-selected={tab === "general"}
        className={btn(tab === "general")}
        style={{
          color: tab === "general" ? "var(--ln-theme-text)" : "var(--ln-theme-text-secondary)",
          background: tab === "general" ? "var(--ln-theme-surface-active)" : "transparent",
        }}
        onClick={() => onTabChange("general")}
      >
        {generalLabel}
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={tab === "sync"}
        className={btn(tab === "sync")}
        style={{
          color: tab === "sync" ? "var(--ln-theme-text)" : "var(--ln-theme-text-secondary)",
          background: tab === "sync" ? "var(--ln-theme-surface-active)" : "transparent",
        }}
        onClick={() => onTabChange("sync")}
      >
        {syncLabel}
      </button>
      {/* 关于：放在「同步」右侧 */}
      <button
        type="button"
        role="tab"
        aria-selected={tab === "about"}
        className={btn(tab === "about")}
        style={{
          color: tab === "about" ? "var(--ln-theme-text)" : "var(--ln-theme-text-secondary)",
          background: tab === "about" ? "var(--ln-theme-surface-active)" : "transparent",
        }}
        onClick={() => onTabChange("about")}
      >
        {aboutLabel}
      </button>
    </div>
  );
}

/**
 * 设置里的「关于」页：简介 + 全局快捷键。
 *
 * 原先「快捷键」是独立标签页，但内容不多、还占掉一个标签位；按用户反馈把它并到
 * 这里（标题仍叫「关于」），顺带解决了「关于单开一页太空、太占地方」的问题。
 * 外链（B站教程 / GitHub 源码）此前已按要求删除。
 */
function AboutTab({ locale }: { locale: Locale }) {
  const isZh = locale === "zh-CN";
  const mk = (key: MessageKey) => t(locale, key);

  return (
    <section className="space-y-3">
      <h3
        className="rounded-md px-2.5 py-1.5 text-sm font-medium"
        style={{
          color: "var(--ln-theme-text)",
          // 只包住文字，并给一个固定下限 →「关于」与「快捷键」两个小标签一样长
          display: "inline-block",
          minWidth: "4.5rem",
          /*
            深浅与上方标签栏区分：标签栏整条用的是 --ln-theme-surface，
            这里换深一档的 surface-active（六个主题下都稳定地更深/更实一档）。
          */
          background: "var(--ln-theme-surface-active)",
          boxShadow: "0 1px 2px rgba(0,0,0,0.07), 0 2px 6px rgba(0,0,0,0.06)",
        }}
      >
        {mk("settingsTabAbout")}
      </h3>
      <p
        className="text-sm leading-relaxed"
        style={{ color: "var(--ln-theme-text-secondary)" }}
      >
        {isZh
          ? "轻量本地待办工具，数据存于本机，透明面板常驻桌面。"
          : "Lightweight local to-do widget. Your data stays on your machine."}
      </p>

      {/* 全局快捷键（原「快捷键」标签页的内容）——标题与上面的「关于」同字号、同左对齐，
          同样带底色与阴影，两个小标题在视觉上都能和正文区分开 */}
      <h3
        className="rounded-md px-2.5 py-1.5 text-sm font-medium"
        style={{
          color: "var(--ln-theme-text)",
          // 只包住文字，并给一个固定下限 →「关于」与「快捷键」两个小标签一样长
          display: "inline-block",
          minWidth: "4.5rem",
          /*
            深浅与上方标签栏区分：标签栏整条用的是 --ln-theme-surface，
            这里换深一档的 surface-active（六个主题下都稳定地更深/更实一档）。
          */
          background: "var(--ln-theme-surface-active)",
          boxShadow: "0 1px 2px rgba(0,0,0,0.07), 0 2px 6px rgba(0,0,0,0.06)",
        }}
      >
        {mk("settingsTabShortcuts")}
      </h3>
      {/* 行距减半：原来是 space-y-2.5（10px） */}
      <div className="space-y-[5px]">
        <EditableShortcutRow
          label={mk("shortcutHideWindow")}
          shortcutKey="shortcutToggleWindow"
          notSetText={mk("shortcutNotSet")}
          pressKeysText={mk("shortcutPressKeys")}
          conflictText={mk("shortcutConflict")}
          clearLabel={mk("shortcutClear")}
        />
        <EditableShortcutRow
          label={mk("shortcutFocusMode")}
          shortcutKey="shortcutFocusMode"
          notSetText={mk("shortcutNotSet")}
          pressKeysText={mk("shortcutPressKeys")}
          conflictText={mk("shortcutConflict")}
          clearLabel={mk("shortcutClear")}
        />
        <EditableShortcutRow
          label={mk("shortcutWindowLock")}
          shortcutKey="shortcutWindowLock"
          notSetText={mk("shortcutNotSet")}
          pressKeysText={mk("shortcutPressKeys")}
          conflictText={mk("shortcutConflict")}
          clearLabel={mk("shortcutClear")}
        />
        <EditableShortcutRow
          label={mk("shortcutDesktopPin")}
          shortcutKey="shortcutDesktopPin"
          notSetText={mk("shortcutNotSet")}
          pressKeysText={mk("shortcutPressKeys")}
          conflictText={mk("shortcutConflict")}
          clearLabel={mk("shortcutClear")}
        />
        <EditableShortcutRow
          label={mk("shortcutNotesUnlock")}
          shortcutKey="shortcutNotesUnlock"
          notSetText={mk("shortcutNotSet")}
          pressKeysText={mk("shortcutPressKeys")}
          conflictText={mk("shortcutConflict")}
          clearLabel={mk("shortcutClear")}
        />
        <p className="text-xs pt-1" style={{ color: "var(--ln-theme-text-muted)" }}>
          {mk("shortcutHint")}
        </p>
      </div>
    </section>
  );
}

/* ──────────── 快捷键编辑 ──────────── */

/** 快捷键名类型统一来自 @/lib/db，此处不再本地声明 */

/** 判断是否为 macOS */
declare global {
  interface NavigatorUAData {
    platform?: string;
  }

  interface Navigator {
    userAgentData?: NavigatorUAData;
  }
}

function isMac(): boolean {
  return navigator.userAgentData?.platform?.toLowerCase().includes("mac") ?? navigator.userAgent.toLowerCase().includes("mac");
}

/** 将 Tauri 快捷键格式转换为显示格式 */
function formatShortcutForDisplay(shortcut: string): string {
  return shortcut
    .split("+")
    .map((part) => {
      switch (part) {
        case "CmdOrCtrl":
        case "CommandOrControl":
          return isMac() ? "⌘" : "Ctrl";
        case "Control":
          return "Ctrl";
        case "Alt":
          return isMac() ? "⌥" : "Alt";
        case "Shift":
          return isMac() ? "⇧" : "Shift";
        case "Super":
        case "Meta":
        case "Win":
          return isMac() ? "⌘" : "Win";
        default:
          return part;
      }
    })
    .join(isMac() ? "" : " + ");
}

/** 将键盘事件转换为 Tauri 快捷键格式 */
function keyEventToShortcut(e: KeyboardEvent): string | null {
  const key = e.key;

  // 忽略单独的修饰键
  if (["Control", "Alt", "Shift", "Meta"].includes(key)) return null;

  // 至少需要一个修饰键
  if (!e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) return null;

  const parts: string[] = [];

  if (isMac()) {
    if (e.metaKey) parts.push("CmdOrCtrl");
    if (e.ctrlKey) parts.push("Control");
  } else {
    if (e.ctrlKey) parts.push("CmdOrCtrl");
    if (e.metaKey) parts.push("Super");
  }
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");

  // 主键
  let mainKey: string;
  if (key === " ") mainKey = "Space";
  else if (key.length === 1) mainKey = key.toUpperCase();
  else mainKey = key;

  parts.push(mainKey);
  return parts.join("+");
}

function EditableShortcutRow({
  label,
  shortcutKey,
  notSetText,
  pressKeysText,
  conflictText,
  clearLabel,
}: {
  label: string;
  shortcutKey: ShortcutKey;
  notSetText: string;
  pressKeysText: string;
  conflictText: string;
  clearLabel: string;
}) {
  const value = useSettingsStore((s) => s[shortcutKey]);
  const setShortcut = useSettingsStore((s) => s.setShortcut);
  const [capturing, setCapturing] = useState(false);
  const [error, setError] = useState(false);

  useEffect(() => {
    if (!capturing) return;

    const handler = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();

      if (e.key === "Escape") {
        setCapturing(false);
        return;
      }

      if (e.key === "Backspace" || e.key === "Delete") {
        setShortcut(shortcutKey, "");
        setCapturing(false);
        return;
      }

      const shortcut = keyEventToShortcut(e);
      if (shortcut) {
        // 检查与其他快捷键冲突
        const state = useSettingsStore.getState();
        const conflict = (
          [
            "shortcutToggleWindow",
            "shortcutFocusMode",
            "shortcutWindowLock",
            "shortcutDesktopPin",
            "shortcutNotesUnlock",
          ] as ShortcutKey[]
        ).some((k) => k !== shortcutKey && state[k] === shortcut);
        if (conflict) {
          setError(true);
          window.setTimeout(() => setError(false), 1500);
          return;
        }
        setShortcut(shortcutKey, shortcut);
        setCapturing(false);
      }
    };

    document.addEventListener("keydown", handler, true);
    return () => document.removeEventListener("keydown", handler, true);
  }, [capturing, shortcutKey, setShortcut]);

  return (
    <div
      className="flex items-center justify-between gap-2"
      // 行高收到 1：这一行的实际高度由按钮帽决定，不再被未分层 font:inherit 带进来的 24px 行高撑开
      style={{ lineHeight: 1 }}
    >
      <span
        className="min-w-0 whitespace-nowrap overflow-hidden text-ellipsis"
        style={{ color: "var(--ln-theme-text)", fontSize: 13 }}
        title={label}
      >
        {label}
      </span>
      <div className="flex items-center gap-1 shrink-0">
        {value && !capturing && (
          <button
            type="button"
            onClick={() => setShortcut(shortcutKey, "")}
            className="shrink-0 flex h-5 w-5 items-center justify-center rounded transition hover:bg-white/10"
            style={{ color: "var(--ln-theme-text-muted)", fontSize: 12 }}
            title={clearLabel}
          >
            ×
          </button>
        )}
        <button
          type="button"
          onClick={() => { setCapturing(true); setError(false); }}
          className="shrink-0 rounded px-2 py-0.5 font-mono transition min-w-[72px] text-center"
          style={{
            // 比「常规」页的下拉再小一档，整块快捷键读起来更轻
            fontSize: SHORTCUT_FONT_SIZE,
            color: error
              ? "#f87171"
              : capturing
                ? "var(--ln-theme-text-muted)"
                : value
                  ? "var(--ln-theme-text-secondary)"
                  : "var(--ln-theme-text-muted)",
            background: "var(--ln-theme-surface)",
            border: `1px solid ${error ? "#f87171" : capturing ? "#0ea5e9" : "var(--ln-theme-border)"}`,
          }}
        >
          {error
            ? conflictText
            : capturing
              ? pressKeysText
              : value
                ? formatShortcutForDisplay(value)
                : notSetText}
        </button>
      </div>
    </div>
  );
}

/* ──────────── WebDAV 同步设置 ──────────── */

/// 同步方式选项（预留扩展，目前仅坚果云）
const SYNC_METHODS: Array<{ value: string; labelKey: "syncPresetJianguoyun" }> = [
  { value: "jianguoyun", labelKey: "syncPresetJianguoyun" },
];

/**
 * 坚果云 WebDAV 地址（同步方式目前只有它，所以直接作为默认值）。
 *
 * 之前只放在 placeholder 里 —— 灰色提示看着就像已经填好了，
 * 很容易漏填，然后同步时报「配置不完整」（用户实际踩过一次）。
 */
const JIANGUOYUN_URL = "https://dav.jianguoyun.com/dav/";

function formatSyncTime(ts: number, neverText: string): string {
  if (!ts) return neverText;
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function SyncSettings({ locale }: { locale: Locale }) {
  const mk = (key: MessageKey) => t(locale, key);
  const [enabled, setEnabled] = useState(false);
  const [url, setUrl] = useState(JIANGUOYUN_URL);
  const [user, setUser] = useState("");
  const [pass, setPass] = useState("");
  // 默认远端路径统一取自 DEFAULT_SETTINGS，避免和 Rust 侧 / 前端默认值三处脱节
  const [remotePath, setRemotePath] = useState<string>(
    DEFAULT_SETTINGS.webdavRemotePath,
  );
  const [lastSync, setLastSync] = useState(0);
  const [busy, setBusy] = useState<"" | "test" | "sync">("");
  const [status, setStatus] = useState<string>("");

  const load = useCallback(async () => {
    try {
      const cfg = await webdavGetConfig();
      setEnabled(cfg.enabled);
      // 库里没存地址就带出坚果云默认值：不给用户"留空"的机会
      setUrl(cfg.url || JIANGUOYUN_URL);
      setUser(cfg.user);
      setRemotePath(cfg.remotePath || DEFAULT_SETTINGS.webdavRemotePath);
      setPass(cfg.pass || "");
      setLastSync(cfg.lastSync);
    } catch (e) {
      setStatus(String(e));
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const save = useCallback(async () => {
    const cfg: Parameters<typeof webdavSetConfig>[0] = { enabled };
    if (url) cfg.url = url;
    if (user) cfg.user = user;
    if (remotePath) cfg.remotePath = remotePath;
    // 仅当用户输入了密码才更新（留空表示保留已保存密码）
    if (pass) cfg.pass = pass;
    await webdavSetConfig(cfg);
    setPass("");
    await load();
  }, [enabled, url, user, remotePath, pass, load]);

  const onToggle = async (v: boolean) => {
    setEnabled(v);
    // 仅写入非空的字段，避免打开开关时清空已保存的服务器/账号配置
    const cfg: Parameters<typeof webdavSetConfig>[0] = { enabled: v };
    if (url) cfg.url = url;
    if (user) cfg.user = user;
    if (remotePath) cfg.remotePath = remotePath;
    if (pass) cfg.pass = pass;
    await webdavSetConfig(cfg);
    setPass("");
    load();
  };

  const onTest = async () => {
    setBusy("test");
    setStatus(mk("syncTesting"));
    try {
      // 先保存当前配置（含可能的新密码，留空则保留已保存密码）
      await save();
      const msg = await webdavTest({
        url,
        user,
        pass,
        remotePath,
      });
      setStatus(msg);
    } catch (e) {
      // 这里失败的是「测试连接」，套「同步失败：」会让人以为同步动过他的数据
      setStatus(mk("syncTestError").replace("{msg}", String(e)));
    } finally {
      setBusy("");
    }
  };

  const onSync = async () => {
    setBusy("sync");
    setStatus(mk("syncSyncing"));
    try {
      // 先保存当前配置（确保最新值入库），再带上当前输入框值同步，避免依赖不完整的已存配置
      await save();
      const msg = await webdavSyncNow({
        url,
        user,
        pass,
        remotePath,
      });
      setStatus(msg);
      load();
    } catch (e) {
      setStatus(mk("syncStatusError").replace("{msg}", String(e)));
    } finally {
      setBusy("");
    }
  };

  const onRestore = async () => {
    if (!window.confirm(mk("syncRestoreConfirm"))) return;
    setBusy("sync");
    setStatus(mk("syncSyncing"));
    try {
      // 先保存当前配置，再带上当前输入框值恢复
      await save();
      const msg = await webdavRestore({
        url,
        user,
        pass,
        remotePath,
      });
      setStatus(msg);
      // 通知主界面刷新待办
      window.dispatchEvent(new CustomEvent("litenote-webdav-restored"));
    } catch (e) {
      setStatus(mk("syncStatusError").replace("{msg}", String(e)));
    } finally {
      setBusy("");
    }
  };

  const fieldWrap: React.CSSProperties = {
    display: "flex",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  };
  const labelStyle: React.CSSProperties = {
    fontSize: 13,
    color: "var(--ln-theme-text-secondary)",
    whiteSpace: "nowrap",
    flexShrink: 0,
  };
  const inputStyle: React.CSSProperties = {
    // 跟随界面宽度自适应，不再写死 260px 上限
    flex: "1 1 0",
    minWidth: 0,
    // 高度钉死成「同步方式」下拉一样的 24px：index.css 里未分层的 font:inherit 会把
    // Tailwind 的行高顶掉，靠 padding 撑高度就会各处不一致，所以直接给 height。
    height: 24,
    boxSizing: "border-box",
    padding: "0 8px",
    borderRadius: 6,
    fontSize: 13,
    color: "var(--ln-theme-text)",
    background: "var(--ln-theme-surface)",
    border: "1px solid var(--ln-theme-border)",
  };
  /** 与主面板「添加」同高（28px），字号显式给，避免被未分层的 font:inherit 顶成 16px */
  const syncBtnStyle: React.CSSProperties = {
    height: 28,
    boxSizing: "border-box",
    fontSize: 13,
  };

  return (
    <div className="space-y-4">
      <Switch checked={enabled} onChange={onToggle} label={mk("syncEnable")} />

      <div className={`space-y-2 ${enabled ? "" : "opacity-50 pointer-events-none"}`}>
        {/* 同步方式：下拉，目前仅坚果云，预留扩展。默认已带入预设地址，无需手动切换 */}
        <div style={fieldWrap}>
          <span style={labelStyle}>{mk("syncMethod")}</span>
          <div style={{ flex: "1 1 0", minWidth: 0 }}>
            <CustomSelect
              fullWidth
              label=""
              value="jianguoyun"
              onChange={(v) => {
                // 预留：未来接入其他同步方式时，在此根据 v 填入对应预设地址
                void v;
              }}
              options={SYNC_METHODS.map((m) => ({ value: m.value, label: mk(m.labelKey) }))}
            />
          </div>
        </div>

        {/* 同步频率（只读展示） */}
        <div style={fieldWrap}>
          <span style={labelStyle}>{mk("syncFreq")}</span>
          <span
            className="min-w-0 text-xs"
            style={{ color: "var(--ln-theme-text-secondary)", textAlign: "right" }}
          >
            {mk("syncFreqHint")}
          </span>
        </div>

        <div style={fieldWrap}>
          <span style={labelStyle}>{mk("syncServer")}</span>
          <input
            style={inputStyle}
            placeholder={mk("syncServerPlaceholder")}
            value={url}
            onChange={(e) => setUrl(e.target.value)}
          />
        </div>

        <div style={fieldWrap}>
          <span style={labelStyle}>{mk("syncUser")}</span>
          <input
            style={inputStyle}
            value={user}
            onChange={(e) => setUser(e.target.value)}
          />
        </div>

        <div style={fieldWrap}>
          <span style={labelStyle}>{mk("syncPass")}</span>
          <input
            style={inputStyle}
            type="password"
            autoComplete="new-password"
            value={pass}
            onChange={(e) => setPass(e.target.value)}
          />
        </div>

        <div style={fieldWrap}>
          <span style={labelStyle}>{mk("syncRemotePath")}</span>
          <input
            style={inputStyle}
            placeholder={mk("syncRemotePathPlaceholder")}
            value={remotePath}
            onChange={(e) => setRemotePath(e.target.value)}
          />
        </div>

        <div className="flex gap-2">
          <button
            type="button"
            onClick={onTest}
            disabled={busy !== "" || !url || !user}
            className="flex-1 rounded-md font-medium transition disabled:opacity-40"
            style={{ ...syncBtnStyle, background: "var(--ln-theme-surface)", color: "var(--ln-theme-text)" }}
          >
            {mk("syncTest")}
          </button>
          <button
            type="button"
            onClick={onSync}
            disabled={busy !== "" || !enabled}
            className="flex-1 rounded-md font-medium transition disabled:opacity-40"
            style={{ ...syncBtnStyle, background: "#0ea5e9", color: "white" }}
          >
            {mk("syncNow")}
          </button>
        </div>

        <button
          type="button"
          onClick={onRestore}
          disabled={busy !== "" || !enabled}
          className="w-full rounded-md font-medium transition disabled:opacity-40"
          style={{ ...syncBtnStyle, background: "var(--ln-theme-surface)", color: "#f87171", border: "1px solid var(--ln-theme-border)" }}
        >
          {mk("syncRestore")}
        </button>
      </div>

      {/* 「上次同步」原来离按钮区有 20px（外层 space-y-4 的 16px + pt-1 的 4px），
          正好比正文多出一整行，看着像另一个区块。这里用内联负 margin 把它提上来
          （内联样式一定盖得过 space-y-* 生成的 margin-top，不用跟 Tailwind 的层序较劲），
          最终留 4px 呼吸位。 */}
      <div
        className="text-xs space-y-1"
        style={{ color: "var(--ln-theme-text-muted)", marginTop: -12 }}
      >
        <div>{mk("syncLast")}{formatSyncTime(lastSync, mk("syncNever"))}</div>
        {status && <div style={{ color: "var(--ln-theme-text)" }}>{status}</div>}
      </div>
    </div>
  );
}

export function SettingsModal({
  open,
  locale,
  localeMode,
  onSetLocaleMode,
  panelOpacity,
  onPanelOpacityChange,
  clockCollapsed,
  onSetClockCollapsed,
  weekCalendarCollapsed,
  onSetWeekCalendarCollapsed,
  autoStart,
  onSetAutoStart,
  edgeHide,
  onSetEdgeHide,
  theme,
  onSetTheme,
  reminderMode,
  onSetReminderMode,
  contentFontSize,
  onSetContentFontSize,
  contentFontFamily,
  onSetContentFontFamily,
  memoFontSize,
  onSetMemoFontSize,
  memoFontFamily,
  onSetMemoFontFamily,
  importanceMarkerStyle,
  onSetImportanceMarkerStyle,
  tagsEnabled,
  onSetTagsEnabled,
  onClose,
}: SettingsModalProps) {
  const mk = (key: MessageKey) => t(locale, key);
  const overlayRef = useRef<HTMLDivElement>(null);
  const [tab, setTab] = useState<SettingsTab>("general");
  /** 字体那两项现在改谁：待办正文还是备忘正文 */
  const [fontTarget, setFontTarget] = useState<"todo" | "memo">("todo");

  // ESC 关闭
  useEffect(() => {
    if (!open) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [open, onClose]);

  useEffect(() => {
    if (open) setTab("general");
  }, [open]);

  if (!open) return null;

  return createPortal(
    <div
      ref={overlayRef}
      className="fixed inset-0 z-50 flex items-center justify-center"
      style={{ background: "var(--ln-theme-overlay)" }}
      onClick={(e) => { if (e.target === overlayRef.current) onClose(); }}
    >
      <div
        className="flex w-[88%] max-w-[440px] max-h-[90vh] flex-col rounded-lg px-5 py-5 shadow-2xl"
        style={{ background: "var(--ln-theme-bg)", backdropFilter: "var(--ln-theme-backdrop)" }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* 标题栏 */}
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-base font-semibold" style={{ color: "var(--ln-theme-text)" }}>
            {mk("settings")}
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="flex h-7 w-7 items-center justify-center rounded-full transition hover:bg-white/10"
            style={{ color: "var(--ln-theme-text-secondary)" }}
          >
            <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M18 6L6 18M6 6l12 12" />
            </svg>
          </button>
        </div>

        <SettingsTabs
          tab={tab}
          onTabChange={setTab}
          generalLabel={mk("settingsTabGeneral")}
          syncLabel={mk("syncTab")}
          aboutLabel={mk("settingsTabAbout")}
        />

        {/* 四个标签页共用同一个固定高度的内容区 —— 高度不一致会让切换时面板"跳大小"。
            取 340px 是为了容纳内容最多的「常规」页；窗口很矮时用 max-h 兜住，不会溢出。 */}
        {/* 四个标签页共用同一内容区。
            不加额外宽度/外边距：内容直接撑满卡片内容盒，左右边缘与上方标签栏
            （常规…关于那颗药丸的外沿）完全对齐；常规、同步、关于因此天然一致。 */}
        <div
          className="h-[340px] max-h-[calc(90vh-140px)] overflow-y-auto overflow-x-auto"
          style={{ scrollbarGutter: "stable" }}
        >
        {tab === "sync" ? (
          <SyncSettings locale={locale} />
        ) : tab === "general" ? (
          <>
        {/* 外观 */}
        <section className="mb-3">
          <div className="flex items-center gap-2">
            <span style={{ color: "var(--ln-theme-text)", whiteSpace: "nowrap" }} className="text-sm shrink-0">
              {mk("opacityLabel")}
            </span>
            <input
              type="range"
              min={15}
              max={100}
              value={Math.round(panelOpacity * 100)}
              onChange={(e) => onPanelOpacityChange(Number(e.target.value) / 100)}
              className="flex-1 h-4 rounded-full appearance-none cursor-pointer bg-transparent"
              style={{
                WebkitAppearance: "none",
                appearance: "none" as React.CSSProperties["appearance"],
                // 不设 min-width 时，浏览器会给 range 一个固有最小宽度，
                // 容器一收窄就会把整行撑出横向滚动条（之前底部那条就是它）。
                minWidth: 0,
              }}
            />
            <span className="text-xs w-8 text-right shrink-0" style={{ color: "var(--ln-theme-text-secondary)" }}>
              {Math.round(panelOpacity * 100)}%
            </span>
          </div>
          <style>{`
            input[type="range"]::-webkit-slider-runnable-track {
              height: 4px;
              border-radius: 999px;
              background: var(--ln-theme-text-muted);
            }
            input[type="range"]::-webkit-slider-thumb {
              -webkit-appearance: none;
              width: 14px;
              height: 14px;
              border-radius: 50%;
              background: white;
              margin-top: -5px;
              box-shadow: 0 1px 3px rgba(0,0,0,0.3);
              cursor: pointer;
            }
            input[type="range"]::-moz-range-track {
              height: 4px;
              border-radius: 999px;
              background: var(--ln-theme-text-muted);
            }
            input[type="range"]::-moz-range-thumb {
              width: 14px;
              height: 14px;
              border-radius: 50%;
              background: white;
              border: none;
              box-shadow: 0 1px 3px rgba(0,0,0,0.3);
              cursor: pointer;
            }
          `}</style>
        </section>

        {/*
          功能开关：一行两个，第一行「开机启动 / 贴边隐藏」，第二行「时钟区 / 周日历」。
          字号用未分层的 CSS 压到 13px —— Tailwind v4 的 text-sm 在 @layer utilities 里，
          会被 index.css 未分层的规则盖掉（这个坑在循环面板那边踩过一次）。
          四个都是同一种 30×18 滑块，滑块上不带字。
        */}
        <section className="mb-5">
          <div className="ln-switch-grid grid gap-x-2 gap-y-1.5">
            <Switch
              checked={autoStart}
              onChange={onSetAutoStart}
              label={mk("autoStart")}
            />
            <Switch
              checked={edgeHide}
              onChange={onSetEdgeHide}
              label={mk("edgeHide")}
            />
            <Switch
              checked={!clockCollapsed}
              onChange={(v) => onSetClockCollapsed(!v)}
              label={mk("showClockSection")}
            />
            <Switch
              checked={!weekCalendarCollapsed}
              onChange={(v) => onSetWeekCalendarCollapsed(!v)}
              label={mk("showWeekCalendarSection")}
            />
            <Switch
              checked={importanceMarkerStyle}
              onChange={onSetImportanceMarkerStyle}
              label={mk("importanceMarkerStyle")}
            />
            <Switch
              checked={tagsEnabled}
              onChange={onSetTagsEnabled}
              label={mk("tagsEnabled")}
            />
          </div>
          <style>{`
            .ln-switch-grid .ln-switch-label { font-size: 13px; }
            /* 固定两列；面板被拉得很窄时（CSS 视口 <260px ≈ 物理 <325px）退回一列，
               免得把「开机启动」这类标签挤成半截 */
            .ln-switch-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
            @media (max-width: 260px) {
              .ln-switch-grid { grid-template-columns: minmax(0, 1fr); }
            }
          `}</style>
        </section>

        {/* 分隔线 */}
        <div className="mb-3" style={{ borderTop: `1px solid var(--ln-theme-border-light)` }} />

        {/* 提醒方式 */}
        <section className="mb-1.5">
          <CustomSelect
            label={mk("reminderModeLabel")}
            value={reminderMode}
            onChange={onSetReminderMode}
            options={[
              { value: "popup" as const, label: mk("reminderModePopup") },
              { value: "system" as const, label: mk("reminderModeSystem") },
            ]}
          />
        </section>
        <div className="mb-1.5" style={{ borderTop: `1px solid var(--ln-theme-border-light)` }} />

        {/* 主题 */}
        <section className="mb-1.5">
          <CustomSelect
            label={mk("themeLabel")}
            value={theme}
            onChange={onSetTheme}
            options={[
              { value: "glass" as const, label: mk("themeGlass") },
              { value: "dark" as const, label: mk("themeDark") },
              { value: "light" as const, label: mk("themeLight") },
              { value: "yellow" as const, label: mk("themeYellow") },
              { value: "gray" as const, label: mk("themeGray") },
              { value: "pink" as const, label: mk("themePink") },
            ]}
          />
        </section>

        {/* 语言 */}
        <section>
          <CustomSelect
            label={mk("language")}
            value={localeMode}
            onChange={onSetLocaleMode}
            options={[
              { value: "system" as const, label: mk("langSystem") },
              { value: "zh-CN" as const, label: mk("langZh") },
              { value: "en" as const, label: mk("langEn") },
            ]}
          />
        </section>

        {/* 分隔线 */}
        <div className="my-3" style={{ borderTop: `1px solid var(--ln-theme-border-light)` }} />

        {/*
          待办与备忘各一套字体字号。这颗写的就是当前改的那一套，点一下切到另一套，
          下面「内容字体 / 内容字号」两项跟着换 —— 不再单独占一行。
        */}
        <section className="mb-3">
          <div className="flex items-center gap-2">
            <button
              type="button"
              title={mk("fontTargetHint")}
              onClick={() =>
                setFontTarget(fontTarget === "todo" ? "memo" : "todo")
              }
              className="shrink-0 rounded-[6px] border px-2 py-[3px] font-bold leading-tight"
              style={{
                fontSize: 12,
                borderColor: "var(--ln-theme-border)",
                background: "var(--ln-theme-surface-active)",
                color: "var(--ln-theme-text)",
              }}
            >
              {mk(fontTarget === "todo" ? "fontTargetTodo" : "fontTargetMemo")}
            </button>
            <div className="min-w-0 flex-1">
              {/* 内容字体：每个选项用它自己的字体渲染，方便直接预览效果 */}
              <CustomSelect
                label={mk("contentFontFamilyLabel")}
                value={fontTarget === "memo" ? memoFontFamily : contentFontFamily}
                onChange={fontTarget === "memo" ? onSetMemoFontFamily : onSetContentFontFamily}
                options={CONTENT_FONT_IDS.map((id) => ({
                  value: id,
                  label: mk(FONT_LABEL_KEYS[id]),
                  style: { fontFamily: resolveContentFontStack(id) },
                }))}
              />
            </div>
          </div>
        </section>

        {/* 内容字号：只影响当前选中的一档（待办 / 备忘）正文，界面其它字体 / 字号一律不变 */}
        <section>
          <div className="flex items-center gap-2">
            <span
              style={{ color: "var(--ln-theme-text)", whiteSpace: "nowrap" }}
              className="text-sm shrink-0"
            >
              {mk("contentFontLabel")}
            </span>
            <input
              type="range"
              min={CONTENT_FONT_SIZE_MIN}
              max={CONTENT_FONT_SIZE_MAX}
              step={0.5}
              value={fontTarget === "memo" ? memoFontSize : contentFontSize}
              onChange={(e) =>
                (fontTarget === "memo" ? onSetMemoFontSize : onSetContentFontSize)(
                  Number(e.target.value),
                )
              }
              className="flex-1 h-4 rounded-full appearance-none cursor-pointer bg-transparent"
              style={{
                WebkitAppearance: "none",
                appearance: "none" as React.CSSProperties["appearance"],
                // 不设 min-width 时，浏览器会给 range 一个固有最小宽度，
                // 容器一收窄就会把整行撑出横向滚动条（之前底部那条就是它）。
                minWidth: 0,
              }}
            />
            <span
              className="text-xs w-9 text-right shrink-0"
              style={{ color: "var(--ln-theme-text-secondary)" }}
            >
              {fontTarget === "memo" ? memoFontSize : contentFontSize}px
            </span>
          </div>
        </section>
          </>
        ) : (
          <AboutTab locale={locale} />
        )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
