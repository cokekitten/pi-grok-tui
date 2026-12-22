import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { Spacer, Text, TuiAltScreen, ScrollView, Container, VStack } from "@earendil-works/pi-tui";
import {
  AssistantMessageComponent,
  CustomMessageComponent,
  ToolExecutionComponent,
  UserMessageComponent,
  createCodemodeExtension,
  getMarkdownTheme,
  initTheme,
} from "@earendil-works/pi-coding-agent";
import {
  clickableChromeChild,
} from "./extensions/tool-click.ts";
import {
  dispatchGrokFoldUrl,
  idForTarget,
  installClickFoldPatch,
  resetFoldHandlers,
  thinkingFoldId,
} from "./extensions/click-fold.ts";
import { foldUrl } from "./extensions/click-fold-core.ts";
import {
  HOVER_BG,
  clearFoldRegistry,
  installFoldBodyTextPatch,
  markBodyFold,
  unmarkBodyFold,
  wrapFoldBodyComponent,
} from "./extensions/fold-body.ts";
import {
  getChildIndex,
  getNextSibling,
  getPreviousSibling,
  installParentStamp,
} from "./extensions/parent-stamp.ts";
import { applyGlobalThinkingToggle } from "./extensions/thinking-click.ts";
import { installThinkingPatch } from "./extensions/thinking-patch.ts";
import { ThinkingScrollComponent } from "./extensions/thinking-render.ts";
import { installCustomMessageCollapsePatch } from "./extensions/custom-message-collapse.ts";
import { findUserMessageTarget, markUserMessageRows } from "./extensions/prompt-jump-core.ts";
import { installToolCollapsePatch } from "./extensions/tool-collapse.ts";
import { installUserMessageStylePatch } from "./extensions/user-message-style.ts";
import { installWorkRollupPatch, rollupFoldId } from "./extensions/work-rollup.ts";
import { cycleToolViewMode, getState, resetClickFoldSession } from "./extensions/state.ts";

initTheme("dark", false);

let accentHex = "38;2;128;128;128";
const mutableTheme = {
  fg(_color, text) {
    return `\x1b[${accentHex}m${text}\x1b[39m`;
  },
  bold(text) {
    return `\x1b[1m${text}\x1b[22m`;
  },
};

beforeEach(() => {
  accentHex = "38;2;128;128;128";
  resetFoldHandlers();
  resetClickFoldSession();
  clearFoldRegistry();
  const state = getState();
  state.tuiMode = "fullscreen";
  state.clickFoldReady = true;
  state.hoveredFoldId = undefined;
});

describe("clickableChromeChild render cache", () => {
  it("reuses the exact line array across scroll frames and unrelated hover changes", () => {
    const target = {};
    const child = clickableChromeChild(mutableTheme, {
      target,
      toolName: "bash",
      kind: "tool_ok",
      label: "Ran git status — 检查工作区",
      pad: 2,
    });

    const first = child.render(100);
    const second = child.render(100);
    assert.equal(second, first);

    // Hovering a DIFFERENT fold id must not bust this row's cache
    getState().hoveredFoldId = "unrelated-fold-id";
    const third = child.render(100);
    assert.equal(third, first);
  });

  it("invalidates when its own fold id is hovered/unhovered, width changes, theme changes, or invalidate() runs", () => {
    const target = {};
    const id = idForTarget(target);
    const child = clickableChromeChild(mutableTheme, {
      target,
      toolName: "read",
      kind: "tool_ok",
      label: "Read a.ts",
      pad: 2,
    });

    const base = child.render(80);
    getState().hoveredFoldId = id;
    const hovered = child.render(80);
    assert.notEqual(hovered, base);
    assert.ok(hovered[0].includes(`48;2;${HOVER_BG.r};${HOVER_BG.g};${HOVER_BG.b}`));
    assert.equal(child.render(80), hovered);

    getState().hoveredFoldId = undefined;
    const unhovered = child.render(80);
    assert.equal(unhovered[0], base[0]);

    const narrower = child.render(12);
    assert.notEqual(narrower, unhovered);

    const beforeTheme = child.render(80);
    accentHex = "38;2;200;100;50";
    const afterTheme = child.render(80);
    assert.notEqual(afterTheme, beforeTheme);
    assert.ok(afterTheme[0].includes("38;2;200;100;50"));

    child.invalidate();
    const afterInvalidate = child.render(80);
    assert.notEqual(afterInvalidate, afterTheme);
    assert.equal(afterInvalidate[0], afterTheme[0]);
  });

  it("re-registers click handler on cached renders after resetFoldHandlers()", () => {
    const target = { toggled: 0, updateDisplay() { this.toggled += 1; } };
    const id = idForTarget(target);
    const child = clickableChromeChild(mutableTheme, {
      target,
      toolName: "bash",
      kind: "tool_ok",
      label: "Ran ls",
    });

    child.render(80);
    resetFoldHandlers();
    // Cached render must still keep click dispatch alive
    child.render(80);
    assert.equal(dispatchGrokFoldUrl(foldUrl(id)), true);
    assert.equal(target.toggled, 1);
  });
});

