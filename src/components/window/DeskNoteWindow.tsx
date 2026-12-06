import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { emit, listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { insertTodo, loadCategories, loadTodos, removeTodo, updateTodo } from "@/lib/db";
import { CONTENT_FONT_STACKS } from "@/lib/contentFonts";
import { resolveLocale, t } from "@/i18n";
import type { MessageKey } from "@/i18n/messages";
import { useSettingsStore } from "@/stores/settingsStore";
import { UNCATEGORIZED_CATEGORY_ID, type TodoItem } from "@/types/todo";

/**
 * 桌面便笺窗口（?window=note&todoId=…）：一条待办/备忘 = 桌面上独立的一张纸。
 *
 * 顶栏按 Win7 便笺的样子：左边写这张纸是「待办」还是「备忘」，右边一排功能图标
 * 依次是 完成（仅待办）、新增、钉桌面、皮肤、列表、×（隐藏）。
 * 删除放在底栏（顶栏那一排是他点名的六个，不再往里塞）。
 * 皮肤是便笺自己的 8 色（按截图取色），和主程序主题、和面板里那五个「重要程度」色点都无关；
 * 选中的皮肤记在本机 desk_note_geom.skin 里，不进云同步。
 */

/**
 * 便笺皮肤。dot 是截图上那 8 个色块的取样值，bg/strip 由它调淡、调深一档：
 * 纸面要能看清字，所以纸比色块淡，顶栏比纸深。
 */
type Skin = {
  dot: string;
  bg: string;
  strip: string;
  ink: string;
  line: string;
  name: string;
  nameEn: string;
};

const SKINS: Record<string, Skin> = {
  yellow: { dot: "#FDD802", bg: "#FFF09A", strip: "#F3D24E", ink: "#3B3320", line: "#FBE98F", name: "黄", nameEn: "Yellow" },
  pink: { dot: "#FF80B9", bg: "#FFC4DD", strip: "#F58CB8", ink: "#4A2233", line: "#F7BBD4", name: "粉", nameEn: "Pink" },
  lime: { dot: "#A5E644", bg: "#DDF3AE", strip: "#B8E36E", ink: "#2C3A17", line: "#D2EFA0", name: "嫩绿", nameEn: "Lime" },
  blue: { dot: "#78B0F5", bg: "#CBE3FB", strip: "#93C0F2", ink: "#1E3350", line: "#BFDFFA", name: "蓝", nameEn: "Blue" },
  purple: { dot: "#D19FFF", bg: "#EBD4FB", strip: "#DBA9F5", ink: "#3A2350", line: "#E4C6FA", name: "紫", nameEn: "Purple" },
  green: { dot: "#7AED69", bg: "#C8F3C0", strip: "#97E88A", ink: "#21401D", line: "#BCEFB4", name: "绿", nameEn: "Green" },
  sand: { dot: "#FFE186", bg: "#FFF2CE", strip: "#F8DFA0", ink: "#403722", line: "#FBEBBE", name: "米", nameEn: "Sand" },
  white: { dot: "#FFFFFF", bg: "#F5F6F8", strip: "#DEE1E6", ink: "#3A3F45", line: "#E8EAEE", name: "白", nameEn: "White" },
};
const SKIN_ORDER = ["yellow", "pink", "lime", "blue", "purple", "green", "sand", "white"];
const DEFAULT_SKIN = "yellow";

const TODOS_EVENT = "litenote-todos-updated";
/** Rust 侧改了这张纸的桌面层钉住状态（单张开关、托盘或快捷键统一解锁）时广播 */
const PIN_EVENT = "litenote-note-pin";

export function DeskNoteWindow({ todoId }: { todoId: string }) {
  const localeMode = useSettingsStore((s) => s.localeMode);
  const locale = resolveLocale(localeMode);
  const initSettings = useSettingsStore((s) => s.init);
  const contentFontSize = useSettingsStore((s) => s.contentFontSize);
  const contentFontFamily = useSettingsStore((s) => s.contentFontFamily);
  const memoFontSize = useSettingsStore((s) => s.memoFontSize);
  const memoFontFamily = useSettingsStore((s) => s.memoFontFamily);

  const [row, setRow] = useState<TodoItem | null>(null);
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState(false);
  const [pickSkin, setPickSkin] = useState(false);
  const [pickList, setPickList] = useState(false);
  /** 列表弹层里的同标签条目（打开时才读库，不常驻） */
  const [listRows, setListRows] = useState<TodoItem[]>([]);
  /** 这条所属标签的名字：顶栏标题「待办/工作」和列表弹层共用 */
  const [catName, setCatName] = useState("");
  /** 这张纸有没有挂进桌面层（壁纸那一层、键鼠穿透）；和主面板的钉桌面各记各的。
      Rust 建窗时烧的是 pin=0/1，只有 1 才算已经钉住 */
  const [deskPin, setDeskPin] = useState(() => {
    const s = new URLSearchParams(window.location.search).get("pin");
    return s === "1" || s === "true";
  });
  const [armedDelete, setArmedDelete] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  // 正在打字时收到的远端刷新不能把光标和草稿冲掉
  const editingRef = useRef(false);
  editingRef.current = editing;

  const mk = useCallback((key: MessageKey) => t(locale, key), [locale]);
  /*
    建窗时 Rust 把皮肤烧在 URL 上：读库要等一会儿，没有这个初值的话
    深色纸（比如浅紫）会先闪一下默认黄。
  */
  const urlSkin = useMemo(() => {
    const s = new URLSearchParams(window.location.search).get("skin");
    return s && s in SKINS ? s : DEFAULT_SKIN;
  }, []);
  const [skinId, setSkinId] = useState(urlSkin);
  const paper = SKINS[skinId] ?? SKINS[DEFAULT_SKIN];

  useEffect(() => {
    void initSettings();
  }, [initSettings]);

  useEffect(() => {
    const root = document.documentElement;
    root.classList.add("ln-note");
    return () => root.classList.remove("ln-note");
  }, []);

  const label = useMemo(() => {
    try {
      return getCurrentWindow().label;
    } catch {
      return "";
    }
  }, []);

  /** 通知面板和其它纸：这条数据变了（Rust 端发的 source 是 "rust"，不会自我跳过） */
  const announce = useCallback(() => {
    emit(TODOS_EVENT, { ts: Date.now(), source: label }).catch(() => {});
  }, [label]);

  const refresh = useCallback(
    async (closeWhenGone: boolean) => {
      const all = await loadTodos();
      const found = all.find((x) => x.id === todoId) ?? null;
      // 条目被删了或已从桌面取下：这张纸没有存在理由，关掉
      if ((!found || !found.deskPinned) && closeWhenGone) {
        getCurrentWindow().close().catch(() => {});
        return;
      }
      setRow(found);
      if (!editingRef.current && found) setDraft(found.text);
    },
    [todoId],
  );

  useEffect(() => {
    if (!todoId) return;
    let stop = false;
    // 这个窗口是第二个连到同一个 sqlite 文件的连接，建表可能和主窗口撞车，重试两次
    (async () => {
      for (let i = 0; i < 3; i += 1) {
        try {
          await refresh(false);
          return;
        } catch (e) {
          if (i === 2) console.error("[DeskNote] 读取便笺失败:", e);
          await new Promise((r) => setTimeout(r, 300 * (i + 1)));
        }
      }
      if (!stop) void getCurrentWindow().close().catch(() => {});
    })();
    return () => {
      stop = true;
    };
  }, [refresh, todoId]);

  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let alive = true;
    listen<{ ts: number; source?: string }>(TODOS_EVENT, async (event) => {
      if (event.payload.source === label) return;
      try {
        await refresh(true);
      } catch (e) {
        console.error("[DeskNote] 刷新失败:", e);
      }
    }).then((fn) => {
      if (alive) unlisten = fn;
      else fn();
    });
    return () => {
      alive = false;
      if (unlisten) unlisten();
    };
  }, [label, refresh]);

  /*
    钉住状态由 Rust 说了算：单张开关会回一条，托盘「解锁所有便笺」和快捷键会对
    每张被摘回的纸各回一条。钉上之后纸面点不动，图标只能靠这条事件自己灭掉。
  */
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let alive = true;
    listen<{ todoId: string; on: boolean }>(PIN_EVENT, (event) => {
      if (event.payload.todoId !== todoId) return;
      const on = event.payload.on;
      setDeskPin(on);
      if (on) {
        setPickSkin(false);
        setPickList(false);
      }
    }).then((fn) => {
      if (alive) unlisten = fn;
      else fn();
    });
    return () => {
      alive = false;
      if (unlisten) unlisten();
    };
  }, [todoId]);

  /*
    顶栏标题要写「待办/工作」，标签名在 categories 里，读一次跟着这条的 categoryId 走。
  */
  useEffect(() => {
    const cat = row?.categoryId || UNCATEGORIZED_CATEGORY_ID;
    let alive = true;
    loadCategories()
      .then((cs) => {
        if (alive) setCatName(cs.find((c) => c.id === cat)?.name ?? "");
      })
      .catch((e) => console.error("[DeskNote] 读标签名失败:", e));
    return () => {
      alive = false;
    };
  }, [row?.categoryId]);

  /*
    弹层（皮肤、列表）点外面就收起。
    顶栏按钮自己负责开合，弹层里的色块和条目要留给各自的 onClick，所以这两类都不接管：
    否则按下时先被这里关掉、组件当场卸载，click 就永远落不到色块上（1.7.3 那轮
    「皮肤点不动、列表只能看不能切」就是这个原因）。
  */
  useEffect(() => {
    if (!pickSkin && !pickList) return;
    const onDown = (e: PointerEvent) => {
      const el = e.target as HTMLElement | null;
      if (el && el.closest(".note-btn, .note-swatches, .note-list")) return;
      setPickSkin(false);
      setPickList(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [pickSkin, pickList]);

  const startEdit = () => {
    setEditing(true);
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const commitText = useCallback(() => {
    setEditing(false);
    const next = draft.replace(/\s+$/, "");
    if (!row || next === row.text) return;
    const updated: TodoItem = { ...row, text: next, updateTime: Date.now() };
    setRow(updated);
    setDraft(next);
    updateTodo(updated)
      .then(announce)
      .catch((e) => console.error("[DeskNote] 保存正文失败:", e));
  }, [announce, draft, row]);

  /** 皮肤只写本机的 desk_note_geom.skin：不碰正文，也不碰 update_time */
  const pickSkinColor = (id: string) => {
    setPickSkin(false);
    if (id === skinId) return;
    setSkinId(id);
    invoke("set_desk_note_skin", { todoId, skin: id }).catch((e) =>
      console.error("[DeskNote] 保存皮肤失败:", e),
    );
  };

  /**
   * 完成 / 取消完成（仅待办）。
   * 与面板 toggleCompleted 同一套口径：完成即终结，截止与循环一并归零。
   */
  const toggleDone = () => {
    if (!row || row.isMemo) return;
    const now = Date.now();
    const next = !row.completed;
    const updated: TodoItem = {
      ...row,
      completed: next,
      completedTime: next ? now : 0,
      pinned: next ? false : row.pinned,
      dueDate: next ? 0 : row.dueDate,
      isRecurring: next ? false : row.isRecurring,
      recurrenceType: next ? "none" : row.recurrenceType,
      recurrenceConfig: next ? "" : row.recurrenceConfig,
      reminded: next ? false : row.reminded,
      updateTime: now,
    };
    setRow(updated);
    updateTodo(updated)
      .then(announce)
      .catch((e) => console.error("[DeskNote] 完成操作失败:", e));
  };

  /** 列表：这张纸所在标签下的条目，点一条就把那张纸叫到桌面上 */
  const openList = () => {
    if (pickList) {
      setPickList(false);
      return;
    }
    setPickSkin(false);
    void (async () => {
      try {
        const all = await loadTodos();
        const cat = row?.categoryId || UNCATEGORIZED_CATEGORY_ID;
        setListRows(all.filter((x) => (x.categoryId || UNCATEGORIZED_CATEGORY_ID) === cat));
        setPickList(true);
      } catch (e) {
        console.error("[DeskNote] 读标签列表失败:", e);
      }
    })();
  };

  const openPaperOf = (id: string) => {
    setPickList(false);
    if (id === todoId) return;
    invoke("pin_desk_note", { todoId: id, anchorId: todoId }).catch((e) =>
      console.error("[DeskNote] 打开同标签便笺失败:", e),
    );
  };

  const addPaper = () => {
    if (!row) return;
    const now = Date.now();
    const id = crypto.randomUUID();
    // 默认②：便笺上按 ＋ 建的是一条备忘，桌面会另开一张纸接着写
    const item: TodoItem = {
      id,
      text: "",
      categoryId: row.categoryId || UNCATEGORIZED_CATEGORY_ID,
      colorId: row.colorId,
      pinned: false,
      completed: false,
      completedTime: 0,
      sortOrder: row.sortOrder + 0.5,
      createTime: now,
      updateTime: now,
      dueDate: 0,
      reminded: false,
      isRecurring: false,
      recurrenceType: "none",
      recurrenceConfig: "",
      isMemo: true,
      deskPinned: true,
    };
    // 先记下皮肤再开窗：Rust 建窗时从库里读皮肤烧在 URL 上，顺序反了新开的那张会回到默认黄
    insertTodo(item)
      .then(() => invoke("set_desk_note_skin", { todoId: id, skin: skinId }))
      .then(() => invoke("pin_desk_note", { todoId: id, anchorId: todoId }))
      .then(announce)
      .catch((e) => console.error("[DeskNote] 新增便笺失败:", e));
  };

  const deleteRow = () => {
    if (!row) return;
    if (!armedDelete) {
      setArmedDelete(true);
      window.setTimeout(() => setArmedDelete(false), 3000);
      return;
    }
    setArmedDelete(false);
    const id = row.id;
    removeTodo(id)
      .then(() => invoke("unpin_desk_note", { todoId: id }))
      .catch((e) => console.error("[DeskNote] 删除失败:", e));
  };

  const unpin = () => {
    invoke("unpin_desk_note", { todoId }).catch((e) =>
      console.error("[DeskNote] 取下便笺失败:", e),
    );
  };

  /*
    图钉：把这张纸挂进桌面层（贴到壁纸那一层，别的窗口盖不住它，键鼠穿透＝点不动），
    做法与主程序的钉桌面一致，但两边状态互不相干。挂上之后纸上什么都点不动，
    要摘回来只能走托盘「解锁所有便笺」或那条快捷键——所以这里只负责钉上，
    点亮的图标由 Rust 回的那条事件决定，不自己抢先点亮。
  */
  const pinToLayer = () => {
    if (deskPin) return;
    setPickSkin(false);
    setPickList(false);
    invoke("set_desk_note_pin", { todoId, on: true }).catch((e) =>
      console.error("[DeskNote] 钉进桌面层失败:", e),
    );
  };

  const startResize = () => {
    getCurrentWindow().startResizeDragging("SouthEast").catch(() => {});
  };

  const fontStack = CONTENT_FONT_STACKS[row?.isMemo ? memoFontFamily : contentFontFamily];
  const fontSize = row?.isMemo ? memoFontSize : contentFontSize;
  const showDraft = editing ? draft : row?.text ?? "";

  return (
    <div className="note-root" style={{ background: paper.bg, color: paper.ink }}>
      {/*
        顶栏：左边「待办/工作」这样写类型加标签，右边四颗：钉桌面、皮肤、列表、从桌面取下。
        整条可拖，图标常驻。已完成和新增不在这条上，它们在底栏左边（用户指定）。
      */}
      <div className="note-strip" data-tauri-drag-region style={{ background: paper.strip }}>
        <span className="note-kind">
          {(row?.isMemo ? mk("noteKindMemo") : mk("noteKindTodo")) + (catName ? `/${catName}` : "")}
        </span>
        <span className="note-strip-gap" />

        <button
          type="button"
          className={"note-btn" + (deskPin ? " on" : "")}
          data-tauri-no-drag
          title={deskPin ? mk("noteUnpinDesk") : mk("notePinDesk")}
          aria-label={deskPin ? mk("noteUnpinDesk") : mk("notePinDesk")}
          aria-pressed={deskPin}
          onClick={pinToLayer}
        >
          {/* 点亮＝已经贴到壁纸那一层了（此时纸上点不动，解锁走托盘或快捷键） */}
          <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden>
            <path
              d="M8 1.6 10.4 6v2.2l1.6 1.4v1.3H4v-1.3L5.6 8.2V6L8 1.6Zm0 11v1.8"
              fill={deskPin ? "currentColor" : "none"}
              stroke="currentColor"
              strokeWidth="1.3"
              strokeLinejoin="round"
            />
          </svg>
        </button>

        <button
          type="button"
          className={"note-btn" + (pickSkin ? " on" : "")}
          data-tauri-no-drag
          title={mk("noteSkin")}
          aria-label={mk("noteSkin")}
          onClick={() => {
            setPickList(false);
            setPickSkin((v) => !v);
          }}
        >
          {/* 截图里那枚「点阵」：点开是 8 色皮肤 */}
          <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden fill="currentColor">
            {[2, 5.5, 9].flatMap((y) =>
              [2, 6, 10].map((x) => <circle key={`${x}-${y}`} cx={x} cy={y} r="1" />),
            )}
          </svg>
        </button>

        <button
          type="button"
          className={"note-btn" + (pickList ? " on" : "")}
          data-tauri-no-drag
          title={mk("noteList")}
          aria-label={mk("noteList")}
          onClick={openList}
        >
          <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden>
            {[3, 6, 9].map((y) => (
              <path
                key={y}
                d={`M2 ${y}h8`}
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
              />
            ))}
          </svg>
        </button>

        <button
          type="button"
          className="note-btn"
          data-tauri-no-drag
          title={mk("noteUnpin")}
          aria-label={mk("noteUnpin")}
          onClick={unpin}
        >
          {/* 图钉划一道斜杠：从桌面取下（纸关掉，条目还在列表里） */}
          <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden>
            <path
              d="M8 1.6 10.4 6v2.2l1.6 1.4v1.3H4v-1.3L5.6 8.2V6L8 1.6Zm0 11v1.8"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.3"
              strokeLinejoin="round"
            />
            <path
              d="M2.2 13.8 13.8 2.2"
              stroke="currentColor"
              strokeWidth="1.4"
              strokeLinecap="round"
            />
          </svg>
        </button>

        {pickSkin ? (
          <div className="note-swatches" data-tauri-no-drag>
            {SKIN_ORDER.map((id) => (
              <button
                key={id}
                type="button"
                title={locale === "en" ? SKINS[id].nameEn : SKINS[id].name}
                aria-label={locale === "en" ? SKINS[id].nameEn : SKINS[id].name}
                className={"note-swatch" + (id === skinId ? " on" : "")}
                style={{ background: SKINS[id].dot }}
                onClick={() => pickSkinColor(id)}
              />
            ))}
          </div>
        ) : null}

        {pickList ? (
          <div className="note-list" data-tauri-no-drag>
            <div className="note-list-head">{catName}</div>
            {listRows.length === 0 ? (
              <div className="note-list-empty">{mk("noteListEmpty")}</div>
            ) : (
              listRows.map((x) => (
                <button
                  key={x.id}
                  type="button"
                  className={"note-list-item" + (x.id === todoId ? " cur" : "")}
                  onClick={() => openPaperOf(x.id)}
                >
                  <span className="note-list-mark" style={{ background: SKINS[skinId].dot }} />
                  <span className="note-list-text" style={{ textDecoration: x.completed ? "line-through" : "none" }}>
                    {x.text || mk("noteEmpty")}
                  </span>
                </button>
              ))
            )}
          </div>
        ) : null}
      </div>

      <div className="note-body" onClick={editing ? undefined : startEdit}>
        {editing ? (
          <textarea
            ref={textareaRef}
            className="note-input"
            style={{ fontFamily: fontStack, fontSize }}
            value={draft}
            data-tauri-no-drag
            onBlur={commitText}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                commitText();
              } else if (e.key === "Escape") {
                e.preventDefault();
                setDraft(row?.text ?? "");
                setEditing(false);
              }
            }}
          />
        ) : (
          <div
            className="note-text"
            style={{
              fontFamily: fontStack,
              fontSize,
              textDecoration: row?.completed ? "line-through" : "none",
            }}
            title={showDraft || undefined}
          >
            {showDraft || <span className="note-placeholder">{mk("noteEmpty")}</span>}
          </div>
        )}
      </div>

      {/* 底栏：左边按他点名的顺序排三个——已完成（只有待办才有）、新增、删除；再往后是起始时间、截止，最右点阵把手 */}
      <div className="note-foot" data-tauri-no-drag>
        {row && !row.isMemo ? (
          <button
            type="button"
            className={"note-btn" + (row.completed ? " on" : "")}
            title={row.completed ? mk("menuUndone") : mk("menuDone")}
            aria-label={row.completed ? mk("menuUndone") : mk("menuDone")}
            onClick={toggleDone}
          >
            <svg width="11" height="11" viewBox="0 0 12 12" aria-hidden>
              <path
                d="M2 6.4 4.6 9 10 3"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.7"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        ) : null}

        <button
          type="button"
          className="note-btn"
          title={mk("noteNew")}
          aria-label={mk("noteNew")}
          onClick={addPaper}
        >
          <svg width="11" height="11" viewBox="0 0 12 12" aria-hidden>
            <path d="M6 2v8M2 6h8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          </svg>
        </button>

        <button
          type="button"
          className={"note-btn" + (armedDelete ? " armed" : "")}
          title={armedDelete ? mk("noteDeleteConfirm") : mk("noteDelete")}
          aria-label={mk("noteDelete")}
          onClick={deleteRow}
        >
          <svg width="11" height="11" viewBox="0 0 14 14" aria-hidden>
            <path
              d="M2.5 4h9M5.5 4V2.5h3V4M4 4l.6 8h4.8L10 4"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.3"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>
        <span className="note-stamp">{formatCreated(row?.createTime ?? 0, locale === "en")}</span>
        {row && !row.isMemo && row.dueDate > 0 ? (
          <span className="note-due">{formatDue(row.dueDate, locale === "en")}</span>
        ) : null}
        <span className="note-grip" title={mk("noteResize")} onPointerDown={startResize}>
          <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden fill="currentColor">
            {[
              [10, 4],
              [7, 7],
              [10, 7],
              [4, 10],
              [7, 10],
              [10, 10],
            ].map(([x, y]) => (
              <circle key={`${x}-${y}`} cx={x} cy={y} r="1" />
            ))}
          </svg>
        </span>
      </div>

      <NoteStyles />
    </div>
  );
}

/** 顶栏那行小字：这张纸是哪天开始贴着的 */
function formatCreated(ts: number, isEn: boolean): string {
  if (!ts) return "";
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return isEn
    ? `${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
    : `${p(d.getMonth() + 1)}月${p(d.getDate())}日 ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 待办的截止时间：便笺上只看不改，改时间回面板做 */
function formatDue(ts: number, isEn: boolean): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  const time = `${p(d.getHours())}:${p(d.getMinutes())}`;
  const today = new Date();
  const sameDay =
    d.getFullYear() === today.getFullYear() &&
    d.getMonth() === today.getMonth() &&
    d.getDate() === today.getDate();
  if (sameDay) return isEn ? `Due ${time}` : `今天 ${time}`;
  return formatCreated(ts, isEn);
}

function NoteStyles() {
  return (
    <style>{`
      .note-root {
        position: fixed;
        inset: 0;
        display: flex;
        flex-direction: column;
        font-family: var(--ln-font-stack, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif);
        -webkit-user-select: none;
        user-select: none;
        overflow: hidden;
      }
      .note-strip {
        position: relative;
        display: flex;
        align-items: center;
        gap: 2px;
        height: 24px;
        padding: 0 4px;
        flex-shrink: 0;
        opacity: 0.95;
      }
      .note-strip-gap { flex: 1; min-width: 0; }
      .note-kind {
        padding-left: 2px;
        font-size: 11px;
        opacity: 0.78;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        flex-shrink: 0;
        max-width: 45%;
      }
      .note-btn {
        border: 0;
        background: transparent;
        color: inherit;
        width: 20px; height: 20px;
        border-radius: 4px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        opacity: 0.5;
        padding: 0;
        flex-shrink: 0;
      }
      .note-btn:hover { opacity: 1; background: rgba(0,0,0,0.10); }
      .note-btn.on { opacity: 1; background: rgba(0,0,0,0.12); }
      .note-btn.armed { color: #c0392b; opacity: 1; }

      .note-body {
        flex: 1;
        min-height: 0;
        display: flex;
        flex-direction: column;
        padding: 8px 10px 4px;
        cursor: text;
      }
      .note-text {
        flex: 1;
        min-height: 0;
        overflow: auto;
        line-height: 1.45;
        white-space: pre-wrap;
        word-break: break-word;
        cursor: text;
      }
      .note-placeholder { opacity: 0.42; }
      .note-input {
        flex: 1;
        min-height: 0;
        width: 100%;
        border: 0;
        outline: none;
        resize: none;
        background: transparent;
        color: inherit;
        line-height: 1.45;
        padding: 0;
        -webkit-user-select: text;
        user-select: text;
      }

      /* 底栏：左是这张纸的起始时间/截止，右是点阵把手 */
      .note-foot {
        display: flex;
        align-items: flex-end;
        gap: 6px;
        padding: 0 3px 2px 7px;
        flex-shrink: 0;
        font-size: 10px;
        opacity: 0.62;
      }
      .note-stamp { white-space: nowrap; }
      .note-foot .note-btn { width: 16px; height: 16px; opacity: 0.45; }
      .note-foot .note-btn:hover { opacity: 0.9; }
      .note-due { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .note-grip {
        margin-left: auto;
        width: 14px; height: 14px;
        display: inline-flex;
        align-items: flex-end;
        justify-content: flex-end;
        cursor: nwse-resize;
        flex-shrink: 0;
      }
      .note-grip:hover { opacity: 0.7; }

      /* 皮肤面板：按截图那样 2 行 4 列的色块，贴在顶栏那枚点阵下面 */
      .note-swatches {
        position: absolute;
        right: 26px;
        top: 25px;
        display: grid;
        grid-template-columns: repeat(4, 20px);
        gap: 6px;
        padding: 7px 8px;
        border-radius: 6px;
        background: rgba(255,255,255,0.95);
        box-shadow: 0 3px 10px rgba(0,0,0,0.22);
        z-index: 3;
      }
      .note-swatch {
        width: 20px; height: 20px;
        border-radius: 50%;
        border: 1px solid rgba(0,0,0,0.18);
        cursor: pointer;
        padding: 0;
      }
      .note-swatch:hover { transform: scale(1.12); }
      .note-swatch.on { box-shadow: 0 0 0 2px rgba(0,0,0,0.55); }

      /* 列表弹层：本条所在标签下的条目，点一条把那张纸叫出来 */
      .note-list {
        position: absolute;
        right: 4px;
        top: 25px;
        width: 210px;
        max-height: 220px;
        overflow-y: auto;
        padding: 4px 0;
        border-radius: 6px;
        background: rgba(255,255,255,0.96);
        box-shadow: 0 3px 12px rgba(0,0,0,0.24);
        z-index: 3;
        color: #2b2f34;
      }
      .note-list-head {
        padding: 2px 9px 4px;
        font-size: 11px;
        color: #7c828b;
        border-bottom: 1px solid #ececec;
        margin-bottom: 2px;
      }
      .note-list-empty { padding: 6px 9px; font-size: 12px; color: #7c828b; }
      .note-list-item {
        display: flex;
        align-items: center;
        gap: 6px;
        width: 100%;
        border: 0;
        background: transparent;
        padding: 3px 9px;
        font-size: 12px;
        text-align: left;
        cursor: pointer;
        color: inherit;
      }
      .note-list-item:hover { background: rgba(0,0,0,0.07); }
      .note-list-item.cur { font-weight: 700; }
      .note-list-mark {
        width: 6px; height: 6px;
        border-radius: 50%;
        flex-shrink: 0;
      }
      .note-list-text {
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
    `}</style>
  );
}
