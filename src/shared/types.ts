export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export interface Point {
  x: number;
  y: number;
}

export interface Rect extends Point {
  width: number;
  height: number;
}

export type SessionStatus = "active" | "paused" | "ended" | "faulted";
export type ExecutionRoute = "ui-automation" | "app-adapter" | "workflow" | "virtual" | "mock" | "none";
export type NavigationDirection = "up" | "down" | "left" | "right";
export type ScrollDirection = "up" | "down" | "left" | "right";

export interface TargetWindow {
  id: string;
  hwnd: string;
  processId: number;
  processName: string;
  title: string;
  bounds: Rect;
  visible: boolean;
  minimized: boolean;
  approved?: boolean;
  approvalReason?: string;
}

export interface AutomationElementSnapshot {
  id: string;
  parentId?: string;
  name: string;
  automationId: string;
  className: string;
  controlType: string;
  controlTypeId: number;
  bounds: Rect;
  depth: number;
  enabled: boolean;
  offscreen: boolean;
  keyboardFocusable: boolean;
  hasKeyboardFocus: boolean;
  isPassword: boolean;
  value?: string;
  helpText?: string;
  patterns: string[];
  actionable: boolean;
  visualHint?: number;
}

export interface CaptureOverlayHint {
  rect: Rect;
  label: string;
}

export interface CaptureOverlay {
  cursor?: Point;
  selectedRect?: Rect;
  selectedLabel?: string;
  hints?: CaptureOverlayHint[];
}

export interface BridgeObservation {
  target: TargetWindow;
  capturedAt: string;
  elements: AutomationElementSnapshot[];
  screenshotBase64?: string;
  screenshotMimeType?: string;
  screenshotWidth?: number;
  screenshotHeight?: number;
  warnings: string[];
}

export interface BridgeActionResult {
  success: boolean;
  route: ExecutionRoute;
  action: string;
  elementId?: string;
  message: string;
  stateChanged?: boolean;
  details?: Record<string, unknown>;
}

export interface PlatformBridge {
  readonly name: string;
  readonly supportsRealWindows: boolean;
  start(): Promise<void>;
  stop(): Promise<void>;
  ping(): Promise<{ name: string; version: string; capabilities: string[] }>;
  listTargets(): Promise<TargetWindow[]>;
  observe(target: TargetWindow, maxElements: number): Promise<BridgeObservation>;
  capture(target: TargetWindow, overlay?: CaptureOverlay): Promise<{
    screenshotBase64: string;
    mimeType: string;
    width: number;
    height: number;
    warnings: string[];
  }>;
  activate(target: TargetWindow, element: AutomationElementSnapshot, assertAuthority?: () => void): Promise<BridgeActionResult>;
  setText(target: TargetWindow, element: AutomationElementSnapshot, text: string, assertAuthority?: () => void): Promise<BridgeActionResult>;
  scroll(
    target: TargetWindow,
    element: AutomationElementSnapshot,
    direction: ScrollDirection,
    amount: "small" | "large",
    assertAuthority?: () => void,
  ): Promise<BridgeActionResult>;
}

export interface PolicyConfig {
  denyProcesses: string[];
  denyTitlePatterns: string[];
  allowProcesses: string[];
  allowTitlePatterns: string[];
  requireApprovalForUnlisted: boolean;
  approvalTtlSeconds: number;
  blockPasswordFields: boolean;
  maxActionsPerMinute: number;
  maxSessionMinutes: number;
  allowDestructiveWorkflows: boolean;
  allowDoubleActivate: boolean;
}

export interface EvidenceConfig {
  directory: string;
  saveScreenshots: boolean;
  logTypedText: boolean;
  maxScreenshotCountPerSession: number;
}

export interface ServerConfig {
  host: string;
  port: number;
  openBrowserOnStart: boolean;
  runtimeFile: string;
}

export interface BridgeConfig {
  platform: "auto" | "windows" | "mock";
  powershellExecutable: string;
  scriptPath: string;
  requestTimeoutMs: number;
  maxElements: number;
  maxScreenshotPixels: number;
  annotateActionableElements: boolean;
  maxOverlayElements: number;
}

export interface AdapterConfig {
  enabled: boolean;
  registryFile: string;
  requestTimeoutMs: number;
  socketDirectory: string;
}

export interface HarnessConfig {
  typingMode: "replace" | "append" | "smart";
  screenshotAfterEachBatch: boolean;
  waitActionMilliseconds: number;
}

export interface AppConfig {
  appName: string;
  version: string;
  server: ServerConfig;
  bridge: BridgeConfig;
  policy: PolicyConfig;
  evidence: EvidenceConfig;
  harness: HarnessConfig;
  adapters: AdapterConfig;
  workflowsFile: string;
}

export interface ApprovalGrant {
  token: string;
  targetId: string;
  targetFingerprint: string;
  createdAt: string;
  expiresAt: string;
  usedAt?: string;
}

export interface ControllerSession {
  id: string;
  authorityGeneration: number;
  readonly approvedTargetIdentity: Readonly<Pick<TargetWindow, "id" | "hwnd" | "processId" | "processName">>;
  target: TargetWindow;
  status: SessionStatus;
  createdAt: string;
  updatedAt: string;
  endedAt?: string;
  virtualCursor: Point;
  selectedElementId?: string;
  lastObservation?: BridgeObservation;
  actionTimestamps: number[];
  actionCount: number;
  textSelectAllPending: boolean;
  lastError?: string;
}

