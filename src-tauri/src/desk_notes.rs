//! 桌面便笺（1.7.3）：把一条待办/备忘钉成桌面上独立的一张纸。
//!
//! 刻意单独成模块，主面板 / 提醒弹窗 / 云同步的代码路径都不动：
//! - 数据只多用一列 `todos.desk_pinned`（0/1），纸摆在哪、多大写在自己的表
//!   `desk_note_geom` 里（不进云同步，那是本机的桌面状态）；
//! - 窗口标签统一 `note-<todoId>`，和 `reminder-*` 一样不进任务栏；
//! - 正文与配色由便笺窗口自己从数据库读（一个连接一行数据），Rust 只在
//!   钉/取和几何回写时碰库。

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use rusqlite::Connection;
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindowBuilder,
};

use crate::{litenote_db_path, now_ms, open_db, TODOS_UPDATED_EVENT};

pub(crate) const LABEL_PREFIX: &str = "note-";
/// 某张纸的「钉进桌面层」状态变了（单张开关、或托盘/快捷键统一解锁）就广播一次
pub(crate) const NOTE_PIN_EVENT: &str = "litenote-note-pin";
/// 一张新纸的初始尺寸（逻辑像素，接近 Win7 便笺的方纸比例）
const DEFAULT_W: f64 = 280.0;
const DEFAULT_H: f64 = 220.0;
const MIN_W: f64 = 180.0;
const MIN_H: f64 = 130.0;
/// 连续钉多张纸时的错位量，叠起来还能看清每张的顶栏
const CASCADE: i32 = 24;

fn label_for(todo_id: &str) -> String {
    format!("{LABEL_PREFIX}{todo_id}")
}

/// 让纸现身。提醒弹窗那套（lib.rs 同一段逻辑）实测稳定，便笺沿用同一条路子：
/// 命令不在主线程跑，探针看到窗口建好、摆到位，但 WS_VISIBLE 一直是 0。
/// SW_SHOWNOACTIVATE=4 还有个好处：弹纸不抢焦点，面板里正在编辑的行不会断。
#[cfg(windows)]
fn reveal_paper(win: &tauri::WebviewWindow, why: &str) {
    match win.hwnd() {
        Ok(hwnd) => unsafe {
            extern "system" {
                fn ShowWindow(hwnd: isize, n_cmd_show: i32) -> i32;
                fn IsWindowVisible(hwnd: isize) -> i32;
            }
            ShowWindow(hwnd.0 as isize, 4);
            crate::diag::log_line(&format!(
                "便笺现身({}) hwnd={:p} visible={}",
                why,
                hwnd.0,
                IsWindowVisible(hwnd.0 as isize) != 0
            ));
        },
        Err(e) => {
            let _ = win.show();
            crate::diag::log_line(&format!("便笺现身({}) 拿不到 hwnd: {e}", why));
        }
    }
}

#[cfg(not(windows))]
fn reveal_paper(win: &tauri::WebviewWindow, why: &str) {
    let _ = win.show();
    crate::diag::log_line(&format!("便笺现身({}) 非 Windows 走 show()", why));
}

/// 库是否已经准备好放便笺：老库没有 desk_pinned 时直接报错，不做静默跳过 ——
/// 前端 initTables 建完列之后这条命令就通了，用户重按一次即可。
fn ensure_ready(conn: &Connection) -> Result<(), String> {
    let mut has_col = false;
    if let Ok(mut stmt) = conn.prepare("PRAGMA table_info(todos)") {
        if let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(1)) {
            has_col = rows.flatten().any(|n| n == "desk_pinned");
        }
    }
    if !has_col {
        return Err("数据库还没准备好，请稍后再试".to_string());
    }
    conn.execute(
        "CREATE TABLE IF NOT EXISTS desk_note_geom (
            todo_id TEXT PRIMARY KEY,
            x INTEGER NOT NULL DEFAULT 0,
            y INTEGER NOT NULL DEFAULT 0,
            width INTEGER NOT NULL DEFAULT 0,
            height INTEGER NOT NULL DEFAULT 0,
            skin TEXT NOT NULL DEFAULT '',
            pin_desktop INTEGER NOT NULL DEFAULT 0
        )",
        [],
    )
    .map_err(|e| format!("建便笺几何表失败: {e}"))?;
    ensure_geom_cols(conn);
    Ok(())
}

