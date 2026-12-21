/*
 * Licensed to the Apache Software Foundation (ASF) under one
 * or more contributor license agreements.  See the NOTICE file
 * distributed with this work for additional information
 * regarding copyright ownership.  The ASF licenses this file
 * to you under the Apache License, Version 2.0 (the
 * "License"); you may not use this file except in compliance
 * with the License.  You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing,
 * software distributed under the License is distributed on an
 * "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY
 * KIND, either express or implied.  See the License for the
 * specific language governing permissions and limitations
 * under the License.
 */

import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as http from 'node:http';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { app, type IpcMain } from 'electron';
import type { SettingsStore } from '@vera/storage/settings-store';
import type {
  DesktopPetNotifyResult,
  DesktopPetStatus,
} from '../shared/desktop-pet-contract.js';

/**
 * External desktop pet (克劳德大小姐 / Claude-girl) IPC.
 *
 * The pet is a third-party Electron app in its own folder. When
 * `desktopPet.enabled` is on, the desktop main process launches it with the
 * workspace's own Electron binary and mirrors companion activity to it via
 * the pet's localhost-only HTTP API (127.0.0.1:47321). Vera never writes the
 * pet's config and never touches Claude Code / Claude Desktop / DSH
 * integration — the pet stays an independent process with its own settings
 * (right-click menu), so killing or updating Vera leaves it alone.
 *
 * Lifecycle ownership: only pets spawned by this module are stopped when the
 * toggle goes off. A pet started by its own launcher is merely left running.
 */

const PET_PORT = 47321;
const PET_STATE_PATH = '/state?s=';
/** States the pet's renderer understands; mirrors hooks/hook.js classify(). */
const PET_STATES = new Set(['thinking', 'working', 'error', 'needs-you', 'done', 'idle']);

/** Well-known install locations; the repo clone next to the workspace first. */
function petDirectoryCandidates(): readonly string[] {
  const home = homedir();
  return [
    'D:\\project\\claude-girl',
    join(home, 'Claude-girl'),
    join(home, 'claude-girl'),
  ];
}

export function resolvePetDirectory(): string | null {
  for (const dir of petDirectoryCandidates()) {
    try {
      if (existsSync(join(dir, 'main.js'))) return dir;
    } catch {
      // Unreadable candidate: try the next one.
    }
  }
  return null;
}

function electronExecutableCandidates(): readonly string[] {
  const appPath = app.getAppPath();
  const exe = process.platform === 'win32' ? 'electron.exe' : 'electron';
  // npm workspaces hoist electron to the repo root; also try the app dir
  // itself for a non-hoisted layout.
  return [
    join(appPath, 'node_modules', 'electron', 'dist', exe),
    join(appPath, '..', 'node_modules', 'electron', 'dist', exe),
  ];
}

function petAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** GET on the pet's local API; resolves null on refusal/timeout, never throws. */
function petRequest(pathname: string, timeoutMs: number): Promise<number | null> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (code: number | null) => {
      if (!settled) {
        settled = true;
        resolve(code);
      }
    };
    const req = http.request(
      { host: '127.0.0.1', port: PET_PORT, path: pathname, method: 'GET', timeout: timeoutMs },
      (res) => {
        res.resume();
        res.on('end', () => done(res.statusCode ?? 0));
      },
    );
    req.on('timeout', () => {
      req.destroy();
      done(null);
    });
    req.on('error', () => done(null));
    req.end();
  });
}

let spawnedPid: number | null = null;

function spawnPet(petDir: string): boolean {
  // Single instance inside the pet itself; if our previous copy is still
  // alive just leave it (the pet absorbs duplicate launches anyway).
  if (spawnedPid !== null) {
    if (petAlive(spawnedPid)) return true;
    spawnedPid = null;
  }
  const exe = electronExecutableCandidates().find((candidate) => existsSync(candidate));
  if (!exe) return false;
  try {
    // Detached: the pet is its own app and outlives a Vera restart; the
    // toggle owns stopping it again.
    const child = spawn(exe, [petDir], { detached: true, stdio: 'ignore' });
    child.unref();
    spawnedPid = child.pid ?? null;
    return spawnedPid !== null;
  } catch {
    return false;
  }
}

function stopPet(): void {
  const pid = spawnedPid;
  spawnedPid = null;
  if (pid === null) return;
  if (process.platform === 'win32') {
    // Terminate the whole tree (main + chat/renderer children) without
    // leaving half-dead Electron helpers behind.
    execFile('taskkill', ['/pid', String(pid), '/T', '/F'], () => {});
  } else {
    try {
      process.kill(pid);
    } catch {
      // Already gone.
    }
  }
}

async function applyPetSettings(settingsStore: Pick<SettingsStore, 'get'>): Promise<boolean> {
  const settings = await settingsStore.get();
  if (!settings.desktopPet.enabled) return false;
  const dir = resolvePetDirectory();
  if (!dir) return false;
  return spawnPet(dir);
}

/**
 * Registers the desktop-pet handlers and launches the pet when the saved
 * setting already has it enabled. The returned `apply` must be invoked with
 * every newly committed settings snapshot so toggle changes take effect
 * without an app restart.
 */
export function registerDesktopPetIpc(input: {
  readonly ipcMain: Pick<IpcMain, 'handle'>;
  readonly settingsStore: Pick<SettingsStore, 'get' | 'update'>;
}): { apply(settings: { desktopPet: { enabled: boolean } }): Promise<void> } {
  void applyPetSettings(input.settingsStore).catch(() => {});

  input.ipcMain.handle('desktop-pet:get-status', async (): Promise<DesktopPetStatus> => {
    let enabled = false;
    try {
      enabled = (await input.settingsStore.get()).desktopPet.enabled;
    } catch {
      // Fail closed: report the pet as disabled rather than throwing into
      // the settings page.
    }
    const mine = spawnedPid !== null && petAlive(spawnedPid);
    const external = mine ? false : (await petRequest('/ping', 150)) === 200;
    return { enabled, running: mine || external, external, dir: resolvePetDirectory() };
  });

  input.ipcMain.handle(
    'desktop-pet:notify-state',
    (_event, state: unknown): DesktopPetNotifyResult => {
      if (typeof state !== 'string' || !PET_STATES.has(state)) return { ok: false };
      // Fire-and-forget: a stopped pet just refuses the connection and the
      // transition is dropped; never let the pet delay the UI.
      void petRequest(
        `${PET_STATE_PATH}${encodeURIComponent(state)}`,
        400,
      );
      return { ok: true };
    },
  );

  return {
    apply: async (settings) => {
      try {
        if (settings.desktopPet.enabled) {
          const dir = resolvePetDirectory();
          if (dir) spawnPet(dir);
        } else {
          stopPet();
        }
      } catch {
        // The setting is committed either way; a failed spawn retries on the
        // next settings application or app start.
      }
    },
  };
}