export interface SelectedElementSummary {
  id: string;
  name: string;
  automationId: string;
  controlType: string;
  bounds: Rect;
  patterns: string[];
  enabled: boolean;
  isPassword: boolean;
  value?: string;
}

export interface PublicSessionState {
  id: string;
  status: SessionStatus;
  target: TargetWindow;
  virtualCursor: Point;
  selectedElement?: SelectedElementSummary;
  actionCount: number;
  createdAt: string;
  updatedAt: string;
  endedAt?: string;
  lastError?: string;
}

export interface ControllerCommandResult {
  ok: boolean;
  command: string;
  message: string;
  route: ExecutionRoute;
  stateChanged: boolean;
  requiresHuman: boolean;
  unsupportedReason?: string;
  error?: { code: string; details?: Record<string, unknown> };
  session?: PublicSessionState;
  observation?: BridgeObservation;
  action?: BridgeActionResult;
  data?: Record<string, unknown>;
}

export interface ElementSelector {
  id?: string;
  automationId?: string;
  name?: string;
  nameContains?: string;
  controlType?: string;
  index?: number;
}

export type ComputerAction =
  | { type: "screenshot" }
  | { type: "move"; x: number; y: number; keys?: string[] }
  | { type: "click"; x: number; y: number; button?: string; keys?: string[] }
  | { type: "double_click"; x: number; y: number; button?: string; keys?: string[] }
  | { type: "drag"; path: Array<Point | [number, number]>; keys?: string[] }
  | { type: "scroll"; x: number; y: number; scroll_x: number; scroll_y: number; keys?: string[] }
  | { type: "keypress"; keys: string[] }
  | { type: "type"; text: string }
  | { type: "wait" };

export interface HarnessBatchResult {
  ok: boolean;
  results: ControllerCommandResult[];
  session: PublicSessionState;
  observation?: BridgeObservation;
  observationFreshness: "post-batch" | "prior" | "unavailable";
  observationError?: ControllerCommandResult["error"];
  screenshotBase64?: string;
  screenshotMimeType?: string;
}

export type WorkflowCondition = "exists" | "not_exists" | "value_equals" | "name_contains" | "enabled";

export type WorkflowStep =
  | { command: "observe" }
  | { command: "select"; selector: ElementSelector }
  | { command: "navigate"; direction: "next" | "previous" | NavigationDirection }
  | { command: "activate" }
  | { command: "set_text"; text: string }
  | { command: "scroll"; direction: ScrollDirection; amount?: "small" | "large" }
  | { command: "adapter_action"; actionId: string; input?: Record<string, JsonValue> }
  | { command: "assert"; selector: ElementSelector; condition: WorkflowCondition; expected?: string | boolean }
  | { command: "wait_for"; selector: ElementSelector; condition: WorkflowCondition; expected?: string | boolean; timeoutMs?: number; intervalMs?: number }
  | { command: "wait"; milliseconds: number };

export interface WorkflowDefinition {
  id: string;
  name: string;
  description: string;
  targetProcessPatterns?: string[];
  targetTitlePatterns?: string[];
  destructive: boolean;
  inputs?: Record<string, { type: "string" | "number" | "boolean"; required?: boolean; default?: JsonPrimitive }>;
  steps: WorkflowStep[];
}

export interface WorkflowCatalog {
  version: number;
  workflows: WorkflowDefinition[];
}

export interface WorkflowRunResult {
  workflowId: string;
  ok: boolean;
  startedAt: string;
  completedAt: string;
  results: ControllerCommandResult[];
  error?: string;
}

export interface EvidenceEvent {
  id: string;
  timestamp: string;
  sessionId?: string;
  type: string;
  command?: string;
  route?: ExecutionRoute;
  ok: boolean;
  message: string;
  target?: Pick<TargetWindow, "id" | "processId" | "processName" | "title" | "hwnd">;
  element?: Pick<AutomationElementSnapshot, "id" | "name" | "automationId" | "className" | "controlType" | "isPassword" | "value">;
  details?: Record<string, unknown>;
  screenshotPath?: string;
}

export interface RuntimeDescriptor {
  pid: number;
  host: string;
  port: number;
  token: string;
  operatorToken: string;
  agentToken: string;
  baseUrl: string;
  dashboardUrl: string;
  startedAt: string;
  platform: string;
  version: string;
}


export interface AdapterActionDefinition {
  id: string;
  title: string;
  description: string;
  destructive: boolean;
  readOnly: boolean;
  inputSchema: Record<string, unknown>;
}

export interface AdapterDefinition {
  id: string;
  name: string;
  endpoint: string;
  processPatterns?: string[];
  titlePatterns?: string[];
  actions: AdapterActionDefinition[];
}

export interface AdapterCatalog {
  version: number;
  adapters: AdapterDefinition[];
}

export interface AdapterInvocationResult {
  success: boolean;
  adapterId: string;
  actionId: string;
  message: string;
  stateChanged: boolean;
  output?: unknown;
}
