/**
 * RE2-safe MCP tool definitions and argument validators for `maga-computer-use`.
 * 100% self-contained (zero imports outside Node built-ins / local plugin dir)
 * so unit tests can import directly without generated hook bundles.
 */

export const COMPUTER_TOOL_NAMES = Object.freeze([
  'computer_apps',
  'computer_windows',
  'computer_observe',
  'computer_click',
  'computer_type',
  'computer_key',
  'computer_scroll',
  'computer_drag',
  'computer_menu',
  'computer_wait',
  'computer_release',
]);

/** RE2-safe identifier pattern (positive character class only; no lookarounds/backrefs). */
export const SAFE_ID_PATTERN = '^[A-Za-z0-9._-]{1,128}$';
export const WINDOW_ID_PATTERN = '^[A-Za-z0-9._:-]{1,128}$';
export const SNAPSHOT_REV_PATTERN = '^[A-Za-z0-9._:-]{1,128}$';
export const ELEMENT_TOKEN_PATTERN = '^[A-Za-z0-9._:-]{1,160}$';
export const CURSOR_PATTERN = '^[0-9]{1,8}$';
export const KEY_NAME_PATTERN = '^[A-Za-z0-9_+.-]{1,48}$';
export const NON_EMPTY_PATTERN = '\\S';

const SAFE_ID_RE = new RegExp(SAFE_ID_PATTERN);
const WINDOW_ID_RE = new RegExp(WINDOW_ID_PATTERN);
const SNAPSHOT_REV_RE = new RegExp(SNAPSHOT_REV_PATTERN);
const ELEMENT_TOKEN_RE = new RegExp(ELEMENT_TOKEN_PATTERN);
const CURSOR_RE = new RegExp(CURSOR_PATTERN);
const KEY_NAME_RE = new RegExp(KEY_NAME_PATTERN);

const MODIFIER_ENUM = Object.freeze(['meta', 'ctrl', 'alt', 'shift', 'cmd', 'option']);
const BUTTON_ENUM = Object.freeze(['left', 'right', 'middle']);
const TYPE_MODE_ENUM = Object.freeze(['semantic_value', 'unicode_insert', 'raw_keyboard']);
const WAIT_CONDITION_ENUM = Object.freeze(['idle', 'element_visible', 'window_title', 'text_present']);

const MAX_TEXT_LENGTH = 4096;
const MAX_MENU_DEPTH = 8;
const MAX_MENU_LABEL_LENGTH = 128;

const taskIdField = () => ({
  type: 'string',
  pattern: SAFE_ID_PATTERN,
  maxLength: 128,
  description: 'Optional automation task identifier.',
});

const taskGenField = () => ({
  type: 'integer',
  minimum: 1,
  description: 'Optional automation task generation.',
});

const leaseIdField = () => ({
  type: 'string',
  pattern: SAFE_ID_PATTERN,
  maxLength: 128,
  description: 'Optional automation lease identifier.',
});

const approvalIdField = () => ({
  type: 'string',
  pattern: SAFE_ID_PATTERN,
  maxLength: 128,
  description: 'Optional one-shot approval identifier returned by a prior approval_required response.',
});

const metadataFields = () => ({
  task_id: taskIdField(),
  taskId: taskIdField(),
  taskGen: taskGenField(),
  leaseId: leaseIdField(),
  approvalId: approvalIdField(),
});

const windowIdField = () => ({
  type: 'string',
  pattern: WINDOW_ID_PATTERN,
  maxLength: 128,
  description: 'Exact target window identifier obtained from computer_windows.',
});

const snapshotRevField = () => ({
  type: 'string',
  pattern: SNAPSHOT_REV_PATTERN,
  maxLength: 128,
  description: 'Active observation snapshot revision from computer_observe.',
});

const elementTokenField = () => ({
  type: 'string',
  pattern: ELEMENT_TOKEN_PATTERN,
  maxLength: 160,
  description: 'Snapshot-scoped accessibility element token from computer_observe.',
});

const normalizedCoordField = (axis) => ({
  type: 'number',
  minimum: 0,
  maximum: 1,
  description: `Normalized window ${axis} coordinate in [0, 1] relative to the current capture bounds.`,
});

const modifiersField = () => ({
  type: 'array',
  maxItems: 4,
  items: { type: 'string', enum: [...MODIFIER_ENUM] },
  description: 'Optional modifier keys held during the action.',
});

function makeTool(name, description, properties, required = []) {
  return Object.freeze({
    name,
    description,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      ...(required.length > 0 ? { required } : {}),
      properties,
    },
  });
}