/// 老库补 skin / pin_desktop 两列（纸色和钉住都是本机桌面状态，跟几何同一张表，都不进云同步）
fn ensure_geom_cols(conn: &Connection) {
    let mut cols: Vec<String> = Vec::new();
    if let Ok(mut stmt) = conn.prepare("PRAGMA table_info(desk_note_geom)") {
        if let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(1)) {
            cols = rows.flatten().collect();
        }
    }
    if !cols.iter().any(|c| c == "skin") {
        let _ = conn.execute(
            "ALTER TABLE desk_note_geom ADD COLUMN skin TEXT NOT NULL DEFAULT ''",
            [],
        );
    }
    if !cols.iter().any(|c| c == "pin_desktop") {
        let _ = conn.execute(
            "ALTER TABLE desk_note_geom ADD COLUMN pin_desktop INTEGER NOT NULL DEFAULT 0",
            [],
        );
    }
}

fn row_exists(conn: &Connection, todo_id: &str) -> bool {
    conn.query_row(
        // 待办是软删除：漏掉 deleted=0 会把已经删掉的条目又钉回桌面
        "SELECT 1 FROM todos WHERE id = ?1 AND deleted = 0 LIMIT 1",
        [todo_id],
        |_| Ok(true),
    )
    .unwrap_or(false)
}

/// 读已存的纸面几何（物理像素：外框原点 + 外框尺寸）
fn stored_geom(conn: &Connection, todo_id: &str) -> Option<(i32, i32, u32, u32)> {
    let got = conn.query_row(
        "SELECT x, y, width, height FROM desk_note_geom WHERE todo_id = ?1",
        [todo_id],
        |r| {
            Ok((
                r.get::<_, i64>(0)? as i32,
                r.get::<_, i64>(1)? as i32,
                r.get::<_, i64>(2)? as u32,
                r.get::<_, i64>(3)? as u32,
            ))
        },
    );
    match got {
        Ok((x, y, w, h)) if w > 0 && h > 0 => Some((x, y, w, h)),
        _ => None,
    }
}

/// 这张纸之前选的皮肤（没选过就是空串，前端按待办/备忘的档位给默认色）
fn stored_skin(conn: &Connection, todo_id: &str) -> String {
    conn.query_row(
        "SELECT skin FROM desk_note_geom WHERE todo_id = ?1",
        [todo_id],
        |r| r.get::<_, String>(0),
    )
    .unwrap_or_default()
}

/// 这张纸上次是不是钉在桌面层（重启后要按这个把它挂回去）
fn stored_layer_pin(conn: &Connection, todo_id: &str) -> bool {
    conn.query_row(
        "SELECT pin_desktop FROM desk_note_geom WHERE todo_id = ?1",
        [todo_id],
        |r| r.get::<_, i64>(0),
    )
    .unwrap_or(0)
        != 0
}

/// 第一块屏幕的工作区（物理像素）。拿不到就退回 (0,0) 起算。
fn primary_screen(app: &AppHandle) -> (i32, i32, u32, u32) {
    app.available_monitors()
        .ok()
        .and_then(|list| list.into_iter().next())
        .map(|m| {
            let p = m.position();
            let s = m.size();
            (p.x, p.y, s.width, s.height)
        })
        .unwrap_or((0, 0, 1920, 1080))
}

/// 新纸落在哪：从锚点纸（便笺上按 ＋ 的那张）右下移一格，没有锚点就从屏幕左上错开
fn fresh_geom(app: &AppHandle, conn: &Connection, anchor: Option<&str>) -> (i32, i32) {
    let (mx, my, mw, mh) = primary_screen(app);
    let scale = app
        .webview_windows()
        .values()
        .next()
        .map(|w| w.scale_factor().unwrap_or(1.0))
        .unwrap_or(1.0);
    let step = ((CASCADE as f64) * scale).round() as i32;
    let base_x = mx + step * 3;
    let base_y = my + step * 3;

    let (mut x, mut y) = match anchor.and_then(|id| stored_geom(conn, id)) {
        Some((ax, ay, _, _)) => (ax + step, ay + step),
        None => {
            // 叠了几张就错几格，免得新开的一排纸完全重合
            let n = app
                .webview_windows()
                .keys()
                .filter(|l| l.starts_with(LABEL_PREFIX))
                .count() as i32;
            (base_x + step * n, base_y + step * n)
        }
    };

    let w = ((DEFAULT_W * scale).round() as u32).max(1) as i32;
    let h = ((DEFAULT_H * scale).round() as u32).max(1) as i32;
    if x + w > mx + mw as i32 {
        x = base_x;
    }
    if y + h > my + mh as i32 {
        y = base_y;
    }
    (x, y)
}

