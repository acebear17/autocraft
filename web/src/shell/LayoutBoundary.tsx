import { Component, type ReactNode } from "react";
import type { PanelGroupStorage } from "react-resizable-panels";

// Failures the panel library raises when a saved or in-flight layout disagrees with the panels it holds.
const LAYOUT_ERROR = /layout not found|invalid \d+ panel layout|panel constraints|constraints found|panel size not found|panel data not found|invalid layout/i;

type Props = { autoSaveId: string; storage: PanelGroupStorage; children: (key: number) => ReactNode };
type State = { key: number; error: Error | null };

/**
 * Wraps a resizable PanelGroup so a layout problem cannot take the page down: the saved layout is dropped
 * and the group remounts with its default sizes, once per failure. Any other error propagates unchanged.
 */
export class LayoutBoundary extends Component<Props, State> {
  state: State = { key: 0, error: null };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error };
  }

  componentDidCatch(error: Error) {
    if (!LAYOUT_ERROR.test(error.message) || this.state.key >= 2) return;
    console.warn("Panel layout reset after a layout error:", error.message);
    try {
      this.props.storage.setItem(`react-resizable-panels:${this.props.autoSaveId}`, "{}");
    } catch {
      /* storage blocked: the default layout applies anyway */
    }
    this.setState((s) => ({ key: s.key + 1, error: null }));
  }

  render() {
    const { error, key } = this.state;
    if (error && (!LAYOUT_ERROR.test(error.message) || key >= 2)) throw error;
    if (error) return null;
    return this.props.children(key);
  }
}
