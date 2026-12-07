// A part of a screen the screen works without (a menu loaded on demand, say): if it throws, rendering or loading its
// code (a stale deploy's missing chunk, offline), the screen shows `fallback` in its place instead of failing whole.
import { Component, type ReactNode } from "react";

export class Optional extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }
  override componentDidCatch(error: unknown): void {
    console.error("an optional part of the screen failed; showing its fallback", error);
  }
  override render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}