fn write_geom(conn: &Connection, todo_id: &str, x: i32, y: i32, w: u32, h: u32) {
    let _ = conn.execute(
        "INSERT INTO desk_note_geom (todo_id, x, y, width, height)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(todo_id) DO UPDATE SET x=?2, y=?3, width=?4, height=?5",
        rusqlite::params![todo_id, x, y, w as i64, h as i64],
    );
}

/// 便笺窗口：不置顶（贴在桌面上，别的窗口能盖住它），也不进任务栏。
/// `focus` 只有「用户当场按了图钉」才给：开机自启恢复一堆纸时抢焦点很难看。
fn open_paper(
    app: &AppHandle,
    conn: &Connection,
    todo_id: &str,
    anchor: Option<&str>,
    focus: bool,
) -> Result<(), String> {
    let label = label_for(todo_id);

    if let Some(win) = app.get_webview_window(&label) {
        let _ = win.unminimize();
        reveal_paper(&win, "复用");
        if focus {
            let _ = win.set_focus();
        }
        return Ok(());
    }

    let scale = app
        .get_webview_window("main")
        .and_then(|w| w.scale_factor().ok())
        .unwrap_or(1.0);

    // 先把配色烧在 URL 上：纸色是本地样式，等 JS 读库再刷会白闪一下
    let color: String = conn
        .query_row(
            "SELECT color_id FROM todos WHERE id = ?1 AND deleted = 0",
            [todo_id],
            |r| r.get::<_, String>(0),
        )
        .unwrap_or_else(|_| "none".to_string());

    // 先不可见建好，摆到位再显示：省掉「先出现在屏幕中央再跳到位」的那一下
    let skin = stored_skin(conn, todo_id);
    let pinned_layer = stored_layer_pin(conn, todo_id);
    let url = format!(
        "index.html?window=note&todoId={}&color={}&skin={}&pin={}",
        todo_id,
        color,
        skin,
        pinned_layer as u8
    );
    let built = WebviewWindowBuilder::new(app, &label, WebviewUrl::App(url.into()))
        .title("便笺")
        .inner_size(DEFAULT_W, DEFAULT_H)
        .min_inner_size(MIN_W, MIN_H)
        .resizable(true)
        .decorations(false)
        .shadow(true)
        .always_on_top(false)
        .skip_taskbar(true)
        .maximizable(false)
        .minimizable(false)
        .visible(false)
        .build()
        .map_err(|e| format!("创建便笺窗口失败: {e}"))?;

    let target = match stored_geom(conn, todo_id) {
        Some((x, y, w, h)) => {
            // 存的是外框尺寸，这里只能设内容尺寸：差值当场量，换 DPI 也不会越拉越大
            let delta_w = built
                .outer_size()
                .ok()
                .zip(built.inner_size().ok())
                .map(|(o, i)| o.width.saturating_sub(i.width))
                .unwrap_or(0);
            let delta_h = built
                .outer_size()
                .ok()
                .zip(built.inner_size().ok())
                .map(|(o, i)| o.height.saturating_sub(i.height))
                .unwrap_or(0);
            (
                PhysicalPosition::new(x, y),
                PhysicalSize::new(w.saturating_sub(delta_w).max(80), h.saturating_sub(delta_h).max(80)),
            )
        }
        None => {
            let (x, y) = fresh_geom(app, conn, anchor);
            (
                PhysicalPosition::new(x, y),
                PhysicalSize::new(
                    (DEFAULT_W * scale).round() as u32,
                    (DEFAULT_H * scale).round() as u32,
                ),
            )
        }
    };
    let _ = built.set_size(target.1);
    let _ = built.set_position(target.0);
    reveal_paper(&built, "新建");
    if pinned_layer {
        // 上次是钉在桌面层的（开机恢复走这条）：摆好位置之后再挂上去，挂的换算才按现在的矩形算
        if let Ok(hwnd) = built.hwnd() {
            let got = desk_layer::pin(hwnd.0 as isize);
            crate::diag::log_line(&format!("便笺恢复钉桌面 todo={todo_id} 结果={got}"));
        }
    } else if focus {
        let _ = built.set_focus();
    }

    start_geom_sampler(app);
    Ok(())
}