export const COMPUTER_TOOLS = Object.freeze([
  makeTool(
    'computer_apps',
    'List visible native desktop applications eligible for window-scoped automation (excluding governed browsers).',
    {
      include_hidden: { type: 'boolean', description: 'Include hidden desktop applications when true.' },
      ...metadataFields(),
    },
  ),
  makeTool(
    'computer_windows',
    'Enumerate desktop windows for an application with exact window IDs, bounds, and DPI metadata.',
    {
      app_id: { type: 'string', pattern: WINDOW_ID_PATTERN, maxLength: 128, description: 'Optional application identifier filter.' },
      bundle_id: { type: 'string', pattern: WINDOW_ID_PATTERN, maxLength: 128, description: 'Optional bundle identifier filter.' },
      pid: { type: 'integer', minimum: 2, description: 'Optional target process ID filter.' },
      ...metadataFields(),
    },
  ),
  makeTool(
    'computer_observe',
    'Capture a paginated observation snapshot (<= 48 KiB) of one bound native window, issuing fresh snapshot_rev and element tokens.',
    {
      window_id: windowIdField(),
      cursor: { type: 'string', pattern: CURSOR_PATTERN, maxLength: 8, description: 'Optional pagination cursor from a prior observation.' },
      max_nodes: { type: 'integer', minimum: 1, maximum: 500, description: 'Maximum accessibility nodes to inspect.' },
      include_accessibility_tree: { type: 'boolean', description: 'Include accessibility nodes (default true).' },
      include_screenshot: { type: 'boolean', description: 'Request a window-scoped capture frame (default false).' },
      ...metadataFields(),
    },
    ['window_id'],
  ),
  makeTool(
    'computer_click',
    'Dispatch one bounded mouse click on a bound window by element_token or normalized (x, y) capture coordinates.',
    {
      window_id: windowIdField(),
      snapshot_rev: snapshotRevField(),
      element_token: elementTokenField(),
      x: normalizedCoordField('X'),
      y: normalizedCoordField('Y'),
      button: { type: 'string', enum: [...BUTTON_ENUM], description: 'Mouse button (default left).' },
      clicks: { type: 'integer', minimum: 1, maximum: 3, description: 'Click count (1..3, default 1).' },
      modifiers: modifiersField(),
      ...metadataFields(),
    },
    ['window_id', 'snapshot_rev'],
  ),
  makeTool(
    'computer_type',
    'Enter Unicode/IME-safe text into a bound window using semantic AXValue/UIA Value or Unicode insertion with readback verification.',
    {
      window_id: windowIdField(),
      snapshot_rev: snapshotRevField(),
      text: { type: 'string', minLength: 1, maxLength: MAX_TEXT_LENGTH, description: 'Text to insert (supports full Unicode/CJK).' },
      element_token: elementTokenField(),
      mode: { type: 'string', enum: [...TYPE_MODE_ENUM], description: 'Insertion strategy (default semantic_value when element_token is set, else unicode_insert).' },
      preserve_ime: { type: 'boolean', description: 'Preserve active IME composition state (default true).' },
      clear_first: { type: 'boolean', description: 'Clear existing field value before entry (default false).' },
      ...metadataFields(),
    },
    ['window_id', 'snapshot_rev', 'text'],
  ),
  makeTool(
    'computer_key',
    'Send one bounded key or modifier chord to a non-minimized bound window.',
    {
      window_id: windowIdField(),
      snapshot_rev: snapshotRevField(),
      key: { type: 'string', pattern: KEY_NAME_PATTERN, maxLength: 48, description: 'Key name (for example Return, Escape, Tab, a, F5).' },
      modifiers: modifiersField(),
      ...metadataFields(),
    },
    ['window_id', 'snapshot_rev', 'key'],
  ),
  makeTool(
    'computer_scroll',
    'Dispatch one bounded scroll delta inside a bound window.',
    {
      window_id: windowIdField(),
      snapshot_rev: snapshotRevField(),
      delta_x: { type: 'number', minimum: -5000, maximum: 5000, description: 'Horizontal scroll delta (default 0).' },
      delta_y: { type: 'number', minimum: -5000, maximum: 5000, description: 'Vertical scroll delta.' },
      x: normalizedCoordField('X'),
      y: normalizedCoordField('Y'),
      ...metadataFields(),
    },
    ['window_id', 'snapshot_rev', 'delta_y'],
  ),
  makeTool(
    'computer_drag',
    'Perform one bounded drag gesture between two normalized points in the current window capture.',
    {
      window_id: windowIdField(),
      snapshot_rev: snapshotRevField(),
      from_x: normalizedCoordField('start X'),
      from_y: normalizedCoordField('start Y'),
      to_x: normalizedCoordField('end X'),
      to_y: normalizedCoordField('end Y'),
      steps: { type: 'integer', minimum: 1, maximum: 60, description: 'Interpolation steps (default 10).' },
      ...metadataFields(),
    },
    ['window_id', 'snapshot_rev', 'from_x', 'from_y', 'to_x', 'to_y'],
  ),
  makeTool(
    'computer_menu',
    'Invoke one native application menu item by ordered menu path.',
    {
      window_id: windowIdField(),
      snapshot_rev: snapshotRevField(),
      menu_path: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_MENU_DEPTH,
        items: { type: 'string', minLength: 1, maxLength: MAX_MENU_LABEL_LENGTH, pattern: NON_EMPTY_PATTERN },
        description: 'Ordered menu labels, e.g. ["File", "Export..."].',
      },
      ...metadataFields(),
    },
    ['window_id', 'snapshot_rev', 'menu_path'],
  ),
  makeTool(
    'computer_wait',
    'Wait up to a bounded timeout for a window condition (idle, element_visible, window_title, or text_present).',
    {
      window_id: windowIdField(),
      condition: { type: 'string', enum: [...WAIT_CONDITION_ENUM], description: 'Condition to wait for.' },
      value: { type: 'string', maxLength: 256, description: 'Optional match value for the wait condition.' },
      timeout_ms: { type: 'integer', minimum: 50, maximum: 30000, description: 'Bounded timeout in milliseconds (50..30000).' },
      ...metadataFields(),
    },
    ['window_id', 'condition'],
  ),
  makeTool(
    'computer_release',
    'Release active window bindings and revoke the associated computer-use session.',
    {
      session_id: { type: 'string', pattern: SAFE_ID_PATTERN, maxLength: 128, description: 'Optional runtime session identifier to revoke.' },
      window_id: windowIdField(),
      ...metadataFields(),
    },
  ),
]);

