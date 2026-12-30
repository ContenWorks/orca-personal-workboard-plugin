import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const APP_ROOT = path.resolve(__dirname, '..');
export const PUBLIC_DIR = path.join(__dirname, 'public');
export const RUN_DIR = path.join(APP_ROOT, '.run');

export const APP_DISPLAY_NAME = '个人工作看板';
export const APP_BUNDLE_ID = 'local.workboard.personal-work-board';
export const APP_BUNDLE_PATH = path.join(APP_ROOT, 'app', `${APP_DISPLAY_NAME}.app`);
export const APP_EXECUTABLE_PATH = path.join(APP_BUNDLE_PATH, 'Contents', 'MacOS', APP_DISPLAY_NAME);
export const LAUNCHAGENT_LABEL = 'local.workboard.work-board';
export const LAUNCHAGENT_PLIST_PATH = path.join(
  os.homedir(),
  'Library',
  'LaunchAgents',
  `${LAUNCHAGENT_LABEL}.plist`
);

export const HOST = '127.0.0.1';
export const PORT = Number(process.env.BOARD_PORT || 4318);
export const TIMEZONE = 'Asia/Shanghai';
export const CONTROLLED_TASK_UPDATE_ENABLED = process.env.BOARD_CONTROLLED_UPDATE === '1';
export const STALE_LOCK_MS = 30_000;

export const VAULT_NAME = 'WorkboardVault';
export const VAULT_DIR = path.resolve(
  process.env.BOARD_VAULT_DIR || path.join(os.homedir(), 'work', 'WorkboardVault')
);
export const TASKS_DIR = path.join(VAULT_DIR, 'tasks');
export const KNOWLEDGE_STATE_DIR = path.resolve(
  process.env.PROJECT_MEMORY_STATE_DIR || path.join(os.homedir(), '.local', 'state', 'workboard-state')
);
export const KNOWLEDGE_ALLOWED_DIRS = Object.freeze([
  'inbox',
  'decisions',
  'topics',
  'howtos',
  'events',
  'projects'
]);
export const KNOWLEDGE_CACHE_TTL_MS = 45_000;
export const PIPELINE_MIRROR_DIR = path.resolve(
  process.env.BOARD_PIPELINE_MIRROR_DIR ||
    path.join(os.homedir(), 'work', 'WorkboardMirror')
);
export const PIPELINE_STALE_HOURS = 48;
export const PIPELINE_STALE_DAYS = 2;
export const PIPELINE_MAX_FILE_BYTES = 512 * 1024;
export const SKILL_REMINDER_MAP = path.join(
  VAULT_DIR,
  '_system',
  'skills',
  'obsidian-project-tasks',
  'reminder-map.json'
);
export const REMINDERS_LIST_NAME = 'Workboard Tasks';

export const MAC_BOT_NAME = 'mac 助手';
export const MINI_BOT_NAME = 'mini 助手';

// Polling & freshness budgets
export const AUTO_REFRESH_MS = 45_000;
export const CACHE_TTL_MS = 12_000;
export const STALE_THRESHOLD_MS = 180_000;
export const REMINDERS_TIMEOUT_MS = 15_000;
export const ORCA_LOCAL_TIMEOUT_MS = 10_000;
export const ORCA_MINI_TIMEOUT_MS = 10_000;

export const ALLOWED_STATIC_FILES = Object.freeze({
  '/': { file: 'index.html', mime: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', mime: 'text/html; charset=utf-8' },
  '/app.css': { file: 'app.css', mime: 'text/css; charset=utf-8' },
  '/app.js': { file: 'app.js', mime: 'application/javascript; charset=utf-8' }
});

export const PROJECT_FILE_MAP = Object.freeze({
  'demo-a.md': '示例甲',
  'demo-b.md': '示例乙',
  'demo-c.md': '示例丙',
  'cross-project.md': '跨项目待办',
  'demo-d.md': '示例丁'
});

export const PROJECT_TO_FILE = Object.freeze({
  '示例甲': 'demo-a.md',
  '示例乙': 'demo-b.md',
  '示例丙': 'demo-c.md',
  '跨项目待办': 'cross-project.md',
  '示例丁': 'demo-d.md'
});

export const ALLOWED_TASK_FILES = Object.freeze(Object.keys(PROJECT_FILE_MAP));