/// 定时把移动/拉伸过的纸写回表里。只在一格几何真的变了的时候才碰库，
/// 空转期间一条 SQL 都不发；纸没开时就只是睡一会儿。
fn start_geom_sampler(app: &AppHandle) {
    static RUNNING: AtomicBool = AtomicBool::new(false);
    if RUNNING.swap(true, Ordering::SeqCst) {
        return;
    }
    let handle = app.clone();
    std::thread::spawn(move || {
        let mut last: HashMap<String, (i32, i32, u32, u32)> = HashMap::new();
        loop {
            std::thread::sleep(Duration::from_millis(1500));
            let windows = handle.webview_windows();
            let notes: Vec<(String, String)> = windows
                .iter()
                .filter(|(l, _)| l.starts_with(LABEL_PREFIX))
                .map(|(l, _)| (l.clone(), l[LABEL_PREFIX.len()..].to_string()))
                .collect();
            last.retain(|label, _| notes.iter().any(|(l, _)| l == label));
            // 资源管理器重启、或有人按顶层窗口的语义动了它，都会把纸从桌面层摘出去，
            // 而意图还在：逐张核实，掉了就重挂（同主程序那条看门狗的道理）。
            for (label, _) in notes.iter() {
                let Some(win) = handle.get_webview_window(label) else {
                    continue;
                };
                if let Ok(hwnd) = win.hwnd() {
                    let raw = hwnd.0 as isize;
                    if desk_layer::needs_repin(raw) {
                        let got = desk_layer::pin(raw);
                        crate::diag::log_line(&format!("便笺重挂桌面 {label} 结果={got}"));
                    }
                }
            }
            if notes.is_empty() {
                continue;
            }
            let Some(path) = litenote_db_path(&handle) else {
                continue;
            };
            let Ok(conn) = open_db(&path) else { continue };
            for (label, todo_id) in notes {
                let Some(win) = handle.get_webview_window(&label) else {
                    continue;
                };
                let (Ok(pos), Ok(size)) = (win.outer_position(), win.outer_size()) else {
                    continue;
                };
                let cur = (pos.x, pos.y, size.width, size.height);
                if last.get(&label) == Some(&cur) {
                    continue;
                }
                last.insert(label, cur);
                write_geom(&conn, &todo_id, cur.0, cur.1, cur.2, cur.3);
            }
        }
    });
}

fn close_paper(app: &AppHandle, todo_id: &str) {
    let Some(win) = app.get_webview_window(&label_for(todo_id)) else {
        return;
    };
    // 先落一次几何，省得等下一个采样周期（采样线程没起过时这里就是唯一一次写入）
    if let (Ok(pos), Ok(size)) = (win.outer_position(), win.outer_size()) {
        if let Some(path) = litenote_db_path(app) {
            if let Ok(conn) = open_db(&path) {
                if ensure_ready(&conn).is_ok() {
                    write_geom(&conn, todo_id, pos.x, pos.y, size.width, size.height);
                }
            }
        }
    }
    // 取下就是不要这张纸了：钉在桌面层的意图一并清掉，句柄从表里摘走别留死记录
    if let Ok(hwnd) = win.hwnd() {
        desk_layer::unpin(hwnd.0 as isize);
    }
    if let Some(path) = litenote_db_path(app) {
        if let Ok(conn) = open_db(&path) {
            if ensure_ready(&conn).is_ok() {
                let _ = conn.execute(
                    "UPDATE desk_note_geom SET pin_desktop = 0 WHERE todo_id = ?1",
                    [todo_id],
                );
            }
        }
    }
    let _ = win.close();
}

/// 把窗口动作挪出一条短命线程来做。
///
/// 命令是在主线程里跑的，而 `build()` / `close()` 这类窗口调用要等主线程所在
/// 的事件循环腾出手来才办得完 —— 在主线程里等自己，就是死锁。16:27 的 run.log
/// 正是这个样子：点了图钉之后「主线程无响应 3002ms → 13107ms → 23113ms」，
/// 纸没出来，托盘右键、退出全部没反应。提醒弹窗一直在轮询线程里建窗、从没出过
/// 这个问题，便笺照同一条路子走：命令只写库、立刻返回，窗口在那条线程上开。
fn spawn_papers(app: &AppHandle, jobs: Vec<(String, Option<String>, bool)>) {
    if jobs.is_empty() {
        return;
    }
    let Some(path) = litenote_db_path(app) else {
        crate::diag::log_line("便笺建窗跳过：数据库路径未就绪");
        return;
    };
    let handle = app.clone();
    std::thread::spawn(move || {
        let Ok(conn) = open_db(&path) else {
            crate::diag::log_line("便笺建窗失败：打不开数据库");
            return;
        };
        for (todo_id, anchor, focus) in jobs {
            if let Err(e) = open_paper(&handle, &conn, &todo_id, anchor.as_deref(), focus) {
                crate::diag::log_line(&format!("便笺建窗失败 todo={todo_id}: {e}"));
            }
        }
    });
}

/// 关窗同样挪出主线程（见 spawn_papers 的说明）
fn spawn_close(app: &AppHandle, todo_id: String) {
    let handle = app.clone();
    std::thread::spawn(move || close_paper(&handle, &todo_id));
}

