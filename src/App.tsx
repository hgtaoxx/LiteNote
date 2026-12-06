import { useEffect } from "react";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { WidgetShell } from "@/components/widget/WidgetShell";
import { ReminderWindow } from "@/components/window/ReminderWindow";
import { DeskNoteWindow } from "@/components/window/DeskNoteWindow";
import { useAppInit } from "@/hooks/useAppInit";
import { startReminderPoll } from "@/lib/reminderPoll";
import { useSettingsStore } from "@/stores/settingsStore";

function App() {
  const params = new URLSearchParams(window.location.search);
  // 便笺窗口（?window=note&todoId=）：一条一张纸、各自独立，不挂载主应用
  if (params.get("window") === "note") {
    return (
      <ErrorBoundary>
        <DeskNoteWindow todoId={params.get("todoId") ?? ""} />
      </ErrorBoundary>
    );
  }

  // 提醒弹窗窗口（?window=reminder）不挂载主应用，主题等不用关心
  if (params.get("window") === "reminder") {
    return (
      <ErrorBoundary>
        <ReminderWindow />
      </ErrorBoundary>
    );
  }

  return <MainApp />;
}

function MainApp() {
  useAppInit(true);

  const initialized = useSettingsStore((s) => s.initialized);
  const autoStart = useSettingsStore((s) => s.autoStart);
  const theme = useSettingsStore((s) => s.theme);

  // 绑定 data-theme 到 html 根节点
  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);

  useEffect(() => {
    if (!initialized) return;
    import("@tauri-apps/plugin-autostart")
      .then(({ enable, disable }) => (autoStart ? enable() : disable()))
      .catch((e) => console.error("[LiteNote] 应用自启设置失败:", e));
  }, [initialized, autoStart]);

  useEffect(() => {
    if (initialized) {
      startReminderPoll();
    }
  }, [initialized]);

  /*
    桌面便笺：等数据库建好（desk_pinned 这一列是前端 initTables 补的）之后，
    把上次钉着的纸重新摆回桌面。放在这里而不是 Rust 的 setup 里，
    是因为启动时 Rust 比前端建表更早跑，那时读不到这一列。
  */
  useEffect(() => {
    if (!initialized) return;
    import("@tauri-apps/api/core")
      .then(({ invoke }) => invoke("restore_desk_notes"))
      .then(() => console.log("[LiteNote] 桌面便笺已恢复"))
      .catch((e) => console.error("[LiteNote] 桌面便笺恢复失败:", e));
  }, [initialized]);

  return (
    <ErrorBoundary>
      <WidgetShell />
    </ErrorBoundary>
  );
}

export default App;