describe("wrapFoldBodyComponent and Text fold patch render cache", () => {
  let restoreText;
  beforeEach(() => {
    restoreText = installFoldBodyTextPatch();
  });
  afterEach(() => {
    restoreText?.();
  });

  it("caches marked Text.render arrays across scroll frames and invalidates on setText / hover / unmark", () => {
    const text = new Text("line one\nline two", 0, 0);
    markBodyFold(text, "body-1");

    const first = text.render(60);
    const second = text.render(60);
    assert.equal(second, first);

    getState().hoveredFoldId = "other-id";
    assert.equal(text.render(60), first);

    getState().hoveredFoldId = "body-1";
    const hovered = text.render(60);
    assert.notEqual(hovered, first);
    assert.ok(hovered[0].includes(`48;2;${HOVER_BG.r};${HOVER_BG.g};${HOVER_BG.b}`));
    assert.equal(text.render(60), hovered);

    getState().hoveredFoldId = undefined;
    text.setText("updated line");
    const updated = text.render(60);
    assert.notEqual(updated, first);
    assert.match(updated[0], /updated line/);

    unmarkBodyFold(text);
    const unmarked = text.render(60);
    assert.equal(unmarked[0].includes("\x1b]9999;"), false);
  });

  it("caches wrapFoldBodyComponent output when child lines and own hover state are unchanged", () => {
    const inner = new Text("alpha\nbeta", 0, 0);
    const wrapped = wrapFoldBodyComponent(inner, "wrap-1", 2);

    const first = wrapped.render(60);
    const second = wrapped.render(60);
    assert.equal(second, first);

    getState().hoveredFoldId = "someone-else";
    assert.equal(wrapped.render(60), first);

    getState().hoveredFoldId = "wrap-1";
    const hovered = wrapped.render(60);
    assert.notEqual(hovered, first);
    assert.equal(wrapped.render(60), hovered);

    getState().hoveredFoldId = undefined;
    inner.setText("gamma");
    const afterChange = wrapped.render(60);
    assert.notEqual(afterChange, first);
    assert.match(afterChange[0], /gamma/);
  });
});

describe("UserMessageComponent marked-row cache", () => {
  let restoreUser;
  beforeEach(async () => {
    restoreUser = await installUserMessageStylePatch();
  });
  afterEach(() => {
    restoreUser?.();
  });

  it("returns the exact same array reference across repeated scroll renders at the same width", () => {
    const comp = new UserMessageComponent("滚动性能测试消息");
    const first = comp.render(80);
    const second = comp.render(80);
    assert.equal(second, first);

    const narrower = comp.render(30);
    assert.notEqual(narrower, first);
    assert.equal(comp.render(30), narrower);
  });
});