/// 本机钉着、而且还没被删掉的条目（按列表顺序）。
/// 待办是软删除：漏掉 deleted=0 会把删掉的条目又摆回桌面。
fn live_pinned_ids(conn: &Connection) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let Ok(mut stmt) = conn.prepare(
        "SELECT id FROM todos WHERE desk_pinned = 1 AND deleted = 0 ORDER BY sort_order",
    ) else {
        return out;
    };
    if let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0)) {
        out = rows.flatten().collect();
    }
    out
}

/// 云同步/恢复重灌 todos 之前先问一句：本机钉着哪几条？
///
/// desk_pinned 是本机的桌面状态，不进云同步（快照里没有这一列），
/// 而重灌是「DELETE FROM todos 再插入」，不先把开关记住的话，纸会被同步抹掉。
pub(crate) fn pinned_ids(conn: &Connection) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let Ok(mut stmt) = conn.prepare("SELECT id FROM todos WHERE desk_pinned = 1") else {
        return out;
    };
    if let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0)) {
        out = rows.flatten().collect();
    }
    out
}

/// 重灌之后把开关贴回去：云端已删/已不存在的条目自然 UPDATE 不到，不会复活；
/// 顺手清掉「条目已经没了」的孤儿几何（取下纸不丢几何，这条要留着，不能按 desk_pinned 清）。
pub(crate) fn restore_pinned(conn: &Connection, ids: &[String]) {
    if ids.is_empty() {
        return;
    }
    for id in ids {
        let _ = conn.execute(
            "UPDATE todos SET desk_pinned = 1 WHERE id = ?1 AND deleted = 0",
            rusqlite::params![id],
        );
    }
    let _ = conn.execute(
        "CREATE TABLE IF NOT EXISTS desk_note_geom (
            todo_id TEXT PRIMARY KEY,
            x INTEGER NOT NULL DEFAULT 0,
            y INTEGER NOT NULL DEFAULT 0,
            width INTEGER NOT NULL DEFAULT 0,
            height INTEGER NOT NULL DEFAULT 0,
            skin TEXT NOT NULL DEFAULT '',
            pin_desktop INTEGER NOT NULL DEFAULT 0
        )",
        [],
    );
    ensure_geom_cols(&conn);
    let _ = conn.execute("DELETE FROM desk_note_geom WHERE todo_id NOT IN (SELECT id FROM todos)", []);
}

fn notify_todos(app: &AppHandle) {    let _ = app.emit(
        TODOS_UPDATED_EVENT,
        serde_json::json!({ "ts": now_ms(), "source": "rust" }),
    );
}

// ──────────────── 命令 ────────────────

/// 把这张纸现在的钉住状态告诉它自己。钉上之后纸面键鼠穿透，顶栏那颗图标要跟着灭，
/// 只能靠这条事件（统一解锁走的也是它）。
fn emit_pin<R: tauri::Runtime>(app: &AppHandle<R>, todo_id: &str, on: bool) {
    let _ = app.emit(
        NOTE_PIN_EVENT,
        serde_json::json!({ "todoId": todo_id, "on": on }),
    );
}

/// 钉一张纸：写 desk_pinned=1，开窗，通知其它窗口重新读库
#[tauri::command]
pub fn pin_desk_note(
    app: AppHandle,
    todo_id: String,
    anchor_id: Option<String>,
) -> Result<(), String> {
    let path = litenote_db_path(&app).ok_or("数据库未就绪")?;
    let conn = open_db(&path)?;
    ensure_ready(&conn)?;
    if !row_exists(&conn, &todo_id) {
        return Err("这条已经不在列表里了".to_string());
    }
    // desk_pinned 是本机的桌面状态，不算内容改动：刻意不碰 update_time，
    // 免得钉一张纸就把整份快照推上云、还把另一台设备的时间戳压过去。
    conn.execute(
        "UPDATE todos SET desk_pinned = 1 WHERE id = ?1",
        rusqlite::params![todo_id],
    )
    .map_err(|e| format!("写入失败: {e}"))?;
    // 命令里只写库 + 通知；开窗挪到另一条线程（见 spawn_papers）
    crate::diag::log_line(&format!("钉便笺 todo={todo_id} 已受理"));
    spawn_papers(&app, vec![(todo_id, anchor_id, true)]);
    notify_todos(&app);
    Ok(())
}

