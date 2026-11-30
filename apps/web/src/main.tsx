import { Component, StrictMode, type ErrorInfo, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import "./styles.css";
import "./study.css";

class ErrorBoundary extends Component<{ children: ReactNode }, { error: string }> {
  override state = { error: "" };
  static getDerivedStateFromError(error: Error): { error: string } { return { error: error.message }; }
  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("UI error", error.name, info.componentStack);
    void window.mitangDesktop?.diagnostic("ui_error", { errorType: error.name, componentStack: info.componentStack?.slice(0, 2000) }).catch(() => undefined);
  }
  override render(): ReactNode {
    if (this.state.error) return <main className="center-state"><h1>谜汤遇到问题</h1><p>本地存档未被删除。请重新打开程序；若问题持续，请在设置中检查存档。</p><pre>{this.state.error}</pre><button className="primary" onClick={() => location.reload()}>重新加载</button></main>;
    return this.props.children;
  }
}

createRoot(document.getElementById("root")!).render(<StrictMode><ErrorBoundary><App /></ErrorBoundary></StrictMode>);