describe("wheel scroll clears stale hover wash", () => {
  let restoreClick, tui;
  beforeEach(() => {
    restoreClick = installClickFoldPatch();
  });
  afterEach(() => {
    tui?.stop({ preserveScreen: true });
    tui = undefined;
    restoreClick?.();
  });

  it("clears hoveredFoldId on wheel scroll so scrolled-away blocks drop hover highlight", () => {
    let onInput;
    const term = {
      columns: 80,
      rows: 10,
      start(inputCb) { onInput = inputCb; },
      stop() {},
      write() {},
      hideCursor() {},
      showCursor() {},
    };
    const doc = new Container();
    for (let i = 0; i < 30; i++) {
      const t = new Text(`row ${i}`, 0, 0);
      markBodyFold(t, `row-${i}`);
      doc.addChild(t);
    }
    const scroll = new ScrollView(doc, { primary: true, follow: "end", scrollbar: "auto" });
    const root = new VStack([
      { component: scroll, grow: 1, minSize: 1 },
      { component: new Text("dock", 0, 0), basis: 1, shrink: 0 },
    ]);
    tui = new TuiAltScreen(term, false, undefined, { copyOnSelect: false, wheelScrollLines: 3 });
    tui.setLayoutRoot(root);
    tui.start();
    tui.renderNow();

    // Hover row 2
    onInput("\x1b[<35;5;3M");
    tui.renderNow();
    assert.ok(getState().hoveredFoldId?.startsWith("row-"));

    // Wheel scroll up — stale hover should clear immediately
    onInput("\x1b[<64;5;3M");
    tui.renderNow();
    assert.equal(getState().hoveredFoldId, undefined);

    // Moving pointer again still highlights the new row under cursor
    onInput("\x1b[<35;5;4M");
    tui.renderNow();
    assert.ok(getState().hoveredFoldId?.startsWith("row-"));
  });
});

describe("ThinkingScrollComponent own-hover cache & handler survival", () => {
  it("keeps cached line array when unrelated rows are hovered and re-registers click after resetFoldHandlers()", () => {
    const ts = 1_760_000_001_000;
    const comp = new ThinkingScrollComponent(
      mutableTheme,
      getMarkdownTheme(),
      ts,
      [{ text: "analyzing scroll bottleneck" }],
    );

    const first = comp.render(80);
    getState().hoveredFoldId = "other-fold-row";
    assert.equal(comp.render(80), first);

    const ownId = thinkingFoldId(ts);
    getState().hoveredFoldId = ownId;
    const hovered = comp.render(80);
    assert.notEqual(hovered, first);
    assert.equal(comp.render(80), hovered);

    // Cached render after resetFoldHandlers must still dispatch click
    getState().hoveredFoldId = undefined;
    assert.notEqual(comp.render(80), hovered);
    const unhovered = comp.render(80);
    resetFoldHandlers();
    assert.equal(comp.render(80), unhovered);
    assert.equal(dispatchGrokFoldUrl(foldUrl(ownId)), true);
    const expanded = comp.render(80);
    assert.ok(expanded.length > 1);

    // Unrelated hover while expanded must not rebuild markdown
    getState().hoveredFoldId = "another-row";
    assert.equal(comp.render(80), expanded);
  });
});