/// 从桌面取下：只关窗，desk_pinned=0，正文一个字都不动
#[tauri::command]
pub fn unpin_desk_note(app: AppHandle, todo_id: String) -> Result<(), String> {
    let path = litenote_db_path(&app).ok_or("数据库未就绪")?;
    let conn = open_db(&path)?;
    ensure_ready(&conn)?;
    conn.execute(
        "UPDATE todos SET desk_pinned = 0 WHERE id = ?1",
        rusqlite::params![todo_id],
    )
    .map_err(|e| format!("写入失败: {e}"))?;
    spawn_close(&app, todo_id);
    notify_todos(&app);
    Ok(())
}

/// 改这张纸的皮肤：只写本机的 desk_note_geom.skin，正文和时间戳一个字都不动。
/// 皮肤不进云同步，另一台设备上的同一张纸还是它自己的颜色。
#[tauri::command]
pub fn set_desk_note_skin(
    app: AppHandle,
    todo_id: String,
    skin: String,
) -> Result<(), String> {
    let path = litenote_db_path(&app).ok_or("数据库未就绪")?;
    let conn = open_db(&path)?;
    ensure_ready(&conn)?;
    conn.execute(
        "INSERT INTO desk_note_geom (todo_id, skin) VALUES (?1, ?2)
         ON CONFLICT(todo_id) DO UPDATE SET skin = ?2",
        rusqlite::params![todo_id, skin],
    )
    .map_err(|e| format!("保存皮肤失败: {e}"))?;
    Ok(())
}

/// 启动后恢复上次钉着的纸（前端在建好表之后调一次）
#[tauri::command]
pub fn restore_desk_notes(app: AppHandle) -> Result<(), String> {
    let Some(path) = litenote_db_path(&app) else {
        return Ok(());
    };
    let conn = open_db(&path)?;
    if ensure_ready(&conn).is_err() {
        return Ok(());
    }
    let jobs: Vec<(String, Option<String>, bool)> = live_pinned_ids(&conn)
        .into_iter()
        .filter(|id| app.get_webview_window(&label_for(id)).is_none())
        .map(|id| (id, None, false))
        .collect();
    spawn_papers(&app, jobs);
    Ok(())
}

/// 托盘「解锁所有便笺」／快捷键：把钉在桌面层的纸全部摘回普通窗口。
/// `desk_pinned` 一个字不动（纸还在桌面上），只是恢复可点、可拖、能写字；
/// 主面板那套钉桌面不在这条路上，它钉着也不受影响。
///
/// 实现泛型过 Runtime：快捷键那边回调拿到的是 `AppHandle<R>`，托盘和命令拿到的是具体的
/// `AppHandle`，两条都要能走同一个函数。
pub(crate) fn unlock_all<R: tauri::Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    let Some(path) = litenote_db_path(app) else {
        return Ok(());
    };
    let conn = open_db(&path)?;
    ensure_ready(&conn)?;
    let _ = conn.execute("UPDATE desk_note_geom SET pin_desktop = 0", []);
    // 摘父窗口、撤穿透位都是重活，照旧挪出主线程（见 spawn_papers 的说明）
    let handle = app.clone();
    std::thread::spawn(move || {
        let mut n = 0;
        for (label, win) in handle.webview_windows() {
            if !label.starts_with(LABEL_PREFIX) {
                continue;
            }
            if let Ok(hwnd) = win.hwnd() {
                let raw = hwnd.0 as isize;
                if desk_layer::wants_pin(raw) {
                    desk_layer::unpin(raw);
                    n += 1;
                    emit_pin(&handle, &label[LABEL_PREFIX.len()..], false);
                }
            }
        }
        crate::diag::log_line(&format!("便笺解锁：摘回 {n} 张"));
    });
    Ok(())
}

#[tauri::command]
pub fn unlock_all_desk_notes(app: AppHandle) -> Result<(), String> {
    unlock_all(&app)
}

/// 单张纸的「钉进桌面层」：状态记在 desk_note_geom.pin_desktop（本机，不进云同步），
/// 真正的挂/摘在那条短命线程上做。钉上之后这张纸键鼠穿透，所以纸上没有「解锁」这条路，
/// 统一交给托盘那一条和快捷键。
#[tauri::command]
pub fn set_desk_note_pin(app: AppHandle, todo_id: String, on: bool) -> Result<(), String> {
    let Some(path) = litenote_db_path(&app) else {
        return Err("数据库未就绪".to_string());
    };
    let conn = open_db(&path)?;
    ensure_ready(&conn)?;
    let _ = conn.execute(
        "INSERT INTO desk_note_geom (todo_id, pin_desktop) VALUES (?1, ?2)
         ON CONFLICT(todo_id) DO UPDATE SET pin_desktop = ?2",
        rusqlite::params![todo_id, on as i64],
    )
    .map_err(|e| format!("保存钉住状态失败: {e}"))?;
    let label = label_for(&todo_id);
    let Some(win) = app.get_webview_window(&label) else {
        crate::diag::log_line(&format!("便笺钉桌面 todo={todo_id} on={on} 找不到这张纸的窗口"));
        return Ok(());
    };
    let Ok(hwnd) = win.hwnd() else {
        crate::diag::log_line(&format!("便笺钉桌面 todo={todo_id} on={on} 拿不到窗口句柄"));
        return Ok(());
    };
    let raw = hwnd.0 as isize;
    let handle = app.clone();
    std::thread::spawn(move || {
        let got = if on { desk_layer::pin(raw) } else { desk_layer::unpin(raw); true };
        crate::diag::log_line(&format!(
            "便笺钉桌面 todo={todo_id} on={on} 结果={got}"
        ));
        emit_pin(&handle, &todo_id, if on { got } else { false });
    });
    Ok(())
}

