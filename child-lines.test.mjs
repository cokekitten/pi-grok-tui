import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Container, ScrollView, Spacer, Text } from "@earendil-works/pi-tui";
import {
  AssistantMessageComponent,
  CustomMessageComponent,
  ToolExecutionComponent,
  UserMessageComponent,
  getMarkdownTheme,
  initTheme,
} from "@earendil-works/pi-coding-agent";
import {
  createChildLinesAdapter,
  getChildLinesFormat,
} from "./extensions/child-lines.ts";
import { installClickFoldPatch, resetFoldHandlers } from "./extensions/click-fold.ts";
import { installCustomMessageCollapsePatch } from "./extensions/custom-message-collapse.ts";
import { clearFoldRegistry } from "./extensions/fold-body.ts";
import { installParentStamp } from "./extensions/parent-stamp.ts";
import { getState, resetClickFoldSession } from "./extensions/state.ts";
import { installThinkingPatch } from "./extensions/thinking-patch.ts";
import { installToolCollapsePatch } from "./extensions/tool-collapse.ts";
import { installUserMessageStylePatch } from "./extensions/user-message-style.ts";
import { installWorkRollupPatch } from "./extensions/work-rollup.ts";

initTheme("dark", false);

beforeEach(() => {
  resetFoldHandlers();
  resetClickFoldSession();
  clearFoldRegistry();
  const state = getState();
  state.tuiMode = "fullscreen";
  state.clickFoldReady = true;
  state.hoveredFoldId = undefined;
});