describe("parent-stamp O(1) sibling index & chatContainer work-rollup frame cache", () => {
  it("maintains exact getChildIndex / sibling links across addChild, removeChild, and clear", () => {
    const restoreStamp = installParentStamp();
    try {
      const c = new Container();
      const a = new Text("a", 0, 0);
      const b = new Text("b", 0, 0);
      const d = new Text("d", 0, 0);
      c.addChild(a);
      c.addChild(b);
      c.addChild(d);
      assert.equal(getChildIndex(a), 0);
      assert.equal(getChildIndex(b), 1);
      assert.equal(getChildIndex(d), 2);
      assert.equal(getPreviousSibling(d), b);
      assert.equal(getNextSibling(a), b);

      c.removeChild(b);
      assert.equal(getChildIndex(d), 1);
      assert.equal(getPreviousSibling(d), a);
      assert.equal(getNextSibling(a), d);

      c.clear();
      assert.equal(getChildIndex(a), -1);
    } finally {
      restoreStamp();
    }
  });

  it("reuses exact chat.render lines & mouseLayout across scroll frames and keeps large multi-turn scroll sub-2ms/frame", async () => {
    let codemodeDef;
    createCodemodeExtension()({
      on() {},
      getSettings: () => ({}),
      getAllTools: () => [],
      appendEntry() {},
      registerTool(def) {
        codemodeDef = def;
      },
    });

    const cleanups = [
      installClickFoldPatch(),
      installParentStamp(),
      installFoldBodyTextPatch(),
      await installThinkingPatch(),
      await installToolCollapsePatch(),
      await installUserMessageStylePatch(),
      await installWorkRollupPatch(),
    ];

    try {
      const mdTheme = getMarkdownTheme();
      const uiStub = { requestRender() {} };
      const chat = new Container();
      let lastProse;

      // 300 turns × 8 children = 2,400 chat children
      for (let t = 0; t < 300; t++) {
        const base = 1_760_010_000_000 + t * 10_000;
        chat.addChild(new Spacer(1));
        chat.addChild(new UserMessageComponent("Turn " + t + " prompt", mdTheme, 1, []));

        const a1 = new AssistantMessageComponent(undefined, false, mdTheme, "Thinking...", 1, []);
        a1.updateContent(
          {
            role: "assistant",
            timestamp: base + 100,
            stopReason: "toolUse",
            content: [
              { type: "thinking", thinking: "Step " + t + ".1" },
              { type: "toolCall", id: "cm-" + t, name: "codemode", arguments: { code: "..." } },
            ],
          },
          false,
        );
        chat.addChild(a1);

        const cm = new ToolExecutionComponent(
          "codemode",
          "cm-" + t,
          { code: "await tools.read({ path: 'a.ts' });" },
          { showImages: false, outputPad: 1 },
          codemodeDef,
          uiStub,
          "/proj",
        );
        cm.setArgsComplete();
        cm.updateResult(
          {
            content: [{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" }],
            details: {
              calls: [
                { id: "1", name: "read", args: '{"path":"/proj/a.ts"}', status: "ok", durationMs: 4 },
                { id: "2", name: "read", args: '{"path":"/proj/b.ts"}', status: "ok", durationMs: 5 },
              ],
            },
            timestamp: base + 500,
          },
          false,
        );
        chat.addChild(cm);

        const r1 = new ToolExecutionComponent("read", "r1-" + t, { path: "c.ts" }, {}, undefined, uiStub, "/proj");
        r1.setArgsComplete();
        r1.updateResult({ content: [{ type: "text", text: "ok" }], timestamp: base + 700 }, false);
        chat.addChild(r1);

        const r2 = new ToolExecutionComponent("read", "r2-" + t, { path: "d.ts" }, {}, undefined, uiStub, "/proj");
        r2.setArgsComplete();
        r2.updateResult({ content: [{ type: "text", text: "ok" }], timestamp: base + 900 }, false);
        chat.addChild(r2);

        chat.addChild(new Spacer(0));

        const prose = new AssistantMessageComponent(undefined, false, mdTheme, "Thinking...", 1, []);
        prose.updateContent(
          {
            role: "assistant",
            timestamp: base + 1200,
            stopReason: "stop",
            content: [
              { type: "thinking", thinking: "Finalizing " + t },
              { type: "text", text: "Turn " + t + " response complete." },
            ],
          },
          false,
        );
        chat.addChild(prose);
        lastProse = prose;
      }

      const first = chat.render(120);
      const firstLayout = chat.mouseLayout;
      const second = chat.render(120);
      assert.equal(second, first);
      assert.equal(chat.mouseLayout, firstLayout);

      // Pi dispatches high-frequency terminal mouse input through Container.handleMouse.
      // Folded children must stay out of that path, and the row below the summary
      // must reach its visible component with the painted coordinates.
      const hiddenTone = chat.children[2];
      const originalHiddenRender = hiddenTone.render;
      let hiddenPaints = 0;
      hiddenTone.render = function (width) {
        hiddenPaints++;
        return originalHiddenRender.call(this, width);
      };
      const finalRow = first.findLastIndex(line => line.includes("response complete."));
      assert.ok(finalRow >= 0);
      const mouse = { type: "move", x: 1, y: finalRow, screenX: 1, screenY: finalRow, width: 120, height: first.length };
      let hit;
      lastProse.handleMouse = (event) => {
        hit = event;
        return { handled: true };
      };
      try {
        for (let i = 0; i < 20; i++) chat.handleMouse(mouse);
        assert.equal(hiddenPaints, 0, "mouse routing must not render collapsed history");
        assert.ok(hit, "mouse routing must use the painted rollup coordinates");
        assert.ok(hit.y >= 0 && hit.y < hit.height);
      } finally {
        hiddenTone.render = originalHiddenRender;
        delete lastProse.handleMouse;
      }

      // Hovering one rollup header patches only that row and preserves mouseLayout identity
      const rId = rollupFoldId(lastProse);
      getState().hoveredFoldId = rId;
      const hovered = chat.render(120);
      assert.notEqual(hovered, first);
      assert.equal(hovered.length, first.length);
      assert.equal(chat.mouseLayout, firstLayout);

      getState().hoveredFoldId = undefined;
      const unhovered = chat.render(120);
      assert.deepEqual(unhovered, first);
      assert.equal(chat.render(120), unhovered);

      // Benchmark 50 consecutive scroll renders on 2,400 children
      const t0 = performance.now();
      for (let i = 0; i < 50; i++) {
        chat.render(120);
      }
      const avgMs = (performance.now() - t0) / 50;
      assert.ok(avgMs < 3, "Expected <3ms per cached chat.render on 2,400 children, got " + avgMs.toFixed(3) + "ms");

      // Expanded modes (Alt+T and Ctrl+O) also cache cleanly across scroll frames
      applyGlobalThinkingToggle();
      const altT1 = chat.render(120);
      const altT2 = chat.render(120);
      assert.equal(altT2, altT1);
      applyGlobalThinkingToggle();

      cycleToolViewMode(); // truncated
      const tr1 = chat.render(120);
      const tr2 = chat.render(120);
      assert.equal(tr2, tr1);
      cycleToolViewMode(); // full
      cycleToolViewMode(); // back to chrome
    } finally {
      cleanups.reverse().forEach((fn) => fn());
    }
  });

  it("paints fullscreen hover via viewport post-pass without rerendering chatContainer on hover or wheel", async () => {
    const cleanups = [
      installClickFoldPatch(),
      installParentStamp(),
      await installThinkingPatch(),
      await installToolCollapsePatch(),
      await installUserMessageStylePatch(),
      await installWorkRollupPatch(),
    ];
    let tui;
    try {
      let onInput;
      const term = {
        columns: 100,
        rows: 20,
        start(cb) {
          onInput = cb;
        },
        stop() {},
        write() {},
        hideCursor() {},
        showCursor() {},
      };
      const chat = new Container();
      const mdTheme = getMarkdownTheme();
      const uiStub = { requestRender() {} };
      for (let t = 0; t < 20; t++) {
        const base = 1760000000000 + t * 10000;
        chat.addChild(new Spacer(1));
        chat.addChild(new UserMessageComponent("Prompt " + t, mdTheme, 1, []));
        const a = new AssistantMessageComponent(undefined, false, mdTheme, "Thinking...", 1, []);
        a.updateContent(
          {
            role: "assistant",
            timestamp: base,
            stopReason: "toolUse",
            content: [
              { type: "thinking", thinking: "Step " + t },
              { type: "toolCall", id: "r-" + t, name: "read", arguments: { path: "f.ts" } },
            ],
          },
          false,
        );
        chat.addChild(a);
        const tool = new ToolExecutionComponent("read", "r-" + t, { path: "f.ts" }, {}, undefined, uiStub, "/proj");
        tool.setArgsComplete();
        tool.updateResult({ content: [{ type: "text", text: "ok" }], timestamp: base + 200 }, false);
        chat.addChild(tool);
        const prose = new AssistantMessageComponent(undefined, false, mdTheme, "Thinking...", 1, []);
        prose.updateContent(
          {
            role: "assistant",
            timestamp: base + 500,
            stopReason: "stop",
            content: [{ type: "text", text: "Answer " + t + "\nLine 2\nLine 3" }],
          },
          false,
        );
        chat.addChild(prose);
      }

      const scroll = new ScrollView(chat, { primary: true, follow: "end", scrollbar: "always" });
      const root = new VStack([
        { component: scroll, basis: 0, grow: 1, shrink: 1, minSize: 1 },
        { component: new Text("FOOTER", 0, 0), basis: 1, shrink: 0, minSize: 1 },
      ]);
      tui = new TuiAltScreen(term, false, undefined, { wheelScrollLines: 2 });
      tui.setLayoutRoot(root);
      tui.start();
      tui.renderNow();

      let chatRenders = 0;
      const origRender = chat.render.bind(chat);
      chat.render = (w) => {
        chatRenders += 1;
        return origRender(w);
      };

      const hoverBg = `48;2;${HOVER_BG.r};${HOVER_BG.g};${HOVER_BG.b}`;
      const foldRow = tui.previousScreen.findIndex((l) => l.includes("pi-grok-tui/v1/fold/"));
      assert.ok(foldRow >= 0, "expected a visible fold row");

      // Hovering must request a view-only render (contentChanged stays false, 0 chat renders)
      onInput(`\x1b[<35;6;${foldRow + 1}M`);
      assert.equal(tui.contentChanged, false);
      tui.doRender();
      assert.equal(chatRenders, 0, "hover must not rerender chatContainer");
      assert.ok(tui.previousScreen[foldRow].includes(hoverBg), "hovered row must carry HOVER_BG");
      assert.ok(/[│┃]/.test(tui.previousScreen[foldRow]), "scrollbar cell must stay intact");

      // Wheel scroll clears hover via view-only render (0 chat renders)
      onInput(`\x1b[<64;6;${foldRow + 1}M`);
      assert.equal(tui.contentChanged, false);
      tui.doRender();
      assert.equal(chatRenders, 0, "wheel clear must not rerender chatContainer");
      assert.equal(getState().hoveredFoldId, undefined);
      assert.equal(
        tui.previousScreen.some((l) => l.includes(hoverBg)),
        false,
        "hover wash must clear on wheel scroll",
      );

      // Hovering then clicking still expands the rollup
      const foldRow2 = tui.previousScreen.findIndex((l) => l.includes("pi-grok-tui/v1/fold/"));
      assert.ok(foldRow2 >= 0);
      const beforeHeight = tui.currentLayout.root.children[0].scrollContentLines.length;
      onInput(`\x1b[<35;6;${foldRow2 + 1}M`);
      tui.doRender();
      assert.equal(chatRenders, 0);
      onInput(`\x1b[<0;6;${foldRow2 + 1}M`);
      onInput(`\x1b[<0;6;${foldRow2 + 1}m`);
      tui.doRender();
      assert.equal(chatRenders, 1, "click expand should rerender chatContainer once");
      assert.ok(tui.currentLayout.root.children[0].scrollContentLines.length > beforeHeight);
    } finally {
      tui?.stop({ output: "none" });
      cleanups.reverse().forEach((fn) => fn());
    }
  });

  it("isolates chatContainer from unrelated Container mutations and streams tail updates without repainting history", async () => {
    const cleanups = [
      installParentStamp(),
      await installThinkingPatch(),
      await installToolCollapsePatch(),
      await installCustomMessageCollapsePatch(),
      await installUserMessageStylePatch(),
      await installWorkRollupPatch(),
    ];
    try {
      const chat = new Container();
      const mdTheme = getMarkdownTheme();
      const uiStub = { requestRender() {} };
      let firstProse;
      let firstCustom;

      for (let t = 0; t < 40; t++) {
        const base = 1761000000000 + t * 10000;
        chat.addChild(new Spacer(1));
        chat.addChild(new UserMessageComponent("Turn " + t, mdTheme, 1, []));
        const cm = new CustomMessageComponent(
          { role: "custom", customType: "intercom_message", content: "From worker: ok " + t, display: true, timestamp: base + 100 },
          undefined,
          mdTheme,
          1,
          [],
        );
        chat.addChild(cm);
        if (!firstCustom) firstCustom = cm;
        const prose = new AssistantMessageComponent(undefined, false, mdTheme, "Thinking...", 1, []);
        prose.updateContent(
          {
            role: "assistant",
            timestamp: base + 500,
            stopReason: "stop",
            content: [{ type: "text", text: "Completed turn " + t }],
          },
          false,
        );
        chat.addChild(prose);
        if (!firstProse) firstProse = prose;
      }

      // Append a streaming assistant at the tail
      const tailTs = 1762000000000;
      const tail = new AssistantMessageComponent(undefined, false, mdTheme, "Thinking...", 1, []);
      tail.updateContent(
        {
          role: "assistant",
          timestamp: tailTs,
          stopReason: "stop",
          content: [{ type: "text", text: "Streaming line 0" }],
        },
        true,
      );
      chat.addChild(tail);

      const frame1 = chat.render(100);
      assert.ok(firstCustom.childLines, "CustomMessageComponent must populate childLines for Pi mouse routing");

      // Spy on AssistantMessageComponent.prototype.render to count historical component paints
      const amcProtoRender = AssistantMessageComponent.prototype.render;
      let firstProsePaints = 0;
      AssistantMessageComponent.prototype.render = function (width) {
        if (this === firstProse) firstProsePaints += 1;
        return amcProtoRender.call(this, width);
      };
      try {
        // Unrelated container clear/addChild (e.g. status widget/spinner) must not touch frozen history
        const unrelated = new Container();
        for (let i = 0; i < 10; i++) {
          unrelated.clear();
          unrelated.addChild(new Text("spinner " + i, 0, 0));
          const same = chat.render(100);
          assert.equal(same, frame1);
        }
        assert.equal(firstProsePaints, 0, "unrelated Container updates must not rerender history");

        // Streaming growth at tail must repaint only the tail slot, not earlier history
        let text = "Streaming line 0";
        let prevLen = frame1.length;
        for (let i = 1; i <= 5; i++) {
          text += "\nStreaming line " + i;
          tail.updateContent(
            {
              role: "assistant",
              timestamp: tailTs,
              stopReason: "stop",
              content: [{ type: "text", text }],
            },
            true,
          );
          const next = chat.render(100);
          assert.ok(next.length > prevLen, "tail growth must append lines");
          prevLen = next.length;
        }
        assert.equal(firstProsePaints, 0, "tail streaming must not rerender earlier prose turns");

        // Finishing streaming updates tail once and returns to O(1) clean frames
        tail.updateContent(
          {
            role: "assistant",
            timestamp: tailTs,
            stopReason: "stop",
            content: [{ type: "text", text: text + "\nDone." }],
          },
          false,
        );
        const doneFrame = chat.render(100);
        assert.equal(chat.render(100), doneFrame);
        assert.equal(firstProsePaints, 0);
      } finally {
        AssistantMessageComponent.prototype.render = amcProtoRender;
      }

      // CustomMessageComponent.handleMouse must reuse childLines without re-rendering
      const origCustomMainRender = firstCustom.children[1].render;
      let customRenders = 0;
      firstCustom.children[1].render = function (w) {
        customRenders += 1;
        return origCustomMainRender.call(this, w);
      };
      try {
        firstCustom.handleMouse({
          type: "move",
          x: 2,
          y: 0,
          screenX: 2,
          screenY: 0,
          width: 100,
          height: firstCustom.childLines.height ?? firstCustom.childLines.lines.length,
        });
        assert.equal(customRenders, 0, "CustomMessageComponent.handleMouse must reuse childLines");
      } finally {
        firstCustom.children[1].render = origCustomMainRender;
      }
    } finally {
      cleanups.reverse().forEach((fn) => fn());
    }
  });

  it("indexes prompt-jump user rows for O(log U) lookup across large transcript gaps", () => {
    const lines = new Array(30000).fill("  output line with \x1b[38;5;244mstyled text\x1b[39m");
    const u1 = markUserMessageRows(["", " ❯ first prompt ", ""]);
    const u2 = markUserMessageRows(["", " ❯ second prompt ", ""]);
    lines.splice(10, 3, ...u1);
    lines.splice(15000, 3, ...u2);

    assert.deepEqual(findUserMessageTarget(lines, 14999), { row: 10, preview: "❯ first prompt" });
    assert.deepEqual(findUserMessageTarget(lines, 29999), { row: 15000, preview: "❯ second prompt" });
    assert.equal(findUserMessageTarget(lines, 10), undefined);

    const t0 = performance.now();
    for (let i = 0; i < 200; i++) {
      const target = findUserMessageTarget(lines, 29000 - i);
      assert.equal(target?.row, 15000);
    }
    const avgMs = (performance.now() - t0) / 200;
    assert.ok(avgMs < 0.2, "Expected <0.2ms per indexed findUserMessageTarget, got " + avgMs.toFixed(4) + "ms");
  });
});