/// 便笺自己的「钉进桌面层」。
///
/// Windows 那几步和主程序的 `desktop_pin` 是同一套做法（先打键鼠穿透位 →
/// `SetParent` 到 Progman/WorkerW → 位置按父窗口原点换算 → 抬到桌面层最上面），
/// 但**记账完全分开**：状态按窗口句柄存下面这张表，主面板钉没钉、哪张纸钉了哪张没钉
/// 互不影响，谁也不会把对方的记录抹掉。穿透位要在 `SetParent` 之前打，挂上之后
/// 输入队列并到桌面线程就改不动了（主程序实测）。
#[cfg(windows)]
mod desk_layer {
    use std::collections::HashMap;
    use std::sync::Mutex;
    use windows_sys::Win32::Foundation::{HWND, RECT};
    use windows_sys::Win32::Graphics::Gdi::InvalidateRgn;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumChildWindows, EnumWindows, FindWindowW, GetAncestor, GetClassNameW, GetWindowLongW,
        GetWindowRect, SetParent, SetWindowLongW, SetWindowPos, GA_PARENT, GWL_EXSTYLE,
        SWP_NOACTIVATE, SWP_NOSIZE, SWP_NOMOVE, SWP_NOZORDER,
    };

    /// hwnd -> (父窗口句柄, 父窗口原点 x, y)。表里有这条＝意图是钉住。
    static REC: std::sync::LazyLock<Mutex<HashMap<isize, (isize, i32, i32)>>> =
        std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));

    fn class_of(h: HWND) -> String {
        let mut buf = [0u16; 256];
        let n = unsafe { GetClassNameW(h, buf.as_mut_ptr(), buf.len() as i32) };
        if n <= 0 {
            return String::new();
        }
        String::from_utf16_lossy(&buf[..n as usize])
    }

    unsafe extern "system" fn scan_defview(child: HWND, l: isize) -> i32 {
        let out = &mut *(l as *mut bool);
        if *out {
            return 1;
        }
        if class_of(child) == "SHELLDLL_DefView" {
            *out = true;
        }
        1
    }

    fn hosts_defview(h: HWND) -> bool {
        let mut found = false;
        unsafe {
            EnumChildWindows(h, Some(scan_defview), &mut found as *mut bool as isize);
        }
        found
    }

    unsafe extern "system" fn scan_workerw(h: HWND, l: isize) -> i32 {
        let out = &mut *(l as *mut isize);
        if *out != 0 {
            return 1;
        }
        if class_of(h) == "WorkerW" && hosts_defview(h) {
            *out = h as isize;
        }
        1
    }

    /// 壁纸由哪个窗口在画：只认 WorkerW / Progman 这两个类名（同主程序那条理由）
    fn wallpaper_window() -> Option<HWND> {
        let mut hit: isize = 0;
        unsafe {
            EnumWindows(Some(scan_workerw), &mut hit as *mut isize as isize);
            if hit != 0 {
                return Some(hit as HWND);
            }
            let name: Vec<u16> = "Progman".encode_utf16().chain(std::iter::once(0)).collect();
            let p = FindWindowW(name.as_ptr(), std::ptr::null());
            if p.is_null() {
                None
            } else {
                Some(p)
            }
        }
    }

    /// 键鼠穿透：WS_EX_TRANSPARENT | WS_EX_LAYERED
    fn set_passthrough_bits(hwnd: HWND, on: bool) {
        const MASK: i32 = 0x0000_0020 | 0x0008_0000;
        unsafe {
            let ex = GetWindowLongW(hwnd, GWL_EXSTYLE);
            let next = if on { ex | MASK } else { ex & !MASK };
            if next == ex {
                return;
            }
            SetWindowLongW(hwnd, GWL_EXSTYLE, next);
            // 不碰 FRAMECHANGED：重算非客户区会把顶部白条露出来（主程序老 bug 同一条）
            SetWindowPos(
                hwnd,
                std::ptr::null_mut(),
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
            );
        }
    }

    /// 挂/摘父窗口、改穿透位、换算坐标连着做是四次重合成事件，中间把重绘挂起来
    unsafe fn freeze_redraw(hwnd: HWND, allow: bool) {
        use windows_sys::Win32::UI::WindowsAndMessaging::SendMessageW;
        const WM_SETREDRAW: u32 = 0x000B;
        SendMessageW(hwnd, WM_SETREDRAW, allow as usize, 0);
    }

    /// 意图：这张纸要求钉在桌面层
    pub fn wants_pin(h: isize) -> bool {
        REC.lock().map(|g| g.contains_key(&h)).unwrap_or(false)
    }

    /// 事实：现在真的挂在桌面层吗（只要有人按顶层窗口的语义动它就会被摘出去，
    /// 而表里的记录还在，所以两边都要查）
    pub fn is_pinned(h: isize) -> bool {
        let parent = REC.lock().ok().and_then(|g| g.get(&h).map(|r| r.0));
        match parent {
            Some(p) if p != 0 => unsafe { GetAncestor(h as HWND, GA_PARENT) as isize == p },
            _ => false,
        }
    }

    pub fn needs_repin(h: isize) -> bool {
        wants_pin(h) && !is_pinned(h)
    }

    pub fn pin(h: isize) -> bool {
        let hwnd = h as HWND;
        if is_pinned(h) {
            return true;
        }
        let Some(parent) = wallpaper_window() else {
            return false;
        };
        unsafe {
            let mut rect = RECT { left: 0, top: 0, right: 0, bottom: 0 };
            if GetWindowRect(hwnd, &mut rect) != 1 {
                return false;
            }
            let mut prect = RECT { left: 0, top: 0, right: 0, bottom: 0 };
            if GetWindowRect(parent, &mut prect) != 1 {
                return false;
            }
            let (ox, oy) = (prect.left, prect.top);
            freeze_redraw(hwnd, false);
            set_passthrough_bits(hwnd, true);
            SetParent(hwnd, parent);
            if GetAncestor(hwnd, GA_PARENT) as isize != parent as isize {
                // 没挂上就还是顶层窗口，这时还改得回来 —— 别留一张点不动的纸
                set_passthrough_bits(hwnd, false);
                freeze_redraw(hwnd, true);
                InvalidateRgn(hwnd, std::ptr::null_mut(), 0);
                return false;
            }
            if let Ok(mut g) = REC.lock() {
                g.insert(h, (parent as isize, ox, oy));
            }
            // 位置搬进子窗口坐标系，别让它跳一下；z-order 抬到桌面层最上面
            SetWindowPos(
                hwnd,
                std::ptr::null_mut(),
                rect.left - ox,
                rect.top - oy,
                0,
                0,
                SWP_NOSIZE | SWP_NOACTIVATE,
            );
            freeze_redraw(hwnd, true);
            InvalidateRgn(hwnd, std::ptr::null_mut(), 0);
            true
        }
    }

    pub fn unpin(h: isize) {
        let rec = REC.lock().ok().and_then(|mut g| g.remove(&h));
        if rec.is_none() {
            return;
        }
        let hwnd = h as HWND;
        unsafe {
            let mut rect = RECT { left: 0, top: 0, right: 0, bottom: 0 };
            let ok = GetWindowRect(hwnd, &mut rect) == 1;
            freeze_redraw(hwnd, false);
            SetParent(hwnd, std::ptr::null_mut());
            // 回到顶层才改得动扩展样式：撤掉穿透，纸重新可点可打字
            set_passthrough_bits(hwnd, false);
            if ok {
                SetWindowPos(
                    hwnd,
                    std::ptr::null_mut(),
                    rect.left,
                    rect.top,
                    0,
                    0,
                    SWP_NOSIZE | SWP_NOACTIVATE,
                );
            }
            freeze_redraw(hwnd, true);
            InvalidateRgn(hwnd, std::ptr::null_mut(), 0);
        }
    }
}

#[cfg(not(windows))]
mod desk_layer {
    pub fn wants_pin(_h: isize) -> bool {
        false
    }
    #[allow(dead_code)]
    pub fn is_pinned(_h: isize) -> bool {
        false
    }
    pub fn needs_repin(_h: isize) -> bool {
        false
    }
    pub fn pin(_h: isize) -> bool {
        false
    }
    pub fn unpin(_h: isize) {}
}