describe("child-lines host format adapter", () => {
  it("returns undefined for Pi < 1.6 hosts without a childLines field", () => {
    const adapter = createChildLinesAdapter(() => ({
      render: () => [],
    }));
    assert.equal(adapter.getFormat(), "none");
    assert.equal(adapter.build(80, [], [], []), undefined);
  });

  it("builds plain { width, children, parts, lines } for Pi 1.6–1.10 hosts", () => {
    const adapter = createChildLinesAdapter(() => ({
      childLines: undefined,
      render(width) {
        this.childLines = { width, children: [], parts: [], lines: [] };
        return [];
      },
    }));
    assert.equal(adapter.getFormat(), "parts");
    const c = {};
    const part = ["hello"];
    const built = adapter.build(80, [c], [part], part);
    assert.deepEqual(built, {
      width: 80,
      children: [c],
      parts: [part],
      lines: part,
    });
  });

  it("uses O(1) Object.create(proto) for Pi 1.11+ ChildLines without re-running constructor loop", () => {
    let ctorCalls = 0;
    class FakeChildLines {
      width;
      children;
      entries;
      height;
      joined;
      constructor(width, children, entries) {
        ctorCalls++;
        this.width = width;
        this.children = children;
        this.entries = entries;
        let h = 0;
        for (const e of entries) h += e.lines.length;
        this.height = h;
      }
      joinLines() {
        return this.joined ?? this.entries.flatMap((e) => e.lines);
      }
      anchorAt(row) {
        return row < this.height ? { index: 0, row } : undefined;
      }
      rowOf(anchor) {
        return anchor ? anchor.row : undefined;
      }
    }

    const adapter = createChildLinesAdapter(() => ({
      childLines: undefined,
      render(width) {
        this.childLines = new FakeChildLines(width, [], []);
        return [];
      },
    }));

    assert.equal(adapter.getFormat(), "entries");
    assert.equal(ctorCalls, 1, "only the single probe should run the constructor");

    const c1 = {};
    const c2 = {};
    const p1 = [""];
    const p2 = ["a", "b"];
    const joined = ["", "a", "b"];
    const prebuiltEntries = [
      { kind: "lines", lines: p1 },
      { kind: "lines", lines: p2 },
    ];
    const built = adapter.buildFromEntries(100, [c1, c2], [p1, p2], prebuiltEntries, joined);

    assert.equal(ctorCalls, 1, "fast path must stay O(1) without calling constructor per frame");
    assert.ok(built instanceof FakeChildLines);
    assert.equal(built.width, 100);
    assert.deepEqual(built.children, [c1, c2]);
    assert.equal(built.entries, prebuiltEntries);
    assert.equal(built.height, 3);
    assert.equal(built.joined, joined);
    assert.equal(built.joinLines(), joined);
  });

  it("falls back to constructor if a future ChildLines uses #private fields", () => {
    class PrivateChildLines {
      #brand = true;
      width;
      children;
      entries;
      height;
      joined;
      constructor(width, children, entries) {
        this.width = width;
        this.children = children;
        this.entries = entries;
        this.height = entries.reduce((sum, e) => sum + e.lines.length, 0);
      }
      joinLines() {
        if (!this.#brand) throw new TypeError("brand check");
        return this.joined ?? [];
      }
    }

    const adapter = createChildLinesAdapter(() => ({
      childLines: undefined,
      render(width) {
        this.childLines = new PrivateChildLines(width, [], []);
        return [];
      },
    }));

    assert.equal(adapter.getFormat(), "entries");
    const c = {};
    const lines = ["row"];
    const built = adapter.build(80, [c], [lines], lines);
    assert.ok(built instanceof PrivateChildLines);
    assert.equal(built.height, 1);
    assert.equal(built.joinLines(), lines);
  });

  it("returns undefined instead of crashing on unknown future childLines shapes", () => {
    const adapter = createChildLinesAdapter(() => ({
      childLines: undefined,
      render(width) {
        this.childLines = { width, blocks: [] };
        return [];
      },
    }));
    assert.equal(adapter.getFormat(), "unknown");
    assert.equal(adapter.build(80, [], [], []), undefined);
  });
});

describe("Pi 1.11+ ChildLines compatibility across all patched containers", () => {
  it("keeps CustomMessageComponent.handleMouse and post-uninstall native render valid", async () => {
    const nativeContainerRender = Container.prototype.render;
    const cleanups = [
      installParentStamp(),
      await installCustomMessageCollapsePatch(),
    ];
    try {
      const comp = new CustomMessageComponent(
        {
          role: "custom",
          customType: "intercom_message",
          content: "From worker: status ok",
          display: true,
          timestamp: 1_760_000_000_000,
        },
        undefined,
        getMarkdownTheme(),
        1,
        [],
      );

      const lines = comp.render(100);
      assert.ok(lines.length >= 1);
      assert.ok(comp.childLines, "CustomMessageComponent must populate host-compatible childLines");

      // Mouse dispatch on the host's native Container.handleMouse must not throw or re-render.
      const main = comp.children[1];
      const origMainRender = main.render;
      let mainRenders = 0;
      main.render = function (w) {
        mainRenders++;
        return origMainRender.call(this, w);
      };
      try {
        comp.handleMouse({
          type: "move",
          x: 2,
          y: 0,
          screenX: 2,
          screenY: 0,
          width: 100,
          height: lines.length,
        });
        assert.equal(mainRenders, 0, "handleMouse must reuse childLines without re-rendering");
      } finally {
        main.render = origMainRender;
      }

      // Simulating /reload fallback to native Container.prototype.render must succeed
      // even when renderChildLines reuses our cached childLines object.
      const nativeLines = nativeContainerRender.call(comp, 100);
      assert.deepEqual(nativeLines, lines);
    } finally {
      cleanups.reverse().forEach((fn) => fn());
    }
  });

  it("keeps empty AssistantMessageComponent childLines valid for handleMouse and native render", async () => {
    const nativeContainerRender = Container.prototype.render;
    const cleanups = [
      installParentStamp(),
      await installThinkingPatch(),
    ];
    try {
      const amc = new AssistantMessageComponent(
        undefined,
        false,
        getMarkdownTheme(),
        "Thinking...",
        1,
        [],
      );
      amc.updateContent(
        { role: "assistant", timestamp: 1_760_000_000_100, stopReason: "stop", content: [] },
        false,
      );

      const emptyLines = amc.render(80);
      assert.deepEqual(emptyLines, []);
      assert.ok(amc.childLines);
      assert.ok(amc.contentContainer.childLines);

      // Native Container.handleMouse on both outer and inner empty containers must not throw.
      assert.equal(
        amc.handleMouse({
          type: "move",
          x: 0,
          y: 0,
          screenX: 0,
          screenY: 0,
          width: 80,
          height: 1,
        }),
        undefined,
      );
      assert.equal(
        amc.contentContainer.handleMouse({
          type: "move",
          x: 0,
          y: 0,
          screenX: 0,
          screenY: 0,
          width: 80,
          height: 1,
        }),
        undefined,
      );

      // Native Container.prototype.render reuse (e.g. after /reload) must not throw.
      assert.deepEqual(nativeContainerRender.call(amc.contentContainer, 80), []);
      assert.deepEqual(nativeContainerRender.call(amc, 80), []);

      // Transitioning from empty to non-empty content still renders cleanly.
      amc.updateContent(
        {
          role: "assistant",
          timestamp: 1_760_000_000_100,
          stopReason: "stop",
          content: [{ type: "text", text: "Recovered prose" }],
        },
        false,
      );
      assert.match(amc.render(80).join("\n"), /Recovered prose/);
    } finally {
      cleanups.reverse().forEach((fn) => fn());
    }
  });

  it("keeps chatContainer childLines valid for native handleMouse, /reload render, and ScrollView resize anchoring", async () => {
    const nativeContainerRender = Container.prototype.render;
    const nativeContainerHandleMouse = Container.prototype.handleMouse;
    const cleanups = [
      installClickFoldPatch(),
      installParentStamp(),
      await installThinkingPatch(),
      await installToolCollapsePatch(),
      await installCustomMessageCollapsePatch(),
      await installUserMessageStylePatch(),
      await installWorkRollupPatch(),
    ];
    try {
      const mdTheme = getMarkdownTheme();
      const uiStub = { requestRender() {} };
      const chat = new Container();
      let lastCustom;
      let lastProse;

      for (let t = 0; t < 25; t++) {
        const base = 1_760_020_000_000 + t * 10_000;
        chat.addChild(new Spacer(1));
        chat.addChild(new UserMessageComponent("Prompt " + t, mdTheme, 1, []));
        const a1 = new AssistantMessageComponent(undefined, false, mdTheme, "Thinking...", 1, []);
        a1.updateContent(
          {
            role: "assistant",
            timestamp: base + 100,
            stopReason: "toolUse",
            content: [
              { type: "thinking", thinking: "Step " + t },
              { type: "toolCall", id: "r-" + t, name: "read", arguments: { path: "a.ts" } },
            ],
          },
          false,
        );
        chat.addChild(a1);
        const r1 = new ToolExecutionComponent("read", "r-" + t, { path: "a.ts" }, {}, undefined, uiStub, "/proj");
        r1.setArgsComplete();
        r1.updateResult({ content: [{ type: "text", text: "ok" }], timestamp: base + 200 }, false);
        chat.addChild(r1);
        const prose = new AssistantMessageComponent(undefined, false, mdTheme, "Thinking...", 1, []);
        prose.updateContent(
          {
            role: "assistant",
            timestamp: base + 500,
            stopReason: "stop",
            content: [
              {
                type: "text",
                text: `Turn ${t} answer with enough content to rewrap across multiple terminal widths cleanly.`,
              },
            ],
          },
          false,
        );
        chat.addChild(prose);
        lastProse = prose;
      }

      lastCustom = new CustomMessageComponent(
        {
          role: "custom",
          customType: "intercom_message",
          content: "From peer: ping",
          display: true,
          timestamp: 1_761_000_000_000,
        },
        undefined,
        mdTheme,
        1,
        [],
      );
      chat.addChild(lastCustom);

      const tail = new AssistantMessageComponent(undefined, false, mdTheme, "Thinking...", 1, []);
      tail.updateContent(
        { role: "assistant", timestamp: 1_761_000_100_000, stopReason: "stop", content: [{ type: "text", text: "Live 0" }] },
        true,
      );
      chat.addChild(tail);

      const lines1 = chat.render(120);
      // Tail streaming growth updates childLines incrementally
      tail.updateContent(
        { role: "assistant", timestamp: 1_761_000_100_000, stopReason: "stop", content: [{ type: "text", text: "Live 0\nLive 1" }] },
        true,
      );
      const lines2 = chat.render(120);
      assert.ok(lines2.length > lines1.length);

      // 1. Native Container.prototype.handleMouse (fallback path) must work on chat.childLines
      //    and route all the way into CustomMessageComponent without throwing or painting folded children.
      const hiddenChild = chat.children[2];
      const origHiddenRender = hiddenChild.render;
      let hiddenPaints = 0;
      hiddenChild.render = function (w) {
        hiddenPaints++;
        return origHiddenRender.call(this, w);
      };
      const cmRow = lines2.findIndex((l) => l.includes("intercom"));
      assert.ok(cmRow >= 0);
      try {
        nativeContainerHandleMouse.call(chat, {
          type: "move",
          x: 4,
          y: cmRow,
          screenX: 4,
          screenY: cmRow,
          width: 120,
          height: lines2.length,
        });
        assert.equal(hiddenPaints, 0, "native handleMouse fallback must not paint folded history");
      } finally {
        hiddenChild.render = origHiddenRender;
      }

      // 2. Work-rollup fast-path handleMouse into CustomMessageComponent (the exact crash stack) must not throw.
      chat.handleMouse({
        type: "move",
        x: 4,
        y: cmRow,
        screenX: 4,
        screenY: cmRow,
        width: 120,
        height: lines2.length,
      });

      // 3. ScrollView resize anchoring on Pi 1.11+ must keep the target turn anchored across width changes.
      if (getChildLinesFormat() === "entries") {
        assert.equal(typeof chat.childLines.anchorAt, "function");
        assert.equal(typeof chat.childLines.rowOf, "function");
        assert.equal(chat.childLines.height, lines2.length);

        const sv = new ScrollView(chat, { primary: true, follow: "end", scrollbar: "always" });
        const wide = sv.render(120);
        sv.updateLayout(wide.length, 15);
        const turn12Row = wide.findIndex((l) => l.includes("Turn 12 answer"));
        assert.ok(turn12Row >= 0);
        sv.scrollTo(turn12Row);
        // Simulate the render frame after scrolling off the bottom (sets ScrollView.contentLines)
        sv.updateLayout(wide.length, 15);

        const narrow = sv.render(50);
        sv.updateLayout(narrow.length, 15);
        assert.match(narrow[sv.scrollTop], /Turn 12 answer/);

        const wideAgain = sv.render(120);
        sv.updateLayout(wideAgain.length, 15);
        assert.equal(sv.scrollTop, turn12Row);
      }

      // 4. After uninstalling work-rollup, native Container.prototype.render must succeed cleanly.
      const undoRollup = cleanups.pop();
      undoRollup();
      const postUninstall = nativeContainerRender.call(chat, 120);
      assert.ok(postUninstall.length > 0);
      assert.ok(lastProse);
    } finally {
      cleanups.reverse().forEach((fn) => fn());
    }
  });
});