const TOOL_MAP = new Map(COMPUTER_TOOLS.map((t) => [t.name, t]));

function isUnitCoord(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
}

function assertModifiers(modifiers) {
  if (modifiers === undefined) return;
  if (!Array.isArray(modifiers) || modifiers.length > 4) {
    throw new Error('modifiers must be an array of up to 4 items');
  }
  for (const m of modifiers) {
    if (!MODIFIER_ENUM.includes(m)) throw new Error(`Unsupported modifier: ${String(m)}`);
  }
}

export function validateToolCall(name, rawArgs = {}) {
  const spec = TOOL_MAP.get(name);
  if (!spec) throw new Error(`Unknown tool: ${String(name)}`);
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    throw new Error('Tool arguments must be a JSON object');
  }

  const allowedKeys = new Set(Object.keys(spec.inputSchema.properties));
  for (const key of Object.keys(rawArgs)) {
    if (!allowedKeys.has(key)) {
      throw new Error(`Unexpected argument "${key}" for ${name}`);
    }
  }
  for (const req of spec.inputSchema.required || []) {
    if (rawArgs[req] === undefined || rawArgs[req] === null) {
      throw new Error(`Missing required argument "${req}" for ${name}`);
    }
  }

  const args = { ...rawArgs };
  for (const idField of ['task_id', 'taskId', 'leaseId', 'approvalId']) {
    if (args[idField] !== undefined && (typeof args[idField] !== 'string' || !SAFE_ID_RE.test(args[idField]))) {
      throw new Error(`Invalid ${idField}`);
    }
  }
  if (args.task_id && args.taskId && args.task_id !== args.taskId) {
    throw new Error('Conflicting task_id and taskId');
  }
  if (args.taskGen !== undefined && (!Number.isInteger(args.taskGen) || args.taskGen < 1)) {
    throw new Error('taskGen must be a positive integer');
  }
  if (args.window_id !== undefined && (typeof args.window_id !== 'string' || !WINDOW_ID_RE.test(args.window_id))) {
    throw new Error('Invalid window_id');
  }
  if (args.snapshot_rev !== undefined && (typeof args.snapshot_rev !== 'string' || !SNAPSHOT_REV_RE.test(args.snapshot_rev))) {
    throw new Error('Invalid snapshot_rev');
  }
  if (args.element_token !== undefined && (typeof args.element_token !== 'string' || !ELEMENT_TOKEN_RE.test(args.element_token))) {
    throw new Error('Invalid element_token');
  }

  switch (name) {
    case 'computer_apps':
      if (args.include_hidden !== undefined && typeof args.include_hidden !== 'boolean') {
        throw new Error('include_hidden must be a boolean');
      }
      break;
    case 'computer_windows':
      if (args.app_id !== undefined && (typeof args.app_id !== 'string' || !WINDOW_ID_RE.test(args.app_id))) {
        throw new Error('Invalid app_id');
      }
      if (args.bundle_id !== undefined && (typeof args.bundle_id !== 'string' || !WINDOW_ID_RE.test(args.bundle_id))) {
        throw new Error('Invalid bundle_id');
      }
      if (args.pid !== undefined && (!Number.isInteger(args.pid) || args.pid < 2)) {
        throw new Error('pid must be an integer >= 2');
      }
      break;
    case 'computer_observe':
      if (args.cursor !== undefined && (typeof args.cursor !== 'string' || !CURSOR_RE.test(args.cursor))) {
        throw new Error('Invalid cursor');
      }
      if (args.max_nodes !== undefined && (!Number.isInteger(args.max_nodes) || args.max_nodes < 1 || args.max_nodes > 500)) {
        throw new Error('max_nodes must be an integer in 1..500');
      }
      break;
    case 'computer_click': {
      const hasToken = typeof args.element_token === 'string';
      const hasCoords = args.x !== undefined || args.y !== undefined;
      if (!hasToken && !(isUnitCoord(args.x) && isUnitCoord(args.y))) {
        throw new Error('computer_click requires either element_token or normalized x and y in [0, 1]');
      }
      if (hasCoords && !(isUnitCoord(args.x) && isUnitCoord(args.y))) {
        throw new Error('x and y must both be numbers in [0, 1]');
      }
      if (args.button !== undefined && !BUTTON_ENUM.includes(args.button)) {
        throw new Error(`Invalid button: ${String(args.button)}`);
      }
      if (args.clicks !== undefined && (!Number.isInteger(args.clicks) || args.clicks < 1 || args.clicks > 3)) {
        throw new Error('clicks must be an integer in 1..3');
      }
      assertModifiers(args.modifiers);
      break;
    }
    case 'computer_type':
      if (typeof args.text !== 'string' || args.text.length < 1 || args.text.length > MAX_TEXT_LENGTH) {
        throw new Error(`text must be a non-empty string up to ${MAX_TEXT_LENGTH} characters`);
      }
      if (args.mode !== undefined && !TYPE_MODE_ENUM.includes(args.mode)) {
        throw new Error(`Invalid type mode: ${String(args.mode)}`);
      }
      break;
    case 'computer_key':
      if (typeof args.key !== 'string' || !KEY_NAME_RE.test(args.key)) {
        throw new Error('Invalid key name');
      }
      assertModifiers(args.modifiers);
      break;
    case 'computer_scroll':
      if (typeof args.delta_y !== 'number' || !Number.isFinite(args.delta_y) || Math.abs(args.delta_y) > 5000) {
        throw new Error('delta_y must be a finite number in [-5000, 5000]');
      }
      if (args.delta_x !== undefined && (typeof args.delta_x !== 'number' || !Number.isFinite(args.delta_x) || Math.abs(args.delta_x) > 5000)) {
        throw new Error('delta_x must be a finite number in [-5000, 5000]');
      }
      if ((args.x !== undefined || args.y !== undefined) && !(isUnitCoord(args.x) && isUnitCoord(args.y))) {
        throw new Error('x and y must both be numbers in [0, 1]');
      }
      break;
    case 'computer_drag':
      if (!isUnitCoord(args.from_x) || !isUnitCoord(args.from_y) || !isUnitCoord(args.to_x) || !isUnitCoord(args.to_y)) {
        throw new Error('from_x, from_y, to_x, and to_y must be numbers in [0, 1]');
      }
      if (args.steps !== undefined && (!Number.isInteger(args.steps) || args.steps < 1 || args.steps > 60)) {
        throw new Error('steps must be an integer in 1..60');
      }
      break;
    case 'computer_menu':
      if (!Array.isArray(args.menu_path) || args.menu_path.length < 1 || args.menu_path.length > MAX_MENU_DEPTH) {
        throw new Error(`menu_path must contain 1..${MAX_MENU_DEPTH} non-empty labels`);
      }
      for (const seg of args.menu_path) {
        if (typeof seg !== 'string' || !seg.trim() || seg.length > MAX_MENU_LABEL_LENGTH) {
          throw new Error('Each menu_path segment must be a non-empty string <= 128 chars');
        }
      }
      break;
    case 'computer_wait':
      if (!WAIT_CONDITION_ENUM.includes(args.condition)) {
        throw new Error(`Invalid wait condition: ${String(args.condition)}`);
      }
      if (args.timeout_ms !== undefined && (!Number.isInteger(args.timeout_ms) || args.timeout_ms < 50 || args.timeout_ms > 30000)) {
        throw new Error('timeout_ms must be an integer in 50..30000');
      }
      break;
    case 'computer_release':
      if (args.session_id !== undefined && (typeof args.session_id !== 'string' || !SAFE_ID_RE.test(args.session_id))) {
        throw new Error('Invalid session_id');
      }
      break;
    default:
      throw new Error(`Unknown tool: ${String(name)}`);
  }

  return args;
}

export function stripComputerToolMetadata(validated = {}) {
  const { task_id, taskId, taskGen, leaseId, approvalId, ...operationArgs } = validated;
  return {
    taskId: taskId || task_id,
    taskGen,
    leaseId,
    approvalId,
    arguments: operationArgs,
  };
}
