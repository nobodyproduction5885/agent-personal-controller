import type {
  AutomationElementSnapshot,
  BridgeActionResult,
  BridgeObservation,
  CaptureOverlay,
  PlatformBridge,
  ScrollDirection,
  TargetWindow,
} from "../shared/types";
import { nowIso } from "../shared/utils";

interface MockTask {
  id: string;
  title: string;
  bucket: string;
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export class MockBridge implements PlatformBridge {
  public readonly name = "mock-accessibility-bridge";
  public readonly supportsRealWindows = false;

  private readonly target: TargetWindow = {
    id: "window:mock-planner",
    hwnd: "1001",
    processId: 4242,
    processName: "mock-planner-aido",
    title: "Mock Planner Aido",
    bounds: { x: 100, y: 100, width: 900, height: 650 },
    visible: true,
    minimized: false,
  };

  private state = {
    search: "",
    title: "",
    bucket: "Roadmap",
    status: "Ready",
    tasks: [
      { id: "task-1", title: "Review agent controller evidence", bucket: "In Progress" },
      { id: "task-2", title: "Connect workflow buttons", bucket: "Roadmap" },
    ] as MockTask[],
  };

  public async start(): Promise<void> {}
  public async stop(): Promise<void> {}

  public async ping(): Promise<{ name: string; version: string; capabilities: string[] }> {
    return {
      name: this.name,
      version: "1.0.0",
      capabilities: ["listTargets", "observe", "capture", "activate", "setText", "scroll"],
    };
  }

  public async listTargets(): Promise<TargetWindow[]> {
    return [
      { ...this.target },
      {
        id: "window:denied-security",
        hwnd: "1002",
        processId: 4,
        processName: "SecurityHealthHost",
        title: "Windows Security",
        bounds: { x: 20, y: 20, width: 600, height: 500 },
        visible: true,
        minimized: false,
      },
    ];
  }

  private rect(x: number, y: number, width: number, height: number) {
    return { x: this.target.bounds.x + x, y: this.target.bounds.y + y, width, height };
  }

  private element(
    id: string,
    name: string,
    automationId: string,
    controlType: string,
    bounds: { x: number; y: number; width: number; height: number },
    patterns: string[],
    options: Partial<AutomationElementSnapshot> = {},
  ): AutomationElementSnapshot {
    return {
      id,
      parentId: "mock-root",
      name,
      automationId,
      className: `Mock${controlType}`,
      controlType,
      controlTypeId: 0,
      bounds: this.rect(bounds.x, bounds.y, bounds.width, bounds.height),
      depth: 1,
      enabled: true,
      offscreen: false,
      keyboardFocusable: patterns.includes("Value"),
      hasKeyboardFocus: false,
      isPassword: false,
      patterns,
      actionable: patterns.some((pattern) => ["Invoke", "Value", "SelectionItem", "Toggle", "Scroll"].includes(pattern)),
      ...options,
    };
  }

  private elements(): AutomationElementSnapshot[] {
    const elements: AutomationElementSnapshot[] = [
      {
        id: "mock-root",
        name: this.target.title,
        automationId: "mock-root",
        className: "MockWindow",
        controlType: "Window",
        controlTypeId: 0,
        bounds: { ...this.target.bounds },
        depth: 0,
        enabled: true,
        offscreen: false,
        keyboardFocusable: false,
        hasKeyboardFocus: false,
        isPassword: false,
        patterns: ["Window"],
        actionable: false,
      },
      this.element("mock-search", "Search tasks", "search", "Edit", { x: 30, y: 70, width: 360, height: 42 }, ["Value"], {
        value: this.state.search,
      }),
      this.element("mock-title", "Task title", "task-title", "Edit", { x: 30, y: 155, width: 470, height: 42 }, ["Value"], {
        value: this.state.title,
      }),
      this.element("mock-bucket", `Bucket: ${this.state.bucket}`, "task-bucket", "ComboBox", { x: 520, y: 155, width: 180, height: 42 }, ["Invoke"]),
      this.element("mock-create", "Create task", "create-task", "Button", { x: 720, y: 155, width: 145, height: 42 }, ["Invoke"]),
      this.element("mock-list", "Tasks", "task-list", "List", { x: 30, y: 235, width: 835, height: 305 }, ["Scroll"]),
      this.element("mock-status", this.state.status, "status", "Text", { x: 30, y: 570, width: 835, height: 30 }, [], {
        actionable: false,
      }),
    ];

    this.state.tasks.forEach((task, index) => {
      if (this.state.search && !task.title.toLowerCase().includes(this.state.search.toLowerCase())) {
        return;
      }
      elements.push(
        this.element(
          `mock-${task.id}`,
          `${task.title} — ${task.bucket}`,
          task.id,
          "ListItem",
          { x: 50, y: 260 + index * 58, width: 795, height: 46 },
          ["SelectionItem", "Invoke"],
          { depth: 2, parentId: "mock-list" },
        ),
      );
    });
    return elements;
  }

  public async observe(target: TargetWindow, maxElements: number): Promise<BridgeObservation> {
    this.assertTarget(target);
    return {
      target: { ...this.target },
      capturedAt: nowIso(),
      elements: this.elements().slice(0, maxElements),
      warnings: ["Mock bridge is active; no real Windows application is being controlled."],
    };
  }

  public async capture(target: TargetWindow, overlay?: CaptureOverlay): Promise<{
    screenshotBase64: string;
    mimeType: string;
    width: number;
    height: number;
    warnings: string[];
  }> {
    this.assertTarget(target);
    const width = this.target.bounds.width;
    const height = this.target.bounds.height;
    const selected = overlay?.selectedRect;
    const cursor = overlay?.cursor;
    const tasks = this.state.tasks
      .filter((task) => !this.state.search || task.title.toLowerCase().includes(this.state.search.toLowerCase()))
      .map(
        (task, index) => `<rect x="50" y="${260 + index * 58}" width="795" height="46" rx="8" fill="#162138" stroke="#334563"/>
<text x="68" y="${289 + index * 58}" fill="#e6edf8" font-family="Segoe UI, sans-serif" font-size="16">${escapeXml(task.title)} — ${escapeXml(task.bucket)}</text>`,
      )
      .join("\n");
    const overlaySvg = `${
      selected
        ? `<rect x="${selected.x}" y="${selected.y}" width="${selected.width}" height="${selected.height}" fill="none" stroke="#ffb000" stroke-width="4" rx="6"/>`
        : ""
    }${
      cursor
        ? `<circle cx="${cursor.x}" cy="${cursor.y}" r="10" fill="none" stroke="#69d2ff" stroke-width="3"/><line x1="${cursor.x - 14}" y1="${cursor.y}" x2="${cursor.x + 14}" y2="${cursor.y}" stroke="#69d2ff" stroke-width="2"/><line x1="${cursor.x}" y1="${cursor.y - 14}" x2="${cursor.x}" y2="${cursor.y + 14}" stroke="#69d2ff" stroke-width="2"/>`
        : ""
    }`;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
<rect width="100%" height="100%" fill="#0b1020"/>
<rect x="0" y="0" width="${width}" height="52" fill="#121a2b"/>
<text x="28" y="34" fill="#f3f7ff" font-family="Segoe UI, sans-serif" font-size="22" font-weight="700">Mock Planner Aido</text>
<text x="30" y="92" fill="#93a4bf" font-family="Segoe UI, sans-serif" font-size="13">SEARCH</text>
<rect x="30" y="70" width="360" height="42" rx="7" fill="#151f34" stroke="#405170"/>
<text x="45" y="97" fill="#e6edf8" font-family="Segoe UI, sans-serif" font-size="15">${escapeXml(this.state.search || "Search tasks")}</text>
<text x="30" y="146" fill="#93a4bf" font-family="Segoe UI, sans-serif" font-size="13">NEW TASK</text>
<rect x="30" y="155" width="470" height="42" rx="7" fill="#151f34" stroke="#405170"/>
<text x="45" y="182" fill="#e6edf8" font-family="Segoe UI, sans-serif" font-size="15">${escapeXml(this.state.title || "Task title")}</text>
<rect x="520" y="155" width="180" height="42" rx="7" fill="#151f34" stroke="#405170"/>
<text x="535" y="182" fill="#e6edf8" font-family="Segoe UI, sans-serif" font-size="15">${escapeXml(this.state.bucket)}</text>
<rect x="720" y="155" width="145" height="42" rx="7" fill="#2359b8"/>
<text x="746" y="182" fill="white" font-family="Segoe UI, sans-serif" font-size="15" font-weight="700">Create task</text>
<rect x="30" y="235" width="835" height="305" rx="10" fill="#10182a" stroke="#283957"/>
${tasks}
<text x="30" y="590" fill="#8fd3a8" font-family="Segoe UI, sans-serif" font-size="15">${escapeXml(this.state.status)}</text>
${overlaySvg}
</svg>`;
    return {
      screenshotBase64: Buffer.from(svg, "utf8").toString("base64"),
      mimeType: "image/svg+xml",
      width,
      height,
      warnings: ["Mock screenshot is SVG. Real Windows capture returns PNG."],
    };
  }

  public async activate(target: TargetWindow, element: AutomationElementSnapshot): Promise<BridgeActionResult> {
    this.assertTarget(target);
    switch (element.automationId) {
      case "create-task": {
        const title = this.state.title.trim();
        if (!title) {
          this.state.status = "Task title is required.";
          return { success: false, route: "mock", action: "activate", elementId: element.id, message: this.state.status };
        }
        this.state.tasks.push({ id: `task-${this.state.tasks.length + 1}`, title, bucket: this.state.bucket });
        this.state.title = "";
        this.state.status = `Created '${title}'.`;
        return {
          success: true,
          route: "mock",
          action: "activate",
          elementId: element.id,
          message: this.state.status,
          stateChanged: true,
        };
      }
      case "task-bucket": {
        const buckets = ["Roadmap", "In Progress", "Review", "Done"];
        const current = buckets.indexOf(this.state.bucket);
        this.state.bucket = buckets[(current + 1) % buckets.length] ?? "Roadmap";
        this.state.status = `Bucket changed to ${this.state.bucket}.`;
        return {
          success: true,
          route: "mock",
          action: "activate",
          elementId: element.id,
          message: this.state.status,
          stateChanged: true,
        };
      }
      default:
        if (element.controlType === "ListItem") {
          this.state.status = `Selected ${element.name}.`;
          return {
            success: true,
            route: "mock",
            action: "activate",
            elementId: element.id,
            message: this.state.status,
            stateChanged: false,
          };
        }
        return {
          success: false,
          route: "mock",
          action: "activate",
          elementId: element.id,
          message: `Mock element '${element.name}' does not support activation.`,
        };
    }
  }

  public async setText(
    target: TargetWindow,
    element: AutomationElementSnapshot,
    text: string,
  ): Promise<BridgeActionResult> {
    this.assertTarget(target);
    if (element.automationId === "search") {
      this.state.search = text;
      this.state.status = `Search updated (${text.length} characters).`;
    } else if (element.automationId === "task-title") {
      this.state.title = text;
      this.state.status = `Task title updated (${text.length} characters).`;
    } else {
      return {
        success: false,
        route: "mock",
        action: "setText",
        elementId: element.id,
        message: `Mock element '${element.name}' does not support ValuePattern.`,
      };
    }
    return {
      success: true,
      route: "mock",
      action: "setText",
      elementId: element.id,
      message: this.state.status,
      stateChanged: true,
    };
  }

  public async scroll(
    target: TargetWindow,
    element: AutomationElementSnapshot,
    direction: ScrollDirection,
    amount: "small" | "large",
  ): Promise<BridgeActionResult> {
    this.assertTarget(target);
    this.state.status = `Mock scroll ${direction} (${amount}) on ${element.name}.`;
    return {
      success: true,
      route: "mock",
      action: "scroll",
      elementId: element.id,
      message: this.state.status,
      stateChanged: false,
    };
  }

  private assertTarget(target: TargetWindow): void {
    if (target.id !== this.target.id) {
      throw new Error(`Mock bridge cannot control target '${target.id}'.`);
    }
  }
}
