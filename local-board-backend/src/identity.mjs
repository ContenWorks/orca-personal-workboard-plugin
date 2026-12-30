import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  APP_BUNDLE_ID,
  APP_BUNDLE_PATH,
  APP_DISPLAY_NAME,
  APP_EXECUTABLE_PATH,
  APP_ROOT,
  CONTROLLED_TASK_UPDATE_ENABLED,
  LAUNCHAGENT_LABEL,
  LAUNCHAGENT_PLIST_PATH,
  PORT,
  REMINDERS_LIST_NAME,
  RUN_DIR
} from './config.mjs';

const execFileAsync = promisify(execFile);

export function createIdentityManager({
  execFn = execFileAsync,
  plistPath = LAUNCHAGENT_PLIST_PATH,
  appBundlePath = APP_BUNDLE_PATH,
  appExecutablePath = APP_EXECUTABLE_PATH,
  runDir = RUN_DIR
} = {}) {
  let cachedAppProbe = null;
  let cachedAt = 0;
  let authInflight = null;

  function currentRuntimeMode() {
    return process.env.BOARD_APP_LAUNCHED === '1' ? 'app' : 'node';
  }

  function buildLaunchAgentPlistXml({
    mode = 'app',
    nodeBin = process.execPath,
    enableControlledUpdate = CONTROLLED_TASK_UPDATE_ENABLED
  } = {}) {
    const programArgs =
      mode === 'app'
        ? `    <string>${APP_EXECUTABLE_PATH}</string>\n    <string>--run-server</string>`
        : `    <string>${nodeBin}</string>\n    <string>${path.join(APP_ROOT, 'src', 'server.mjs')}</string>`;

    const assocBlock =
      mode === 'app'
        ? `\n  <key>AssociatedBundleIdentifiers</key>\n  <array>\n    <string>${APP_BUNDLE_ID}</string>\n  </array>\n`
        : '';

    const controlledUpdateEnvBlock = enableControlledUpdate
      ? `\n    <key>BOARD_CONTROLLED_UPDATE</key>\n    <string>1</string>`
      : '';

    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHAGENT_LABEL}</string>${assocBlock}
  <key>ProgramArguments</key>
  <array>
${programArgs}
  </array>

  <key>WorkingDirectory</key>
  <string>${APP_ROOT}</string>

  <key>EnvironmentVariables</key>
  <dict>
    <key>BOARD_PORT</key>
    <string>${PORT}</string>
    <key>BOARD_NODE_BIN</key>
    <string>${nodeBin}</string>
    <key>BOARD_WORK_DIR</key>
    <string>${APP_ROOT}</string>${controlledUpdateEnvBlock}
    <key>HOME</key>
    <string>${os.homedir()}</string>
    <key>LANG</key>
    <string>zh_CN.UTF-8</string>
    <key>PATH</key>
    <string>/Applications/Orca.app/Contents/Resources/bin:${path.dirname(nodeBin)}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>

  <key>RunAtLoad</key>
  <true/>

  <key>KeepAlive</key>
  <true/>

  <key>ThrottleInterval</key>
  <integer>3</integer>

  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>

  <key>StandardOutPath</key>
  <string>${path.join(RUN_DIR, 'launchd-stdout.log')}</string>

  <key>StandardErrorPath</key>
  <string>${path.join(RUN_DIR, 'launchd-stderr.log')}</string>
</dict>
</plist>
`;
  }

  /**
   * 只读探测独立应用身份「个人工作看板.app」在 LaunchServices 下的 EventKit 授权状态（绝不弹窗）。
   */
  async function probeAppBundleStatus({ force = false } = {}) {
    const now = Date.now();
    if (!force && cachedAppProbe && now - cachedAt < 60_000) {
      return cachedAppProbe;
    }

    const exists = fs.existsSync(appExecutablePath);
    if (!exists) {
      cachedAppProbe = {
        installed: false,
        bundleId: APP_BUNDLE_ID,
        displayName: APP_DISPLAY_NAME,
        authStatus: null,
        authorized: false,
        note: '尚未构建 个人工作看板.app'
      };
      cachedAt = now;
      return cachedAppProbe;
    }

    if (currentRuntimeMode() === 'app') {
      try {
        const { stdout } = await execFn(appExecutablePath, ['--reminders-status'], { timeout: 4000 });
        const p = JSON.parse(String(stdout || '').trim());
        cachedAppProbe = {
          installed: true,
          bundleId: p.bundleId || APP_BUNDLE_ID,
          displayName: p.bundleName || APP_DISPLAY_NAME,
          authStatus: Number(p.authStatus),
          authorized: Boolean(p.authorized),
          probePid: p.pid ?? null,
          probePpid: p.ppid ?? null,
          note: p.authorized ? '当前已由「个人工作看板」身份运行并授权' : `当前状态码 ${p.authStatus}`
        };
        cachedAt = now;
        return cachedAppProbe;
      } catch (err) {
        return {
          installed: true,
          bundleId: APP_BUNDLE_ID,
          displayName: APP_DISPLAY_NAME,
          authStatus: null,
          authorized: false,
          note: `探测失败：${String(err.message || err).slice(0, 80)}`
        };
      }
    }

    // 当前仍在 node 身份时，用 LaunchServices 独立启动探测新应用自身的 TCC 状态（不继承 node/Orca 权限！）
    fs.mkdirSync(runDir, { recursive: true });
    const outFile = path.join(runDir, `app-status-${process.pid}-${Date.now()}.json`);
    try {
      await execFn('open', ['-n', appBundlePath, '--args', '--reminders-status', '--out', outFile], {
        timeout: 5000
      });
      for (let i = 0; i < 20; i++) {
        if (fs.existsSync(outFile) && fs.statSync(outFile).size > 2) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      if (!fs.existsSync(outFile)) {
        throw new Error('LaunchServices 探测未返回结果');
      }
      const p = JSON.parse(fs.readFileSync(outFile, 'utf8'));
      cachedAppProbe = {
        installed: true,
        bundleId: p.bundleId || APP_BUNDLE_ID,
        displayName: p.bundleName || APP_DISPLAY_NAME,
        authStatus: Number(p.authStatus),
        authorized: Boolean(p.authorized),
        probePid: p.pid ?? null,
        probePpid: p.ppid ?? null,
        note: p.authorized
          ? '「个人工作看板」已获提醒权限，可随时切换后台自启身份'
          : `「个人工作看板」尚未获提醒权限（状态码 ${p.authStatus}），授权前继续保持现有 node 读取可用`
      };
      cachedAt = now;
      return cachedAppProbe;
    } catch (err) {
      cachedAppProbe = {
        installed: true,
        bundleId: APP_BUNDLE_ID,
        displayName: APP_DISPLAY_NAME,
        authStatus: null,
        authorized: false,
        note: `新身份探测暂不可用：${String(err.message || err).slice(0, 80)}`
      };
      cachedAt = now;
      return cachedAppProbe;
    } finally {
      try {
        if (fs.existsSync(outFile)) fs.unlinkSync(outFile);
      } catch {
        // ignore cleanup
      }
    }
  }

  /**
   * 独立 LaunchServices 下实测「个人工作看板.app」是否真正可读目标提醒清单（绝不弹窗、绝不继承 Orca/node 权限）。
   */
  async function verifyAppCanReadReminders(listName = REMINDERS_LIST_NAME) {
    if (!fs.existsSync(appExecutablePath)) {
      return { ok: false, error: 'app_not_installed' };
    }
    fs.mkdirSync(runDir, { recursive: true });
    const outFile = path.join(runDir, `app-readcheck-${process.pid}-${Date.now()}.json`);
    try {
      await execFn('open', ['-n', appBundlePath, '--args', '--reminders-read', listName, '--out', outFile], {
        timeout: 8000
      });
      for (let i = 0; i < 40; i++) {
        if (fs.existsSync(outFile) && fs.statSync(outFile).size > 2) break;
        await new Promise((r) => setTimeout(r, 120));
      }
      if (!fs.existsSync(outFile)) {
        return { ok: false, error: 'read_check_timeout' };
      }
      const parsed = JSON.parse(fs.readFileSync(outFile, 'utf8'));
      return {
        ok: Boolean(parsed.ok && parsed.authStatus === 3 && Array.isArray(parsed.items)),
        authStatus: parsed.authStatus ?? null,
        itemCount: Array.isArray(parsed.items) ? parsed.items.length : 0,
        error: parsed.error || null
      };
    } catch (err) {
      return { ok: false, error: String(err.message || err).slice(0, 120) };
    } finally {
      try {
        if (fs.existsSync(outFile)) fs.unlinkSync(outFile);
      } catch {
        // ignore
      }
    }
  }

  /**
   * 仅由用户主动点击触发：通过 LaunchServices 启动「个人工作看板.app --reminders-auth」弹出原生 macOS 授权框。
   */
  async function triggerAppIdentityAuth() {
    if (!fs.existsSync(appExecutablePath)) {
      return { ok: false, statusCode: 404, error: '未找到 个人工作看板.app，请先运行 bash scripts/build-app.sh' };
    }
    if (authInflight) return authInflight;

    authInflight = (async () => {
      fs.mkdirSync(runDir, { recursive: true });
      const outFile = path.join(runDir, `app-auth-${process.pid}-${Date.now()}.json`);
      try {
        await execFn('open', ['-n', appBundlePath, '--args', '--reminders-auth', '--out', outFile], {
          timeout: 8000
        });
        // 等待用户在 macOS 原生弹窗中点击「允许」或「不允许」（最多 48s）
        const deadline = Date.now() + 48_000;
        while (Date.now() < deadline) {
          if (fs.existsSync(outFile) && fs.statSync(outFile).size > 2) break;
          await new Promise((r) => setTimeout(r, 250));
        }
        if (!fs.existsSync(outFile)) {
          return {
            ok: false,
            statusCode: 408,
            error: '等待「个人工作看板」原生授权弹窗响应超时；如弹窗仍在屏幕，请点击允许后刷新看板。'
          };
        }
        const parsed = JSON.parse(fs.readFileSync(outFile, 'utf8'));
        cachedAt = 0; // force fresh probe next read
        if (parsed.ok) {
          return {
            ok: true,
            authStatus: parsed.authStatus ?? 3,
            message: '「个人工作看板」提醒事项授权已通过！现在可点击「切换后台自启为个人工作看板」完成身份切换。'
          };
        }
        if (parsed.error === 'denied_or_restricted') {
          return {
            ok: false,
            statusCode: 403,
            authStatus: parsed.authStatus,
            error: `「个人工作看板」权限为拒绝或受限（状态码 ${parsed.authStatus}），请在系统设置→隐私与安全性→提醒事项中开启「个人工作看板」。`
          };
        }
        return {
          ok: false,
          statusCode: 403,
          authStatus: parsed.authStatus ?? 0,
          error: `「个人工作看板」未获得授权（状态码 ${parsed.authStatus ?? 0}），现有读取继续保持可用。`
        };
      } catch (err) {
        return {
          ok: false,
          statusCode: 500,
          error: `触发「个人工作看板」授权失败：${String(err.message || err).slice(0, 120)}`
        };
      } finally {
        try {
          if (fs.existsSync(outFile)) fs.unlinkSync(outFile);
        } catch {
          // ignore
        }
        authInflight = null;
      }
    })();

    return authInflight;
  }

  /**
   * 仅当「个人工作看板.app」已通过签名校验、已获提醒授权（authStatus===3）且独立可读目标清单时，
   * 才允许将 LaunchAgent 切换为新身份，避免授权前中断现有提醒读取。
   */
  async function switchLaunchAgentToApp({ allowWithoutReminders = false, scheduleReload = true } = {}) {
    if (!fs.existsSync(appExecutablePath)) {
      return { ok: false, statusCode: 404, error: '未找到 个人工作看板.app' };
    }
    const probe = await probeAppBundleStatus({ force: true });
    if (!probe.authorized && !allowWithoutReminders) {
      return {
        ok: false,
        statusCode: 409,
        error: '「个人工作看板」尚未获得提醒事项授权（当前状态码 ' + probe.authStatus + '），为保持现有读取不中断，请先点击「授权个人工作看板」并允许后再切换。'
      };
    }
    if (!allowWithoutReminders) {
      const readCheck = await verifyAppCanReadReminders();
      if (!readCheck.ok) {
        return {
          ok: false,
          statusCode: 409,
          error: `「个人工作看板」独立读取提醒清单校验未通过（${readCheck.error || 'unknown'}），已保留现有 node 服务。`
        };
      }
    }

    const xml = buildLaunchAgentPlistXml({ mode: 'app', nodeBin: process.execPath });
    const tmp = `${plistPath}.tmp.${Date.now()}`;
    fs.writeFileSync(tmp, xml, { mode: 0o644 });
    try {
      await execFn('plutil', ['-lint', tmp], { timeout: 5000 });
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      return { ok: false, statusCode: 500, error: `plist 校验失败：${String(err.message || err)}` };
    }
    fs.renameSync(tmp, plistPath);

    // 通过独立 LaunchServices 作业执行 bootout + bootstrap，避免在当前 LaunchAgent 作业内被 bootout 自杀中断！
    if (scheduleReload) {
      setTimeout(() => {
        execFile('open', ['-n', appBundlePath, '--args', '--reload-launchagent'], { timeout: 10000 }, () => {});
      }, 200).unref();
    }

    return {
      ok: true,
      switching: true,
      message: '已更新 LaunchAgent 为「个人工作看板」身份并触发平滑重载，约 2 秒后自动重连。'
    };
  }

  async function getIdentitySummary({ forceProbe = false } = {}) {
    const mode = currentRuntimeMode();
    const appProbe = await probeAppBundleStatus({ force: forceProbe });
    return {
      currentMode: mode,
      currentDisplayName: mode === 'app' ? APP_DISPLAY_NAME : 'node（过渡态）',
      targetDisplayName: APP_DISPLAY_NAME,
      bundleId: APP_BUNDLE_ID,
      bundleInstalled: appProbe.installed,
      appAuthorized: appProbe.authorized,
      appAuthStatus: appProbe.authStatus,
      canSwitchToApp: mode !== 'app' && appProbe.installed && appProbe.authorized,
      note:
        mode === 'app'
          ? '当前后台服务与提醒权限均以独立应用身份「个人工作看板」运行'
          : appProbe.note
    };
  }

  return {
    getIdentitySummary,
    probeAppBundleStatus,
    verifyAppCanReadReminders,
    triggerAppIdentityAuth,
    switchLaunchAgentToApp,
    buildLaunchAgentPlistXml
  };
}
